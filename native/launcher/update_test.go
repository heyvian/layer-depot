package main

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func releaseFixture(text, digest string) githubRelease {
	tag := "native-v" + text
	name := "Layer-Depot-Native-" + text + "-Windows-x64.zip"
	return githubRelease{Tag: tag, Assets: []githubAsset{
		{Name: name, URL: releaseDownload + tag + "/" + name, Size: 1024, Digest: digest},
	}}
}

func TestSelectNewestNativeRelease(t *testing.T) {
	digest := strings.Repeat("a", 64)
	latest := releaseFixture("0.3.10", "sha256:"+digest)
	evenLater := releaseFixture("0.4.0", "sha256:"+digest)
	evenLater.Draft = true
	early := releaseFixture("0.3.9", "sha256:"+digest)
	desktop := releaseFixture("0.5.0", "sha256:"+digest)
	desktop.Tag = "v0.5.0"
	beta := releaseFixture("0.6.0-beta.1", "sha256:"+digest)
	chosen, err := selectRelease([]githubRelease{early, evenLater, desktop, beta, latest}, "0.3.0")
	if err != nil || chosen.Version != "0.3.10" || chosen.SHA256 != digest || chosen.URL != latest.Assets[0].URL {
		t.Fatalf("selectRelease() = %#v, %v", chosen, err)
	}
	chosen, err = selectRelease([]githubRelease{early, latest}, "0.3.10")
	if err != nil || chosen.Version != "" {
		t.Fatalf("selectRelease() returned an older update: %#v, %v", chosen, err)
	}
}

func TestReleaseRequiresOfficialAssetAndChecksum(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	for name, incomplete := range map[string]githubRelease{
		"missing digest": releaseFixture("0.3.1", ""),
		"bad digest":     releaseFixture("0.3.1", "sha256:not-a-digest"),
		"asset redirect": releaseFixture("0.3.1", digest),
	} {
		t.Run(name, func(t *testing.T) {
			if name == "asset redirect" {
				incomplete.Assets[0].URL = "https://example.test/release.zip"
			}
			if _, err := selectRelease([]githubRelease{incomplete}, "0.3.0"); err == nil {
				t.Fatal("selectRelease() accepted unverified release metadata")
			}
		})
	}
}

func peFixture(dll bool) []byte {
	pe := make([]byte, 90)
	copy(pe, "MZ")
	binary.LittleEndian.PutUint32(pe[0x3c:], 64)
	copy(pe[64:], "PE\x00\x00")
	binary.LittleEndian.PutUint16(pe[68:], 0x8664)
	binary.LittleEndian.PutUint16(pe[88:], 0x20b)
	if dll {
		binary.LittleEndian.PutUint16(pe[86:], 0x2000)
	}
	return pe
}

func runtimeFixture(t *testing.T, root, version string) {
	t.Helper()
	directory := filepath.Join(root, "versions", version)
	if err := os.MkdirAll(filepath.Join(directory, "resources"), 0755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string][]byte{"orca-slicer.exe": peFixture(false), "OrcaSlicer.dll": peFixture(true)} {
		if err := os.WriteFile(filepath.Join(directory, name), body, 0644); err != nil {
			t.Fatal(err)
		}
	}
}

type zipEntry struct {
	Name string
	Data []byte
	Mode os.FileMode
}

