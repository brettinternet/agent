package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestInitIsPrivateAndIdempotent(t *testing.T) {
	base := t.TempDir()
	if err := initLocal(base); err != nil {
		t.Fatal(err)
	}
	tokenFile := filepath.Join(base, ".local", "token")
	first, err := readToken(tokenFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(base, ".local"), filepath.Join(base, ".local", "share"), tokenFile} {
		info, err := os.Lstat(path)
		if err != nil || info.Mode().Perm()&0077 != 0 {
			t.Fatalf("insecure permissions on %s: %v %v", path, info, err)
		}
	}
	welcome := filepath.Join(base, ".local", "share", "welcome.txt")
	if err := os.WriteFile(welcome, []byte("keep user content"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := initLocal(base); err != nil {
		t.Fatal(err)
	}
	second, err := readToken(tokenFile)
	if err != nil || second != first {
		t.Fatalf("token rotated: %v", err)
	}
	contents, err := os.ReadFile(welcome)
	if err != nil || string(contents) != "keep user content" {
		t.Fatalf("welcome overwritten: %v", err)
	}
}

func TestRejectInsecureTokenAndSymlink(t *testing.T) {
	base := t.TempDir()
	if err := initLocal(base); err != nil {
		t.Fatal(err)
	}
	token := filepath.Join(base, ".local", "token")
	if err := os.Chmod(token, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := readToken(token); err == nil {
		t.Fatal("accepted world-readable token")
	}
	if err := os.Chmod(token, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(token, token+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(token+".old", token); err != nil {
		t.Fatal(err)
	}
	if _, err := readToken(token); err == nil {
		t.Fatal("accepted symlink token")
	}
	if err := initLocal(base); err == nil {
		t.Fatal("init accepted symlink token")
	}
}
