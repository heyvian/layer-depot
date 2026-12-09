//go:build !windows

package main

import (
	"errors"
	"os"
	"time"
)

func platformLock(string, time.Duration) (func(), error) {
	return nil, errors.New("the Layer Depot launcher runs on Windows")
}

func packageRunning(string) (bool, error) { return false, nil }
func waitForOrca(string, uint32) error    { return errors.New("the Layer Depot launcher runs on Windows") }
func showLaunchError(string)              {}
func standardFile(file *os.File) *os.File {
	return file
}
