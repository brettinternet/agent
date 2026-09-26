package broker

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	handler, err := New(share, "test-token")
	if err != nil {
		t.Fatal(err)
	}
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

func TestNewRequiresTokenAndShare(t *testing.T) {
	if _, err := New(t.TempDir(), ""); err == nil {
		t.Fatal("empty token accepted")
	}
	if _, err := New(filepath.Join(t.TempDir(), "missing"), "token"); err == nil {
		t.Fatal("missing share accepted")
	}
}
