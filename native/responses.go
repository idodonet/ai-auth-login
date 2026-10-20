package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"

	codexauth "github.com/router-for-me/CLIProxyAPI/v8/internal/auth/codex"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	upstream "github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor/helps"
	auth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	executor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	translator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
)

func responsesAuth(c command) *auth.Auth {
	a := &auth.Auth{ID: "preparation", Provider: c.Provider, Attributes: map[string]string{}, Metadata: map[string]any{}}
	for _, key := range []string{"access_token", "account_id", "id_token", "refresh_token"} {
		if v := text(c.Credentials[key]); v != "" {
			a.Metadata[key] = v
		}
	}
	if v := text(c.Credentials["accessToken"]); v != "" {
		a.Metadata["access_token"] = v
	}
	if v := text(c.Credentials["accountId"]); v != "" {
		a.Metadata["account_id"] = v
	}
	if v := text(c.Credentials["apiKey"]); v != "" {
		a.Attributes["api_key"] = v
	}
	if v := text(c.Credentials["baseURL"]); v != "" {
		a.Attributes["base_url"] = v
	}
	if c.Provider == "codex" && text(c.Credentials["apiKey"]) == "" {
		// Otherwise upstream's final header policy replaces even the configured
		// OAuth User-Agent with its older hard-coded version. Keep API keys on
		// the original default policy and retain all executor body transforms.
		a.Attributes[auth.AttributeCodexDisableCloaking] = "true"
	}
	if c.Provider == "codex" && text(a.Metadata["account_id"]) == "" {
		if claims, err := codexauth.ParseJWTToken(text(a.Metadata["id_token"])); err == nil {
			a.Metadata["account_id"] = claims.CodexAuthInfo.ChatgptAccountID
		}
	}
	if c.Provider == "kimi" || c.Provider == "kimi-ai" {
		domain := "api.kimi.com"
		if c.Provider == "kimi-ai" {
			domain = "api.kimi.ai"
		}
		a.Attributes["base_url"] = "https://" + domain + "/coding"
		a.Metadata["device_id"] = text(c.Credentials["deviceID"])
	}
	if c.Provider == "vertex" {
		a.Attributes["api_key"] = text(c.Credentials["accessToken"])
		a.Attributes["base_url"] = helps.VertexServiceAccountOpenAPIBaseURL("", "v1", text(c.Credentials["project"]), text(c.Credentials["location"]))
	}
	if c.Provider == "claude" {
		a.ID = text(c.Credentials["accountId"])
		if a.ID == "" {
			a.ID = c.Session
		}
		a.Metadata["account_uuid"] = text(c.Credentials["accountId"])
		if device := text(c.Credentials["clientDeviceId"]); device != "" {
			a.Metadata["claude_device_ids"] = []string{device}
		}
	}
	return a
}

func responsesExecutor(provider string) auth.ProviderExecutor {
	if provider == "claude" {
		return upstream.NewClaudeExecutor(&config.Config{})
	}
	if provider == "kimi" || provider == "kimi-ai" {
		return upstream.NewKimiExecutor(&config.Config{})
	}
	if provider == "vertex" {
		return upstream.NewOpenAICompatExecutor("vertex", &config.Config{})
	}
	if provider == "codex" {
		return upstream.NewCodexExecutor(codexConfig())
	}
	return upstream.NewXAIExecutor(&config.Config{})
}

func responsesHost(c command) string {
	if c.Provider == "claude" {
		return "api.anthropic.com"
	}
	if c.Provider == "kimi" {
		return "api.kimi.com"
	}
	if c.Provider == "kimi-ai" {
		return "api.kimi.ai"
	}
	if c.Provider == "vertex" {
		base, _ := url.Parse(responsesAuth(c).Attributes["base_url"])
		return base.Hostname()
	}
	if base, err := url.Parse(text(c.Credentials["baseURL"])); err == nil && base.Hostname() != "" {
		return base.Hostname()
	}
	if c.Provider == "codex" {
		return "chatgpt.com"
	}
	if c.URL == "/v1/responses/compact" {
		return "api.x.ai"
	}
	if text(c.Credentials["apiKey"]) != "" {
		return "api.x.ai"
	}
	return "cli-chat-proxy.grok.com"
}

func hasCompactionTrigger(body map[string]any) bool {
	items, _ := body["input"].([]any)
	for _, item := range items {
		if v, ok := item.(map[string]any); ok && text(v["type"]) == "compaction_trigger" {
			return true
		}
	}
	return false
}

// Replay preparation against an injected response, never against a network.
// This retains the original executor's paired namespace/tool/reasoning transforms.
type responseCapture struct {
	response *http.Response
	host     string
	used     bool
}

