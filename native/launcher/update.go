package main

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	releaseAPI      = "https://api.github.com/repos/heyvian/layer-depot/releases"
	releaseDownload = "https://github.com/heyvian/layer-depot/releases/download/"
	maxArchive      = int64(1024 * 1024 * 1024)
	maxExpanded     = uint64(3 * 1024 * 1024 * 1024)
	maxEntries      = 50000
	maxFeedBytes    = 4 * 1024 * 1024
)

type githubAsset struct {
	Name   string `json:"name"`
	URL    string `json:"browser_download_url"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
}

type githubRelease struct {
	Tag    string        `json:"tag_name"`
	Draft  bool          `json:"draft"`
	Assets []githubAsset `json:"assets"`
}

type release struct {
	verifiedRelease
	URL   string
	Bytes int64
}

func validDigest(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, char := range value {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			return false
		}
	}
	return true
}

func selectRelease(releases []githubRelease, current string) (release, error) {
	latest, valid := parseVersion(current)
	if !valid {
		return release{}, errors.New("the installed Layer Depot version is invalid")
	}
	var selected githubRelease
	var asset githubAsset
	for _, item := range releases {
		if item.Draft || !strings.HasPrefix(item.Tag, "native-v") {
			continue
		}
		text := strings.TrimPrefix(item.Tag, "native-v")
		number, valid := parseVersion(text)
		if !valid || !number.newerThan(latest) {
			continue
		}
		expected := "Layer-Depot-Native-" + text + "-Windows-x64.zip"
		for _, packageFile := range item.Assets {
			if packageFile.Name == expected {
				latest, selected, asset = number, item, packageFile
				break
			}
		}
	}
	if selected.Tag == "" {
		return release{}, nil
	}
	text := strings.TrimPrefix(selected.Tag, "native-v")
	digest, hasDigest := strings.CutPrefix(asset.Digest, "sha256:")
	expectedURL := releaseDownload + selected.Tag + "/" + asset.Name
	if !hasDigest || !validDigest(digest) || asset.URL != expectedURL || asset.Size < 128 || asset.Size > maxArchive {
		return release{}, fmt.Errorf("release %s does not have a verifiable Windows x64 ZIP", selected.Tag)
	}
	return release{verifiedRelease: verifiedRelease{text, digest}, URL: expectedURL, Bytes: asset.Size}, nil
}

func fetchRelease(current string) (release, error) {
	client := &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 3 || req.URL.Scheme != "https" || req.URL.Host != "api.github.com" || req.URL.User != nil {
			return errors.New("unexpected GitHub release-list redirect")
		}
		return nil
	}}
	const pageSize = 50
	var releases []githubRelease
	for page := 1; page <= 3; page++ {
		endpoint := fmt.Sprintf("%s?per_page=%d&page=%d", releaseAPI, pageSize, page)
		request, err := http.NewRequest(http.MethodGet, endpoint, nil)
		if err != nil {
			return release{}, err
		}
		request.Header.Set("Accept", "application/vnd.github+json")
		request.Header.Set("User-Agent", "Layer-Depot-Native-Updater")
		response, err := client.Do(request)
		if err != nil {
			return release{}, errors.New("could not check the Layer Depot GitHub releases")
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return release{}, fmt.Errorf("GitHub could not provide Layer Depot releases (HTTP %d)", response.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(response.Body, maxFeedBytes+1))
		response.Body.Close()
		var list []githubRelease
		if err != nil || len(data) > maxFeedBytes || json.Unmarshal(data, &list) != nil || list == nil {
			return release{}, errors.New("GitHub returned an invalid Layer Depot release list")
		}
		releases = append(releases, list...)
		if len(list) < pageSize {
			break
		}
	}
	return selectRelease(releases, current)
}

func assetClient() *http.Client {
	return &http.Client{Timeout: 30 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 5 || req.URL.Scheme != "https" || req.URL.User != nil || req.URL.Port() != "" {
			return errors.New("unexpected Layer Depot download redirect")
		}
		switch req.URL.Host {
		case "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com":
			return nil
		}
		return errors.New("unexpected Layer Depot download host")
	}}
}

func downloadRelease(client *http.Client, available release, target *os.File, progress func(int64) error, verifying func() error) error {
	request, err := http.NewRequest(http.MethodGet, available.URL, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "Layer-Depot-Native-Updater")
	response, err := client.Do(request)
	if err != nil {
		return errors.New("could not download the Layer Depot update")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub could not supply the Layer Depot update (HTTP %d)", response.StatusCode)
	}
	if response.ContentLength >= 0 && response.ContentLength != available.Bytes {
		return errors.New("the update size does not match its GitHub release")
	}
	reader := io.LimitReader(response.Body, available.Bytes+1)
	digest := sha256.New()
	output := io.MultiWriter(target, digest)
	buffer := make([]byte, 128*1024)
	var received, lastProgress int64
	for {
		count, readErr := reader.Read(buffer)
		if count > 0 {
			received += int64(count)
			if received > available.Bytes {
				return errors.New("the update exceeds its published size")
			}
			if _, err := output.Write(buffer[:count]); err != nil {
				return err
			}
			if received-lastProgress >= 8*1024*1024 || received == available.Bytes {
				if err := progress(received); err != nil {
					return err
				}
				lastProgress = received
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return errors.New("the Layer Depot update download was interrupted")
		}
	}
	if err := verifying(); err != nil {
		return err
	}
	if received != available.Bytes || hex.EncodeToString(digest.Sum(nil)) != available.SHA256 {
		return errors.New("the downloaded update does not match GitHub's SHA-256 checksum")
	}
	return target.Sync()
}

func safeArchiveName(name string) (string, error) {
	if !utf8.ValidString(name) || strings.ContainsAny(name, "\\:<>\"|?*") {
		return "", errors.New("the update ZIP contains an unsafe filename")
	}
	name = strings.TrimSuffix(name, "/")
	if name == "" || name == "." || name == ".." || strings.HasPrefix(name, "/") || path.Clean(name) != name {
		return "", errors.New("the update ZIP contains an unsafe path")
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." || strings.TrimRight(part, " .") != part ||
			strings.IndexFunc(part, unicode.IsControl) >= 0 {
			return "", errors.New("the update ZIP contains an unsafe Windows path")
		}
		device := strings.ToUpper(strings.TrimRight(strings.SplitN(part, ".", 2)[0], " "))
		switch device {
		case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
			return "", errors.New("the update ZIP contains a reserved Windows device name")
		}
		if strings.HasPrefix(device, "COM") || strings.HasPrefix(device, "LPT") {
			suffix := device[3:]
			if utf8.RuneCountInString(suffix) == 1 && strings.Contains("123456789¹²³", suffix) {
				return "", errors.New("the update ZIP contains a reserved Windows device name")
			}
		}
	}
	return name, nil
}

func extractRuntime(archive string, destination string, text string) error {
	if _, valid := parseVersion(text); !valid {
		return errors.New("invalid update version")
	}
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer reader.Close()
	if len(reader.File) == 0 || len(reader.File) > maxEntries {
		return errors.New("the update ZIP has an invalid number of files")
	}
	prefix := "versions/" + text
	names := make(map[string]struct{}, len(reader.File))
	var expanded uint64
	for _, file := range reader.File {
		name, err := safeArchiveName(file.Name)
		if err != nil {
			return err
		}
		key := strings.ToUpper(name)
		if _, exists := names[key]; exists {
			return errors.New("the update ZIP contains colliding Windows filenames")
		}
		names[key] = struct{}{}
		mode := file.Mode()
		if !mode.IsRegular() && !mode.IsDir() {
			return errors.New("the update ZIP contains a link or a special file")
		}
		if file.UncompressedSize64 > maxExpanded-expanded {
			return errors.New("the expanded Layer Depot update exceeds its size limit")
		}
		expanded += file.UncompressedSize64
		if !strings.HasPrefix(name, prefix+"/") {
			if name == prefix && !mode.IsDir() {
				return errors.New("the version path in the update ZIP is a file")
			}
			continue
		}
		relative := strings.TrimPrefix(name, prefix+"/")
		if strings.EqualFold(strings.SplitN(relative, "/", 2)[0], proofFile) {
			return errors.New("the update ZIP contains a reserved proof filename")
		}
		target := filepath.Join(destination, filepath.FromSlash(relative))
		if mode.IsDir() {
			if err := os.MkdirAll(target, 0755); err != nil {
				return err
			}
		} else if err := extractFile(file, target); err != nil {
			return err
		}
	}
	return verifyRuntime(destination)
}

func extractFile(entry *zip.File, filename string) error {
	if err := os.MkdirAll(filepath.Dir(filename), 0755); err != nil {
		return err
	}
	input, err := entry.Open()
	if err != nil {
		return err
	}
	defer input.Close()
	output, err := os.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	expected := int64(entry.UncompressedSize64)
	size, copyErr := io.Copy(output, io.LimitReader(input, expected+1))
	closeErr := output.Close()
	if copyErr != nil {
		return copyErr
	}
	if size != expected {
		return errors.New("an update ZIP entry disagrees with its declared size")
	}
	return closeErr
}

func stageRelease(root, archive string, available verifiedRelease) error {
	if _, valid := parseVersion(available.Version); !valid || !validDigest(available.SHA256) {
		return errors.New("the Layer Depot update metadata is invalid")
	}
	if verifiedVersion(root, available) {
		return writeJSON(filepath.Join(root, stagedFile), available)
	}
	versions := filepath.Join(root, "versions")
	if resolved, err := filepath.EvalSymlinks(versions); err != nil || !samePath(versions, resolved) {
		return errors.New("the versions folder is missing or redirected")
	}
	destination := filepath.Join(versions, available.Version)
	if _, err := os.Lstat(destination); !os.IsNotExist(err) {
		return errors.New("there is already a different Layer Depot folder for this version")
	}
	temporary, err := os.MkdirTemp(versions, ".stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temporary)
	if err := extractRuntime(archive, temporary, available.Version); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(temporary, proofFile), available); err != nil {
		return err
	}
	if err := os.Rename(temporary, destination); err != nil {
		return err
	}
	return writeJSON(filepath.Join(root, stagedFile), available)
}

func checkUpdate(root string) (result error) {
	unlock, err := platformLock(lockKey(root, "update"), 0)
	if err != nil || unlock == nil {
		return err
	}
	defer unlock()
	current, err := currentVersion(root)
	if err != nil {
		return err
	}
	state := updateState{Phase: "checking", CurrentVersion: current, Message: "Checking GitHub for a Layer Depot update."}
	defer func() {
		if result != nil {
			state.Phase, state.Message, state.Error = "error", "Layer Depot could not stage the update.", result.Error()
			_ = writeState(root, state)
		}
	}()
	if err := writeState(root, state); err != nil {
		return err
	}
	available, err := fetchRelease(current)
	if err != nil {
		return err
	}
	if available.Version == "" {
		if staged := stagedVersion(root, current); staged.Version != "" {
			state.Phase, state.Version, state.Message = "ready", staged.Version, "Restart Layer Depot to apply the staged update."
		} else {
			state.Phase, state.Message = "up-to-date", "Layer Depot is up to date."
		}
		return writeState(root, state)
	}
	state.Version, state.TotalBytes = available.Version, available.Bytes
	if available.verifiedRelease == readProof(filepath.Join(root, failedFile)) {
		return fmt.Errorf("Layer Depot %s previously failed to start; the previous version is still available", available.Version)
	}
	if !verifiedVersion(root, available.verifiedRelease) {
		state.Phase, state.Message = "downloading", "Downloading the Layer Depot update."
		if err := writeState(root, state); err != nil {
			return err
		}
		file, err := os.CreateTemp(root, ".layer-depot-update-*.zip")
		if err != nil {
			return err
		}
		defer os.Remove(file.Name())
		err = downloadRelease(assetClient(), available, file, func(bytes int64) error {
			state.DownloadedBytes = bytes
			return writeState(root, state)
		}, func() error {
			state.Phase, state.Message = "verifying", "Verifying the update’s SHA-256 checksum."
			return writeState(root, state)
		})
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		state.Phase, state.Message = "staging", "Preparing the verified version for the next launch."
		if err := writeState(root, state); err != nil {
			return err
		}
		if err := stageRelease(root, file.Name(), available.verifiedRelease); err != nil {
			return err
		}
	} else if err := writeJSON(filepath.Join(root, stagedFile), available.verifiedRelease); err != nil {
		return err
	}
	state.Phase, state.Message = "ready", "Restart Layer Depot to apply the staged update."
	state.DownloadedBytes = available.Bytes
	return writeState(root, state)
}
