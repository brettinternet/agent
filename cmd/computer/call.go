package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/brettinternet/computer/internal/broker"
)

// JSON may escape one source byte as six ASCII bytes (for example, a NUL).
const maxResponseBytes = 6*broker.MaxTextBytes + 1024

func call(method, endpoint, path string) error {
	tokenFile := os.Getenv("COMPUTER_TOKEN_FILE")
	if tokenFile == "" {
		tokenFile = filepath.Join(".local", "token")
	}
	token, err := readToken(tokenFile)
	if err != nil {
		return err
	}
	var body io.Reader
	if method == http.MethodPost {
		data, err := json.Marshal(struct {
			Path string `json:"path"`
		}{path})
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, "http://127.0.0.1:8765"+endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("broker returned HTTP %d", resp.StatusCode)
	}
	response, err := readResponse(resp.Body)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(response)
	return err
}

func readResponse(body io.Reader) ([]byte, error) {
	response, err := io.ReadAll(io.LimitReader(body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(response) > maxResponseBytes {
		return nil, errors.New("broker response too large")
	}
	return response, nil
}
