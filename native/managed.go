package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	upstream "github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor"
	auth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	executor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	translator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
)

// One SDK conversation owns this sequential helper. The original executor store
// retains its upstream socket between commands and repairs stale connections.
var managedCodex = upstream.NewCodexWebsocketsExecutor(codexConfig())
var managedXAI = upstream.NewXAIWebsocketsExecutor(&config.Config{})

func managedRetryHeaders(err error, status int) http.Header {
	headers := make(http.Header)
	var upstreamHeaders interface{ Headers() http.Header }
	if errors.As(err, &upstreamHeaders) {
		copyRetryHeaders(headers, upstreamHeaders.Headers())
	}
	if status != http.StatusTooManyRequests || headers.Get("Retry-After") != "" || headers.Get("Retry-After-Ms") != "" {
		return headers
	}
	var wait interface{ RetryAfter() *time.Duration }
	if errors.As(err, &wait) {
		if duration := wait.RetryAfter(); duration != nil && *duration >= 0 {
			milliseconds := duration.Milliseconds()
			if *duration%time.Millisecond != 0 {
				milliseconds++
			}
			headers.Set("Retry-After-Ms", strconv.FormatInt(milliseconds, 10))
			return headers
		}
	}
	// Some executor handshake errors omit upstream headers. Surface the
	// throttle without an automatic retry when the wait is unknown.
	headers.Set("X-Should-Retry", "false")
	return headers
}

func managedResponses(c command, input io.Reader) error {
	raw, err := io.ReadAll(io.LimitReader(input, 256*1024*1024+1))
	if err != nil {
		return err
	}
	if len(raw) > 256*1024*1024 {
		return errors.New("request exceeds 256 MiB")
	}
	var body map[string]any
	if err = json.Unmarshal(raw, &body); err != nil {
		return err
	}
	a := responsesAuth(c)
	a.ID = c.Session
	source := translator.FormatOpenAIResponse
	if c.URL == "/v1/chat/completions" {
		source = translator.FormatOpenAI
	}
	opts := executor.Options{Stream: true, SourceFormat: source, ResponseFormat: source, Headers: header(c.Headers), OriginalRequest: raw,
		Metadata: map[string]any{executor.ExecutionSessionMetadataKey: c.Session}}
	var received atomic.Bool
	opts.WebSocketResponseObserver = func(context.Context, executor.WebSocketResponseEvent) { received.Store(true) }
	req := executor.Request{Model: text(body["model"]), Payload: raw}
	ctx, cancel := context.WithCancel(workerContext)
	defer cancel()
	var ws, fallback auth.ProviderExecutor
	switch c.Provider {
	case "codex":
		ws, fallback = managedCodex, managedCodex.CodexExecutor
	case "xai":
		ws, fallback = managedXAI, upstream.NewXAIExecutor(&config.Config{})
	default:
		return errors.New("provider has no managed Responses WebSocket executor")
	}
	result, err := ws.ExecuteStream(executor.WithDownstreamWebsocket(ctx), a, req, opts)
	if err != nil && c.Fallback && !received.Load() {
		var status interface{ StatusCode() int }
		// These startup failures occur before a response stream is returned.
		// Never fall back after output or for authentication/quota failures.
		if errors.As(err, &status) {
			switch status.StatusCode() {
			case 404, 405, 426, 501:
				result, err = fallback.ExecuteStream(ctx, a, req, opts)
			}
		}
	}
	if err != nil {
		status := 502
		var typed interface{ StatusCode() int }
		if errors.As(err, &typed) && typed.StatusCode() >= 400 && typed.StatusCode() <= 599 {
			status = typed.StatusCode()
		}
		headers := managedRetryHeaders(err, status)
		headers.Set("Content-Type", "application/json")
		payload, _ := json.Marshal(map[string]any{"error": map[string]string{"message": err.Error(), "type": "upstream_error"}})
		return emit(metadata{Status: status, Headers: pairs(headers)}, bytes.NewReader(payload))
	}
	reader, writer := io.Pipe()
	defer reader.Close()
	go func() {
		var failure error
		defer func() { _ = writer.CloseWithError(failure) }()
		for chunk := range result.Chunks {
			if chunk.Err != nil {
				var status interface{ StatusCode() int }
				if errors.As(chunk.Err, &status) {
					details := map[string]any{
						"message": chunk.Err.Error(), "type": "upstream_error", "code": "upstream_error", "status": status.StatusCode(),
					}
					retry := managedRetryHeaders(chunk.Err, status.StatusCode())
					if value := retry.Get("Retry-After"); value != "" {
						details["retry_after"] = value
					}
					if value := retry.Get("Retry-After-Ms"); value != "" {
						details["retry_after_ms"] = value
					}
					payload, _ := json.Marshal(map[string]any{"type": "error", "error": details})
					_, failure = writer.Write(append(append([]byte("data: "), payload...), '\n', '\n'))
					return
				}
				failure = chunk.Err
				return
			}
			// Executor chunks are logical SSE events, often without delimiters;
			// the Go HTTP handler normally supplies this framing.
			payload := bytes.TrimSpace(chunk.Payload)
			if len(payload) == 0 {
				continue
			}
			if !bytes.HasPrefix(payload, []byte("event:")) {
				data := bytes.TrimSpace(bytes.TrimPrefix(payload, []byte("data:")))
				var compact bytes.Buffer
				if json.Compact(&compact, data) == nil {
					payload = append([]byte("data: "), compact.Bytes()...)
				}
			}
			if !bytes.HasPrefix(payload, []byte("data:")) && !bytes.HasPrefix(payload, []byte("event:")) {
				payload = append([]byte("data: "), payload...)
			}
			payload = append(bytes.Clone(payload), '\n', '\n')
			if _, failure = writer.Write(payload); failure != nil {
				return
			}
		}
	}()
	headers := result.Headers.Clone()
	if headers == nil {
		headers = http.Header{}
	}
	headers.Set("Content-Type", "text/event-stream")
	for _, key := range []string{"Content-Length", "Content-Encoding", "Transfer-Encoding"} {
		headers.Del(key)
	}
	return emit(metadata{Status: 200, Headers: pairs(headers)}, reader)
}
