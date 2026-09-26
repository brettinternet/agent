package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/brettinternet/computer/internal/broker"
)

const defaultAddr = "127.0.0.1:8765"

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: computer init | serve | call time | call read-text <relative-path>")
	}
	base, err := os.Getwd()
	if err != nil {
		return err
	}
	switch args[0] {
	case "init":
		if len(args) != 1 {
			return errors.New("usage: computer init")
		}
		return initLocal(base)
	case "serve":
		if len(args) != 1 {
			return errors.New("usage: computer serve")
		}
		return serve(base)
	case "call":
		if len(args) == 2 && args[1] == "time" {
			return call("GET", "/v1/time", "")
		}
		if len(args) == 3 && args[1] == "read-text" {
			return call("POST", "/v1/read-text", args[2])
		}
		return errors.New("usage: computer call time | call read-text <relative-path>")
	default:
		return errors.New("unknown command")
	}
}

func initLocal(base string) error {
	private := filepath.Join(base, ".local")
	share := filepath.Join(private, "share")
	for _, dir := range []string{private, share} {
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return err
		}
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
			return fmt.Errorf("private directory must be a real directory with mode 0700: %s", dir)
		}
	}
	tokenFile := filepath.Join(private, "token")
	if _, err := os.Lstat(tokenFile); os.IsNotExist(err) {
		bytes := make([]byte, 32)
		if _, err := rand.Read(bytes); err != nil {
			return err
		}
		file, err := os.OpenFile(tokenFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, writeErr := fmt.Fprintln(file, base64.RawURLEncoding.EncodeToString(bytes))
		closeErr := file.Close()
		if writeErr != nil {
			return writeErr
		}
		if closeErr != nil {
			return closeErr
		}
	} else if err != nil {
		return err
	}
	if _, err := readToken(tokenFile); err != nil {
		return err
	}
	welcome := filepath.Join(share, "welcome.txt")
	file, err := os.OpenFile(welcome, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err == nil {
		_, writeErr := io.WriteString(file, "Hello from the host. This is the only shared example file.\n")
		closeErr := file.Close()
		if writeErr != nil {
			return writeErr
		}
		return closeErr
	}
	if !os.IsExist(err) {
		return err
	}
	return nil
}

func readToken(name string) (string, error) {
	info, err := os.Lstat(name)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("token must be a regular owner-only file")
	}
	data, err := os.ReadFile(name)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(data))
	if len(token) != 43 {
		return "", errors.New("token must be a 32-byte base64url value")
	}
	if _, err := base64.RawURLEncoding.DecodeString(token); err != nil {
		return "", errors.New("invalid token")
	}
	return token, nil
}

func loopbackAddress(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func serve(base string) error {
	addr := os.Getenv("COMPUTER_LISTEN")
	if addr == "" {
		addr = defaultAddr
	}
	if !loopbackAddress(addr) {
		return errors.New("COMPUTER_LISTEN must be a loopback IP address and port")
	}
	token, err := readToken(filepath.Join(base, ".local", "token"))
	if err != nil {
		return err
	}
	handler, err := broker.New(filepath.Join(base, ".local", "share"), token)
	if err != nil {
		return err
	}
	defer handler.Close()
	server := &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, MaxHeaderBytes: 8192}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	fmt.Fprintln(os.Stderr, "computer: listening on", addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