func zipFixture(t *testing.T, entries ...zipEntry) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "layer-depot.zip")
	output, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(output)
	for _, entry := range entries {
		header := &zip.FileHeader{Name: entry.Name, Method: zip.Deflate}
		header.SetMode(entry.Mode)
		item, err := writer.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := item.Write(entry.Data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := output.Close(); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestStageKeepsEarlierVersionAndRequiresMatchingProof(t *testing.T) {
	root := t.TempDir()
	runtimeFixture(t, root, "0.3.0")
	existing := filepath.Join(root, "Layer Depot.exe")
	if err := os.WriteFile(existing, []byte("existing launcher"), 0644); err != nil {
		t.Fatal(err)
	}
	archive := zipFixture(t,
		zipEntry{"Layer Depot.exe", []byte("new launcher"), 0644},
		zipEntry{"versions/0.3.1/orca-slicer.exe", peFixture(false), 0644},
		zipEntry{"versions/0.3.1/OrcaSlicer.dll", peFixture(true), 0644},
		zipEntry{"versions/0.3.1/resources/profile.txt", []byte("preset"), 0644},
	)
	available := verifiedRelease{"0.3.1", strings.Repeat("a", 64)}
	if err := stageRelease(root, archive, available); err != nil {
		t.Fatal(err)
	}
	if err := stageRelease(root, archive, available); err != nil {
		t.Fatalf("staging again: %v", err)
	}
	if current, err := currentVersion(root); current != "0.3.0" || err != nil {
		t.Fatalf("staging changed current version: %q, %v", current, err)
	}
	if actual := stagedVersion(root, "0.3.0"); actual != available {
		t.Fatalf("stagedVersion() = %#v, want %#v", actual, available)
	}
	if launcher, err := os.ReadFile(existing); err != nil || string(launcher) != "existing launcher" {
		t.Fatalf("staging unexpectedly replaced or removed the running launcher: %q, %v", launcher, err)
	}
	if err := writeJSON(filepath.Join(root, failedFile), available); err != nil {
		t.Fatal(err)
	}
	if actual := stagedVersion(root, "0.3.0"); actual.Version != "" {
		t.Fatalf("failed update must not launch again: %#v", actual)
	}
	different := verifiedRelease{available.Version, strings.Repeat("b", 64)}
	if err := stageRelease(root, archive, different); err == nil {
		t.Fatal("an existing version directory was accepted for a different digest")
	}
}

func directoryAlias(t *testing.T, target, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		output, err := exec.Command("cmd.exe", "/c", "mklink", "/J", link, target).CombinedOutput()
		if err != nil {
			t.Skipf("cannot create an NTFS directory junction: %v (%s)", err, output)
		}
		return
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeDistinguishesInstallAliasesFromRedirectedVersionFolders(t *testing.T) {
	installed := t.TempDir()
	runtimeFixture(t, installed, "0.3.0")

	rootAlias := filepath.Join(t.TempDir(), "install")
	directoryAlias(t, installed, rootAlias)
	if _, err := runtimePath(rootAlias, "0.3.0"); err != nil {
		t.Fatalf("could not open a complete install at an aliased path: %v", err)
	}

	root := t.TempDir()
	versions := filepath.Join(root, "versions")
	directoryAlias(t, filepath.Join(installed, "versions"), versions)
	if _, err := runtimePath(root, "0.3.0"); err == nil {
		t.Fatal("runtime accepted a redirected versions directory")
	}
	if _, err := installedVersions(root); err == nil {
		t.Fatal("version discovery accepted a redirected versions directory")
	}

	root = t.TempDir()
	versions = filepath.Join(root, "versions")
	if err := os.Mkdir(versions, 0755); err != nil {
		t.Fatal(err)
	}
	directoryAlias(t, filepath.Join(installed, "versions", "0.3.0"), filepath.Join(versions, "0.3.0"))
	if _, err := runtimePath(root, "0.3.0"); err == nil {
		t.Fatal("runtime accepted a redirected version directory")
	}
}

func TestRejectsUnsafeWindowsZipEntries(t *testing.T) {
	for _, name := range []string{"../escape.exe", "/outside.exe", "versions/0.3.1/../../escape.exe",
		"versions/0.3.1/a\\b", "versions/0.3.1/aux.txt", "versions/0.3.1/COM¹.log",
		"versions/0.3.1/file.txt:stream", "versions/0.3.1/hidden. ", "versions/0.3.1//d", "versions/0.3.1/.."} {
		t.Run(name, func(t *testing.T) {
			archive := zipFixture(t, zipEntry{name, []byte("input"), 0644})
			err := extractRuntime(archive, t.TempDir(), "0.3.1")
			if err == nil || !strings.Contains(err.Error(), "the update ZIP") {
				t.Fatalf("unexpected extraction result for %q: %v", name, err)
			}
		})
	}
	archive := zipFixture(t, zipEntry{"versions/0.3.1/symlink", []byte("../file"), os.ModeSymlink | 0777})
	if err := extractRuntime(archive, t.TempDir(), "0.3.1"); err == nil || !strings.Contains(err.Error(), "special file") {
		t.Fatalf("symlink archive result: %v", err)
	}
	archive = zipFixture(t, zipEntry{"versions/0.3.1/readme.txt", []byte("a"), 0644},
		zipEntry{"versions/0.3.1/README.TXT", []byte("b"), 0644})
	if err := extractRuntime(archive, t.TempDir(), "0.3.1"); err == nil || !strings.Contains(err.Error(), "colliding") {
		t.Fatalf("colliding archive result: %v", err)
	}
}

func TestReleaseArchiveFixture(t *testing.T) {
	archive := os.Getenv("LAYER_DEPOT_TEST_ARCHIVE")
	version := os.Getenv("LAYER_DEPOT_TEST_VERSION")
	if archive == "" && version == "" {
		t.Skip("set LAYER_DEPOT_TEST_ARCHIVE and LAYER_DEPOT_TEST_VERSION to verify a packaged release")
	}
	if archive == "" || version == "" {
		t.Fatal("both LAYER_DEPOT_TEST_ARCHIVE and LAYER_DEPOT_TEST_VERSION are required")
	}
	if err := extractRuntime(archive, t.TempDir(), version); err != nil {
		t.Fatalf("the updater cannot stage the packaged Layer Depot %s ZIP: %v", version, err)
	}
}

func TestRestartProjectOnlyReopensAnAvailable3MF(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "Saved project.3MF")
	if err := os.WriteFile(project, []byte("project"), 0644); err != nil {
		t.Fatal(err)
	}
	resolved, err := filepath.EvalSymlinks(project)
	if err != nil {
		t.Fatal(err)
	}
	if actual := restartProject(project); len(actual) != 1 || !samePath(actual[0], resolved) {
		t.Fatalf("restartProject() did not forward the available saved project: %#v", actual)
	}
	link := filepath.Join(root, "Linked Project.3mf")
	if err := os.Symlink(project, link); err == nil {
		if actual := restartProject(link); len(actual) != 1 || !samePath(actual[0], resolved) {
			t.Fatalf("restartProject() did not resolve the saved project link: %#v", actual)
		}
	}
	if err := os.Remove(project); err != nil {
		t.Fatal(err)
	}
	for _, unavailable := range []string{project, link, "--datadir", "relative.3mf", filepath.Join(root, "setup.exe")} {
		if args := restartProject(unavailable); len(args) != 0 {
			t.Fatalf("restartProject(%q) forwarded an unavailable or invalid project: %#v", unavailable, args)
		}
	}
}

type fixtureTransport func(*http.Request) (*http.Response, error)

func (f fixtureTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestDownloadVerifiesByteCountAndSHA256(t *testing.T) {
	body := "windows release bytes"
	sum := sha256.Sum256([]byte(body))
	correct := hex.EncodeToString(sum[:])
	for _, test := range []struct {
		name      string
		digest    string
		stream    string
		wantError bool
	}{
		{"complete", correct, body, false},
		{"bad checksum", strings.Repeat("a", 64), body, true},
		{"too long", correct, body + "extra", true},
		{"truncated", correct, body[:len(body)-1], true},
	} {
		t.Run(test.name, func(t *testing.T) {
			file, err := os.CreateTemp(t.TempDir(), "download")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			client := &http.Client{Transport: fixtureTransport(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(test.stream)), ContentLength: -1}, nil
			})}
			proof := verifiedRelease{"0.3.1", test.digest}
			update := release{proof, releaseDownload + "native-v0.3.1/example.zip", int64(len(body))}
			err = downloadRelease(client, update, file, func(received int64) error {
				if received != int64(len(body)) {
					return fmt.Errorf("unexpected progress %d", received)
				}
				return nil
			}, func() error { return nil })
			if (err != nil) != test.wantError {
				t.Fatalf("unexpected verification result: %v", err)
			}
		})
	}
}
