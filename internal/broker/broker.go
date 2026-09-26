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
	"syscall"
	"time"
	"unicode/utf8"
)

const MaxTextBytes = 64 << 10

// Broker holds the validated share root for the lifetime of the server.
type Broker struct {
	root    *os.Root
	handler http.Handler
}

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) { b.handler.ServeHTTP(w, r) }
func (b *Broker) Close() error                                     { return b.root.Close() }

// New requires an existing private share directory and a nonempty token.
func New(share, token string) (*Broker, error) {
	if token == "" {
		return nil, errors.New("missing token")
	}
	root, err := filepath.Abs(share)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("share must be an owner-only real directory")
	}
	pinned, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	opened, err := pinned.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		_ = pinned.Close()
		return nil, errors.New("share changed during startup")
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
		text, status := readText(pinned, input.Path)
		if status != http.StatusOK {
			http.Error(w, "file not available", status)
			return
		}
		respond(w, status, struct {
			Text string `json:"text"`
		}{text})
	})

	return &Broker{root: pinned, handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})}, nil
}

func readText(share *os.Root, name string) (string, int) {
	if name == "." || !filepath.IsLocal(name) || strings.ContainsRune(name, 0) || len(name) > 256 {
		return "", http.StatusBadRequest
	}
	file, err := share.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if os.IsNotExist(err) {
		return "", http.StatusNotFound
	}
	if err != nil {
		return "", http.StatusForbidden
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
	if !utf8.Valid(data) {
		return "", http.StatusUnsupportedMediaType
	}
	return string(data), http.StatusOK
}

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
