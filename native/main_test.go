package main

import (
	"bytes"
	"compress/gzip"
	"compress/lzw"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"testing"
)

type testRoundTripper func(*http.Request) (*http.Response, error)

func (f testRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Use the same compress encoding as CLIProxyAPI's Claude OAuth decoder. Multiple
// Content-Encoding lines must be combined before reversing their decoding order.
func TestRawRequestClaudeOAuthCompression(t *testing.T) {
	plain := []byte(`{"access_token":"fixture","expires_in":3600}`)
	for _, encodings := range [][]string{{"compress"}, {"gzip", "compress"}} {
		t.Run(encodings[0], func(t *testing.T) {
			encoded := plain
			for _, encoding := range encodings {
				var buf bytes.Buffer
				var writer io.WriteCloser
				if encoding == "gzip" {
					writer = gzip.NewWriter(&buf)
				} else {
					writer = lzw.NewWriter(&buf, lzw.MSB, 8)
				}
				if _, err := writer.Write(encoded); err != nil {
					t.Fatal(err)
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				encoded = bytes.Clone(buf.Bytes())
			}
			oldClients, oldContext, oldEmitted := clients, workerContext, emitted
			t.Cleanup(func() { clients, workerContext, emitted = oldClients, oldContext, oldEmitted })
			workerContext = context.Background()
			clients = map[string]*http.Client{"standard|": {Transport: testRoundTripper(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Encoding": encodings, "Content-Length": {"1"}}, Body: io.NopCloser(bytes.NewReader(encoded)), Request: r}, nil
			})}}
			out, err := os.CreateTemp(t.TempDir(), "frames")
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			oldStdout := os.Stdout
			os.Stdout = out
			t.Cleanup(func() { os.Stdout = oldStdout })
			err = rawRequest(command{URL: "http://localhost/fixture", Method: "GET"}, io.NopCloser(bytes.NewReader(nil)))
			os.Stdout = oldStdout
			if err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(out.Name())
			if err != nil {
				t.Fatal(err)
			}
			line, frames, found := bytes.Cut(raw, []byte{'\n'})
			if !found {
				t.Fatal("missing response metadata")
			}
			var meta metadata
			if err := json.Unmarshal(line, &meta); err != nil {
				t.Fatal(err)
			}
			if h := header(meta.Headers); h.Get("Content-Encoding") != "" || h.Get("Content-Length") != "" {
				t.Fatalf("decoded response retained encoded headers: %v", h)
			}
			reader := bytes.NewReader(frames)
			var decoded bytes.Buffer
			for {
				var size uint32
				if err := binary.Read(reader, binary.BigEndian, &size); err != nil {
					t.Fatal(err)
				}
				if size == 0 {
					break
				}
				if _, err := io.CopyN(&decoded, reader, int64(size)); err != nil {
					t.Fatal(err)
				}
			}
			if !bytes.Equal(decoded.Bytes(), plain) {
				t.Fatalf("decoded OAuth response = %q; want %q", decoded.Bytes(), plain)
			}
		})
	}
}
