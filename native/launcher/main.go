package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	activeFile = "active-version"
	stagedFile = "staged-version.json"
	failedFile = "failed-version.json"
	proofFile  = ".layer-depot-verified.json"
	stateFile  = "update-state.json"
	startGrace = 2500 * time.Millisecond
)

type version [3]uint32

func parseVersion(text string) (version, bool) {
	var number version
	parts := strings.Split(text, ".")
	if len(parts) != len(number) {
		return number, false
	}
	for i, part := range parts {
		if part == "" || (len(part) > 1 && part[0] == '0') {
			return number, false
		}
		for _, digit := range part {
			if digit < '0' || digit > '9' {
				return number, false
			}
		}
		value, err := strconv.ParseUint(part, 10, 32)
		if err != nil {
			return number, false
		}
		number[i] = uint32(value)
	}
	return number, true
}

func (v version) newerThan(other version) bool {
	for i := range v {
		if v[i] != other[i] {
			return v[i] > other[i]
		}
	}
	return false
}

type verifiedRelease struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

type updateState struct {
	Phase           string `json:"phase"`
	CurrentVersion  string `json:"currentVersion"`
	Version         string `json:"version"`
	DownloadedBytes int64  `json:"downloadedBytes"`
	TotalBytes      int64  `json:"totalBytes"`
	Message         string `json:"message"`
	Error           string `json:"error"`
	UpdatedAt       string `json:"updatedAt"`
}

func samePath(first, second string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(first), filepath.Clean(second))
	}
	return filepath.Clean(first) == filepath.Clean(second)
}

func asciiLowerPath(value string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(value)
	}
	return value
}

func lockKey(root, role string) string {
	digest := sha256.Sum256([]byte(asciiLowerPath(root)))
	return "Local\\LayerDepot." + hex.EncodeToString(digest[:16]) + "." + role
}

func assertAMD64PE(filename string, wantDLL bool) error {
	info, err := os.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("missing %s", filepath.Base(filename))
	}
	file, err := os.Open(filename)
	if err != nil {
		return err
	}
	defer file.Close()
	var header [64]byte
	if _, err := io.ReadFull(file, header[:]); err != nil {
		return err
	}
	offset := binary.LittleEndian.Uint32(header[0x3c:])
	var pe [26]byte
	if string(header[:2]) != "MZ" || offset < 64 || offset > 1024*1024 {
		return fmt.Errorf("%s is not a Windows x64 binary", filepath.Base(filename))
	}
	if _, err := file.ReadAt(pe[:], int64(offset)); err != nil ||
		string(pe[:4]) != "PE\x00\x00" || binary.LittleEndian.Uint16(pe[4:]) != 0x8664 ||
		binary.LittleEndian.Uint16(pe[24:]) != 0x20b ||
		(binary.LittleEndian.Uint16(pe[22:])&0x2000 != 0) != wantDLL {
		return fmt.Errorf("%s is not a Windows x64 binary", filepath.Base(filename))
	}
	return nil
}

func verifyRuntime(directory string) error {
	if err := assertAMD64PE(filepath.Join(directory, "orca-slicer.exe"), false); err != nil {
		return err
	}
	if err := assertAMD64PE(filepath.Join(directory, "OrcaSlicer.dll"), true); err != nil {
		return err
	}
	info, err := os.Lstat(filepath.Join(directory, "resources"))
	if err != nil || !info.IsDir() {
		return errors.New("missing OrcaSlicer resources")
	}
	return nil
}

// Check each package-owned directory without following symlinks or Windows
// junctions. The enclosing install path can have a different canonical spelling.
func directDirectory(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir()
}

func runtimePath(root, text string) (string, error) {
	if _, valid := parseVersion(text); !valid {
		return "", fmt.Errorf("invalid installed version %q", text)
	}
	versions := filepath.Join(root, "versions")
	dir := filepath.Join(versions, text)
	if !directDirectory(versions) || !directDirectory(dir) {
		return "", fmt.Errorf("missing or redirected version folder %s", text)
	}
	if err := verifyRuntime(dir); err != nil {
		return "", fmt.Errorf("invalid Layer Depot %s: %w", text, err)
	}
	return filepath.Join(dir, "orca-slicer.exe"), nil
}

func readSmall(filename string) ([]byte, error) {
	file, err := os.Open(filename)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 16*1024+1))
	if len(data) > 16*1024 {
		return nil, errors.New("update metadata is too large")
	}
	return data, err
}

func readProof(filename string) verifiedRelease {
	var proof verifiedRelease
	if data, err := readSmall(filename); err == nil && json.Unmarshal(data, &proof) == nil {
		if _, valid := parseVersion(proof.Version); valid && validDigest(proof.SHA256) {
			return proof
		}
	}
	return verifiedRelease{}
}

func verifiedVersion(root string, candidate verifiedRelease) bool {
	if candidate.Version == "" {
		return false
	}
	executable, err := runtimePath(root, candidate.Version)
	return err == nil && readProof(filepath.Join(filepath.Dir(executable), proofFile)) == candidate
}

func currentVersion(root string) (string, error) {
	if contents, err := readSmall(filepath.Join(root, activeFile)); err == nil {
		text := strings.TrimSpace(string(contents))
		if _, err := runtimePath(root, text); err == nil {
			return text, nil
		}
	}
	installs, err := installedVersions(root)
	if err != nil {
		return "", err
	}
	// If promotion was interrupted, continue from an existing version before the staged update.
	staged := readProof(filepath.Join(root, stagedFile))
	for _, installed := range installs {
		if installed != staged.Version {
			return installed, nil
		}
	}
	return installs[0], nil
}

