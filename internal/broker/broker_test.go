package broker

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func request(handler http.Handler, method, endpoint, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, endpoint, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	return res
}

func TestBroker(t *testing.T) {
	share := t.TempDir()
	if err := os.Chmod(share, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(share, "ok.txt"), []byte("allowed"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("must not leak"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(share, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(share, "large.txt"), bytes.Repeat([]byte("x"), MaxTextBytes+1), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(share, "binary.txt"), []byte{0xff}, 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := New(share, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	defer handler.Close()
	for _, tc := range []struct {
		name, method, endpoint, token, body string
		status                              int
	}{
		{"time", "GET", "/v1/time", "test-token", "", 200},
		{"no token", "GET", "/v1/time", "", "", 401},
		{"wrong token", "GET", "/v1/time", "wrong", "", 401},
		{"read", "POST", "/v1/read-text", "test-token", `{"path":"ok.txt"}`, 200},
		{"read without token", "POST", "/v1/read-text", "", `{"path":"ok.txt"}`, 401},
		{"traversal", "POST", "/v1/read-text", "test-token", `{"path":"../secret.txt"}`, 400},
		{"absolute", "POST", "/v1/read-text", "test-token", `{"path":"/etc/passwd"}`, 400},
		{"symlink escape", "POST", "/v1/read-text", "test-token", `{"path":"link.txt"}`, 403},
		{"large", "POST", "/v1/read-text", "test-token", `{"path":"large.txt"}`, 413},
		{"binary", "POST", "/v1/read-text", "test-token", `{"path":"binary.txt"}`, 415},
		{"missing", "POST", "/v1/read-text", "test-token", `{"path":"missing.txt"}`, 404},
		{"directory", "POST", "/v1/read-text", "test-token", `{"path":"subdir"}`, 404},
		{"unknown field", "POST", "/v1/read-text", "test-token", `{"path":"ok.txt","other":1}`, 400},
		{"extra json", "POST", "/v1/read-text", "test-token", `{"path":"ok.txt"}{}`, 400},
		{"oversized json", "POST", "/v1/read-text", "test-token", `{"path":"` + strings.Repeat("x", 1100) + `"}`, 400},
		{"wrong method", "GET", "/v1/read-text", "test-token", "", 405},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := request(handler, tc.method, tc.endpoint, tc.token, tc.body)
			if res.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", res.Code, tc.status, res.Body.String())
			}
			if strings.Contains(res.Body.String(), "must not leak") {
				t.Fatal("returned data outside share")
			}
			if res.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("response may be cached")
			}
			if tc.name == "read" {
				var output struct{ Text string }
				if err := json.Unmarshal(res.Body.Bytes(), &output); err != nil || output.Text != "allowed" {
					t.Fatalf("unexpected response: %q %v", res.Body.String(), err)
				}
			}
		})
	}
}

func TestPinnedShareSurvivesReplacement(t *testing.T) {
	parent := t.TempDir()
	share := filepath.Join(parent, "share")
	if err := os.Mkdir(share, 0700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "private.txt"), []byte("outside content"), 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := New(share, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	defer handler.Close()
	if err := os.Rename(share, filepath.Join(parent, "original")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, share); err != nil {
		t.Fatal(err)
	}
	res := request(handler, "POST", "/v1/read-text", "test-token", `{"path":"private.txt"}`)
	if res.Code == http.StatusOK || strings.Contains(res.Body.String(), "outside content") {
		t.Fatalf("share was retargeted: %d %q", res.Code, res.Body.String())
	}
}

func TestFIFOReadDoesNotBlock(t *testing.T) {
	share := t.TempDir()
	if err := os.Chmod(share, 0700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(share, "pipe"), 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := New(share, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	defer handler.Close()
	done := make(chan int, 1)
	go func() {
		done <- request(handler, "POST", "/v1/read-text", "test-token", `{"path":"pipe"}`).Code
	}()
	select {
	case status := <-done:
		if status != http.StatusNotFound {
			t.Fatalf("FIFO returned %d", status)
		}
	case <-time.After(time.Second):
		t.Fatal("FIFO read blocked")
	}
}

func TestNewRequiresTokenAndPrivateShare(t *testing.T) {
	share := t.TempDir()
	if err := os.Chmod(share, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := New(share, ""); err == nil {
		t.Fatal("empty token accepted")
	}
	if _, err := New(filepath.Join(t.TempDir(), "missing"), "token"); err == nil {
		t.Fatal("missing share accepted")
	}
	parent := t.TempDir()
	link := filepath.Join(parent, "link")
	if err := os.Symlink(share, link); err != nil {
		t.Fatal(err)
	}
	if _, err := New(link, "token"); err == nil {
		t.Fatal("symlink share accepted")
	}
	if err := os.Chmod(share, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := New(share, "token"); err == nil {
		t.Fatal("world-readable share accepted")
	}
}