func (r *responseCapture) RoundTrip(req *http.Request) (*http.Response, error) {
	if r.used || req.URL.Hostname() != r.host {
		return nil, errors.New("unexpected network call during response translation")
	}
	r.used = true
	_ = req.Body.Close()
	r.response.Request = req
	return r.response, nil
}

func translateResponses(c command, input io.Reader) error {
	if c.Provider != "codex" && c.Provider != "xai" && c.Provider != "kimi" && c.Provider != "kimi-ai" && c.Provider != "vertex" && c.Provider != "claude" {
		return errors.New("unsupported Responses provider")
	}
	var size uint32
	if err := binary.Read(input, binary.BigEndian, &size); err != nil {
		return err
	}
	if size > 256*1024*1024 {
		return errors.New("Responses translation context exceeds limit")
	}
	raw := make([]byte, int(size))
	if _, err := io.ReadFull(input, raw); err != nil {
		return err
	}
	var original map[string]any
	if err := json.Unmarshal(raw, &original); err != nil {
		return err
	}
	from := translator.FormatOpenAIResponse
	if c.URL == "/v1/chat/completions" {
		from = translator.FormatOpenAI
	}
	if c.Provider == "vertex" {
		original["model"] = helps.NormalizeVertexOpenAPIModel(text(original["model"]))
		raw, _ = json.Marshal(original)
	}
	opts := executor.Options{Stream: true, SourceFormat: from, ResponseFormat: translator.FormatOpenAIResponse, OriginalRequest: raw, Headers: header(c.Headers)}
	if c.Session != "" {
		opts.Metadata = map[string]any{executor.ExecutionSessionMetadataKey: c.Session}
	}
	contentType := "text/event-stream"
	if c.Method == "json" {
		contentType = "application/json"
	}
	response := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {contentType}}, Body: io.NopCloser(input)}
	hostCommand := c
	if c.Provider == "xai" && hasCompactionTrigger(original) {
		hostCommand.URL = "/v1/responses/compact"
	}
	rt := &responseCapture{response: response, host: responsesHost(hostCommand)}
	ctx, cancel := context.WithCancel(context.WithValue(workerContext, "cliproxy.roundtripper", http.RoundTripper(rt)))
	defer cancel()
	if (c.Provider == "vertex" || c.Provider == "claude") && c.Method == "json" {
		opts.Stream = false
		result, err := responsesExecutor(c.Provider).Execute(ctx, responsesAuth(c), executor.Request{Model: text(original["model"]), Payload: raw}, opts)
		if err != nil {
			return err
		}
		var value map[string]any
		if err = json.Unmarshal(result.Payload, &value); err != nil {
			return err
		}
		typeName := "response.completed"
		if text(value["status"]) == "incomplete" {
			typeName = "response.incomplete"
		}
		if text(value["status"]) == "failed" {
			typeName = "response.failed"
		}
		payload, _ := json.Marshal(map[string]any{"type": typeName, "response": value})
		return emit(metadata{Status: 200, Headers: [][2]string{{"Content-Type", "text/event-stream"}}}, bytes.NewReader(append(append([]byte("data: "), payload...), '\n', '\n')))
	}
	result, err := responsesExecutor(c.Provider).ExecuteStream(ctx, responsesAuth(c), executor.Request{Model: text(original["model"]), Payload: raw}, opts)
	if err != nil {
		return err
	}
	reader, writer := io.Pipe()
	defer reader.Close()
	go func() {
		var failure error
		defer func() { _ = writer.CloseWithError(failure) }()
		for chunk := range result.Chunks {
			if chunk.Err != nil {
				var status interface{ StatusCode() int }
				var scoped interface{ IsRequestScoped() bool }
				truncated := errors.As(chunk.Err, &scoped) && scoped.IsRequestScoped() && errors.As(chunk.Err, &status) && status.StatusCode() == http.StatusRequestTimeout
				truncated = truncated || (c.Provider == "claude" && chunk.Err.Error() == "upstream stream closed before message_stop")
				if !truncated && errors.As(chunk.Err, &status) {
					payload, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]any{"message": chunk.Err.Error(), "code": "upstream_error", "type": "upstream_error", "status": status.StatusCode()}})
					_, failure = writer.Write(append(append([]byte("data: "), payload...), '\n', '\n'))
					return
				}
				failure = chunk.Err
				return
			}
			payload := bytes.TrimSpace(chunk.Payload)
			if len(payload) == 0 {
				continue
			}
			if !bytes.HasPrefix(payload, []byte("data:")) && !bytes.HasPrefix(payload, []byte("event:")) {
				payload = append([]byte("data: "), payload...)
			}
			if _, failure = writer.Write(append(bytes.Clone(payload), '\n', '\n')); failure != nil {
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