func installedVersions(root string) ([]string, error) {
	versions := filepath.Join(root, "versions")
	if !directDirectory(versions) {
		return nil, errors.New("Layer Depot's versions folder is missing or redirected")
	}
	entries, err := os.ReadDir(versions)
	if err != nil {
		return nil, errors.New("Layer Depot's versions folder is missing")
	}
	var installed []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, err := runtimePath(root, entry.Name()); err == nil {
			installed = append(installed, entry.Name())
		}
	}
	if len(installed) == 0 {
		return nil, errors.New("no complete Windows x64 Layer Depot version was found")
	}
	sort.Slice(installed, func(i, j int) bool {
		first, _ := parseVersion(installed[i])
		second, _ := parseVersion(installed[j])
		return first.newerThan(second)
	})
	return installed, nil
}

func writeAtomic(filename string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(filename), ".layer-depot-data-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	// A Windows reader can briefly hold the old file without sharing delete access.
	for attempt := 0; attempt < 4; attempt++ {
		if err = os.Rename(file.Name(), filename); err == nil {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return err
}

func writeJSON(filename string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeAtomic(filename, append(data, '\n'))
}

func writeState(root string, state updateState) error {
	state.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return writeJSON(filepath.Join(root, stateFile), state)
}

func stagedVersion(root, current string) verifiedRelease {
	staged := readProof(filepath.Join(root, stagedFile))
	next, _ := parseVersion(staged.Version)
	active, _ := parseVersion(current)
	if next.newerThan(active) && staged != readProof(filepath.Join(root, failedFile)) && verifiedVersion(root, staged) {
		return staged
	}
	return verifiedRelease{}
}

func runVersion(root, selected string, args []string, activated func()) (bool, error) {
	executable, err := runtimePath(root, selected)
	if err != nil {
		return false, err
	}
	cmd := exec.Command(executable, args...)
	cmd.Dir = filepath.Dir(executable)
	cmd.Env = append(os.Environ(), "LAYER_DEPOT_INSTALL_ROOT="+root, "LAYER_DEPOT_CURRENT_VERSION="+selected)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = standardFile(os.Stdin), standardFile(os.Stdout), standardFile(os.Stderr)
	if err := cmd.Start(); err != nil {
		return false, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timer := time.NewTimer(startGrace)
	defer timer.Stop()
	select {
	case err := <-done:
		return false, err
	case <-timer.C:
		activated()
		return true, <-done
	}
}

func run(root string, args []string, wait time.Duration) error {
	unlock, err := platformLock(lockKey(root, "run"), wait)
	if err != nil || unlock == nil {
		return err
	}
	defer unlock()
	if running, err := packageRunning(root); err != nil || running {
		return err
	}
	current, err := currentVersion(root)
	if err != nil {
		return err
	}
	candidates := []string{current}
	staged := stagedVersion(root, current)
	if staged.Version != "" {
		candidates = append([]string{staged.Version}, candidates...)
	}
	available, _ := installedVersions(root)
	activeNumber, _ := parseVersion(current)
	for _, installed := range available {
		number, _ := parseVersion(installed)
		if activeNumber.newerThan(number) {
			candidates = append(candidates, installed)
		}
	}
	var lastErr error
	for _, selected := range candidates {
		healthy, err := runVersion(root, selected, args, func() {
			if writeAtomic(filepath.Join(root, activeFile), []byte(selected+"\n")) == nil && selected == staged.Version {
				_ = writeState(root, updateState{Phase: "applied", CurrentVersion: selected, Version: selected,
					Message: "Layer Depot is up to date."})
			}
		})
		if err == nil || healthy {
			return err
		}
		lastErr = fmt.Errorf("Layer Depot %s could not start: %w", selected, err)
		if selected == staged.Version {
			_ = writeJSON(filepath.Join(root, failedFile), staged)
			_ = writeState(root, updateState{Phase: "error", CurrentVersion: current, Version: selected,
				Message: "The update could not start. Layer Depot will open the previous version.", Error: lastErr.Error()})
		}
	}
	return lastErr
}

func restartProject(filename string) []string {
	if !filepath.IsAbs(filename) || !strings.EqualFold(filepath.Ext(filename), ".3mf") {
		return nil
	}
	resolved, err := filepath.EvalSymlinks(filename)
	if err != nil || !strings.EqualFold(filepath.Ext(resolved), ".3mf") {
		return nil
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	return []string{resolved}
}

func execute(root string, args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "--check-update":
			if len(args) != 1 {
				return errors.New("--check-update does not accept arguments")
			}
			return checkUpdate(root)
		case "--restart-after":
			if len(args) != 2 && len(args) != 3 {
				return errors.New("--restart-after requires the OrcaSlicer process ID and accepts one optional project path")
			}
			pid, err := strconv.ParseUint(args[1], 10, 32)
			if err != nil || pid < 5 {
				return errors.New("invalid OrcaSlicer process ID")
			}
			if err := waitForOrca(root, uint32(pid)); err != nil {
				return err
			}
			var project []string
			if len(args) == 3 {
				project = restartProject(args[2])
			}
			return run(root, project, 15*time.Second)
		}
	}
	return run(root, args, 0)
}

func main() {
	executable, err := os.Executable()
	if err == nil {
		executable, err = filepath.EvalSymlinks(executable)
	}
	args := os.Args[1:]
	if err == nil {
		err = execute(filepath.Dir(executable), args)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		if len(args) == 0 {
			showLaunchError(err.Error())
		}
		os.Exit(1)
	}
}
