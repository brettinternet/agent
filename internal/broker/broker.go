// Package broker exposes a small, authenticated set of host capabilities.
package broker

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const MaxTextBytes = 64 << 10

// New requires an existing private share directory and a nonempty token.
func New(share, token string) (http.Handler, error) {
	if token == "" {
		return nil, errors.New("missing token")
	}
	root, err := filepath.EvalSymlinks(share)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil, errors.New("share must be a directory")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/time", func(w http.ResponseWriter, _ *http.Request) {
		respond(w, http.StatusOK, struct {
			Time string `json:"time"`
		}{time.Now().UTC().Format(time.RFC3339)})
	})
	mux.HandleFunc("POST /v1/read-text", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		var input struct {
			Path string `json:"path"`
		}
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&input); err != nil {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		if err := dec.Decode(new(any)); err != io.EOF {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		text, status := readText(root, input.Path)
		if status != http.StatusOK {
			http.Error(w, "file not available", status)
			return
		}
		respond(w, status, struct {
			Text string `json:"text"`
		}{text})
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	}), nil
}

func readText(root, name string) (string, int) {
	if name == "." || !filepath.IsLocal(name) || strings.ContainsRune(name, 0) || len(name) > 256 {
		return "", http.StatusBadRequest
	}
	resolved, err := filepath.EvalSymlinks(filepath.Join(root, name))
	if err != nil {
		return "", http.StatusNotFound
	}
	rel, err := filepath.Rel(root, resolved)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", http.StatusForbidden
	}
	file, err := os.Open(resolved)
	if err != nil {
		return "", http.StatusNotFound
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return "", http.StatusNotFound
	}
	if info.Size() > MaxTextBytes {
		return "", http.StatusRequestEntityTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(file, MaxTextBytes+1))
	if err != nil {
		return "", http.StatusInternalServerError
	}
	if len(data) > MaxTextBytes {
		return "", http.StatusRequestEntityTooLarge
	}
	return string(data), http.StatusOK
}

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
