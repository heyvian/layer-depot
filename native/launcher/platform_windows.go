package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	synchronizeAccess       = 0x00100000
	queryLimitedInformation = 0x00001000
	waitObject              = 0x00000000
	waitAbandoned           = 0x00000080
	waitTimeout             = 0x00000102
	infiniteWait            = 0xffffffff
	errorInvalidParameter   = syscall.Errno(87)
	errorNoMoreFiles        = syscall.Errno(18)
)

var (
	kernel32              = syscall.NewLazyDLL("kernel32.dll")
	createMutex           = kernel32.NewProc("CreateMutexW")
	releaseMutex          = kernel32.NewProc("ReleaseMutex")
	waitForObject         = kernel32.NewProc("WaitForSingleObject")
	queryProcessImageName = kernel32.NewProc("QueryFullProcessImageNameW")
	messageBox            = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
)

func platformLock(key string, timeout time.Duration) (func(), error) {
	name, err := syscall.UTF16PtrFromString(key)
	if err != nil {
		return nil, err
	}
	// Windows mutexes belong to the owning thread through ReleaseMutex.
	runtime.LockOSThread()
	handle, _, callErr := createMutex.Call(0, 0, uintptr(unsafe.Pointer(name)))
	if handle == 0 {
		runtime.UnlockOSThread()
		return nil, callErr
	}
	result, _, waitErr := waitForObject.Call(handle, uintptr(timeout/time.Millisecond))
	if result != waitObject && result != waitAbandoned {
		syscall.CloseHandle(syscall.Handle(handle))
		runtime.UnlockOSThread()
		if result == waitTimeout {
			return nil, nil
		}
		return nil, waitErr
	}
	return func() {
		releaseMutex.Call(handle)
		syscall.CloseHandle(syscall.Handle(handle))
		runtime.UnlockOSThread()
	}, nil
}

func imagePath(handle syscall.Handle) (string, error) {
	buffer := make([]uint16, 32768)
	length := uint32(len(buffer))
	ok, _, err := queryProcessImageName.Call(uintptr(handle), 0, uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&length)))
	if ok == 0 {
		return "", err
	}
	return syscall.UTF16ToString(buffer[:length]), nil
}

func isPackagedOrca(root, executable string) bool {
	directory := filepath.Dir(executable)
	if !strings.EqualFold(filepath.Base(executable), "orca-slicer.exe") ||
		!samePath(filepath.Dir(directory), filepath.Join(root, "versions")) {
		return false
	}
	_, valid := parseVersion(filepath.Base(directory))
	return valid
}

func packageRunning(root string) (bool, error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false, err
	}
	defer syscall.CloseHandle(snapshot)
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		if !strings.EqualFold(syscall.UTF16ToString(entry.ExeFile[:]), "orca-slicer.exe") {
			continue
		}
		handle, openErr := syscall.OpenProcess(queryLimitedInformation|synchronizeAccess, false, entry.ProcessID)
		if openErr != nil {
			continue
		}
		running, _, _ := waitForObject.Call(uintptr(handle), 0)
		executable, imageErr := imagePath(handle)
		syscall.CloseHandle(handle)
		if running == waitTimeout && imageErr == nil && isPackagedOrca(root, executable) {
			return true, nil
		}
	}
	if !errors.Is(err, errorNoMoreFiles) {
		return false, err
	}
	return false, nil
}

func waitForOrca(root string, pid uint32) error {
	handle, err := syscall.OpenProcess(queryLimitedInformation|synchronizeAccess, false, pid)
	if errors.Is(err, errorInvalidParameter) {
		// Orca can close between the button click and the bootstrap being scheduled.
		return nil
	}
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(handle)
	executable, err := imagePath(handle)
	if err != nil || !isPackagedOrca(root, executable) {
		return errors.New("the process is not OrcaSlicer from this Layer Depot installation")
	}
	result, _, waitErr := waitForObject.Call(uintptr(handle), infiniteWait)
	if result != waitObject {
		return waitErr
	}
	return nil
}

func showLaunchError(message string) {
	text, _ := syscall.UTF16PtrFromString(message)
	title, _ := syscall.UTF16PtrFromString("Layer Depot")
	messageBox.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x10)
}

func standardFile(file *os.File) *os.File {
	if _, err := file.Stat(); err == nil {
		return file
	}
	return nil
}
