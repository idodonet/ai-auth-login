// Reuses CLIProxyAPI v8.1.2 (8522538), MIT licensed; see ../NOTICE.
package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/lzw"
	"compress/zlib"
	"context"
	stdtls "crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/gofrs/flock"
	"github.com/klauspost/compress/zstd"
	claudeauth "github.com/router-for-me/CLIProxyAPI/v8/internal/auth/claude"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	upstream "github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor/helps"
	_ "github.com/router-for-me/CLIProxyAPI/v8/internal/translator"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/util"
	auth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	executor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	session "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	translator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
	log "github.com/sirupsen/logrus"
)

const maxFrame = 64 * 1024

var emitted bool
var workerContext context.Context

type command struct {
	Provider     string         `json:"provider"`
	Operation    string         `json:"operation"`
	URL          string         `json:"url"`
	Method       string         `json:"method"`
	Headers      [][2]string    `json:"headers"`
	HasBody      bool           `json:"hasBody"`
	Wire         bool           `json:"wire"`
	Redirect     string         `json:"redirect"`
	Credentials  map[string]any `json:"credentials"`
	Count        bool           `json:"count"`
	Native       bool           `json:"native"`
	Continuities []continuity   `json:"continuities"`
	Model        string         `json:"model"`
	Stream       bool           `json:"stream"`
	Session      string         `json:"session"`
	Fallback     bool           `json:"fallback"`
	PollMs       int            `json:"pollMs"`
}
type continuity struct {
	Identity string `json:"identity"`
	Session  string `json:"session"`
	Message  string `json:"message"`
	Request  string `json:"request"`
	Prompt   string `json:"prompt"`
	Date     string `json:"date"`
}
type metadata struct {
	Continuity *continuity       `json:"continuity,omitempty"`
	Status     int               `json:"status"`
	Headers    [][2]string       `json:"headers,omitempty"`
	URL        string            `json:"url,omitempty"`
	Error      string            `json:"error,omitempty"`
	Stream     bool              `json:"stream,omitempty"`
	Aliases    map[string]string `json:"aliases,omitempty"`
}

// Each worker is sequential. Length-prefixed body frames bound buffering in both directions.
type frames struct {
	r    *bufio.Reader
	left uint32
	done bool
}

func (f *frames) Read(p []byte) (int, error) {
	if f.done {
		return 0, io.EOF
	}
	if f.left == 0 {
		var n uint32
		if err := binary.Read(f.r, binary.BigEndian, &n); err != nil {
			if err == io.EOF {
				err = io.ErrUnexpectedEOF
			}
			return 0, err
		}
		if n == 0 {
			f.done = true
			return 0, io.EOF
		}
		if n > maxFrame {
			return 0, fmt.Errorf("oversized IPC frame")
		}
		f.left = n
	}
	if uint32(len(p)) > f.left {
		p = p[:f.left]
	}
	n, err := f.r.Read(p)
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	f.left -= uint32(n)
	return n, err
}
func (f *frames) Close() error { _, err := io.Copy(io.Discard, f); return err }
func emit(m metadata, body io.Reader) error {
	emitted = true
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if _, err = os.Stdout.Write(append(b, '\n')); err != nil {
		return err
	}
	if body != nil {
		buf := make([]byte, maxFrame)
		for {
			n, e := body.Read(buf)
			if n > 0 {
				if err = binary.Write(os.Stdout, binary.BigEndian, uint32(n)); err != nil {
					return err
				}
				if _, err = os.Stdout.Write(buf[:n]); err != nil {
					return err
				}
			}
			if e == io.EOF {
				break
			}
			if e != nil {
				return e
			}
		}
	}
	return binary.Write(os.Stdout, binary.BigEndian, uint32(0))
}
func header(pairs [][2]string) http.Header {
	h := make(http.Header)
	for _, p := range pairs {
		h.Add(p[0], p[1])
	}
	return h
}

func copyRetryHeaders(target, source http.Header) {
	for _, name := range []string{"Retry-After", "Retry-After-Ms", "X-Should-Retry"} {
		if value := source.Get(name); value != "" {
			target.Set(name, value)
		}
	}
}

func pairs(h http.Header) [][2]string {
	var out [][2]string
	for k, vs := range h {
		for _, v := range vs {
			out = append(out, [2]string{k, v})
		}
	}
	return out
}
func text(v any) string { s, _ := v.(string); return s }

var clients = map[string]*http.Client{}

func clientFor(req *http.Request) *http.Client {
	proxyURL := ""
	if p, err := http.ProxyFromEnvironment(req); err == nil && p != nil {
		proxyURL = p.String()
	}
	host := req.URL.Hostname()
	kind := "standard"
	if host == "chatgpt.com" {
		kind = "claude"
	}
	if host == "api.anthropic.com" || host == "platform.claude.com" {
		kind = "claude"
		if host == "platform.claude.com" || strings.HasPrefix(req.URL.Path, "/api/oauth/") {
			kind = "claude-oauth"
		}
	}
	if strings.Contains(host, "cloudcode-pa") {
		kind = "antigravity"
	}
	if host == "server.codeium.com" {
		kind = "devin"
	}
	key := kind + "|" + proxyURL
	if c := clients[key]; c != nil {
		return c
	}
	cfg := &config.Config{}
	cfg.ProxyURL = proxyURL
	var c *http.Client
	switch kind {
	case "claude":
		c = helps.NewUtlsHTTPClient(context.Background(), cfg, nil, 0)
	case "claude-oauth":
		c = claudeauth.NewAnthropicHttpClient(&cfg.SDKConfig)
	case "devin":
		c = helps.NewDevinHTTPClient(context.Background(), cfg, nil, 0)
	default:
		c = helps.NewProxyAwareHTTPClient(context.Background(), cfg, nil, 0)
		if kind == "antigravity" {
			base, ok := c.Transport.(*http.Transport)
			if !ok || base == nil {
				base = http.DefaultTransport.(*http.Transport)
			}
			tr := base.Clone()
			tr.ForceAttemptHTTP2 = false
			tr.TLSNextProto = make(map[string]func(string, *stdtls.Conn) http.RoundTripper)
			if tr.TLSClientConfig == nil {
				tr.TLSClientConfig = &stdtls.Config{}
			} else {
				tr.TLSClientConfig = tr.TLSClientConfig.Clone()
			}
			tr.TLSClientConfig.NextProtos = nil
			// Match the native Antigravity client exactly (CLIProxyAPI v8.1.2
			// cloneTransportWithHTTP11: "Native Antigravity sends no ALPN extension.
			// With HTTP/2 disabled above, an empty NextProtos keeps the wire shape
			// aligned while using HTTP/1.1"): HTTP/1.1, no ALPN, small keep-alive
			// pool. GFE closes HTTP/1.1 idle connections near 210s; stay below it.
			tr.MaxIdleConnsPerHost = 2
			tr.DisableKeepAlives = false
			tr.IdleConnTimeout = 30 * time.Second
			c.Transport = tr
		}
	}
	// Redirect ownership stays with Node, where streaming bodies and credential stripping are explicit.
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	clients[key] = c
	return c
}

// Capture the fully prepared upstream request without contacting a provider. This runs
// the original executor's body, signing, cache, identity, beta and alias pipeline.
type capture struct {
	request    *http.Request
	payload    []byte
	continuity *continuity
	host       string
}

func (c *capture) RoundTrip(r *http.Request) (*http.Response, error) {
	host := c.host
	if host == "" {
		host = "api.anthropic.com"
	}
	if r.URL.Hostname() != host {
		return nil, errors.New("unexpected network call during request preparation")
	}
	b, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	c.request = r.Clone(r.Context())
	c.payload = b
	if cc := helps.ClaudeContinuityContextFromContext(r.Context()); cc != nil && cc.Initialized {
		c.continuity = &continuity{Session: helps.ClaudeSessionIDFromContext(r.Context()), Prompt: cc.PromptID, Date: cc.PinnedDate}
	}
	return &http.Response{StatusCode: 502, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("preparation complete")), Request: r}, nil
}

// Execute against a capture-only transport so normalization uses the pinned
// executor without making an upstream call or maintaining a second port.
func prepareBody(c command, input io.Reader) error {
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
	requestedStream, _ := body["stream"].(bool)
	if c.Provider == "aistudio" {
		from := translator.FormatGemini
		if c.URL == "chat" {
			from = translator.FormatOpenAI
		} else {
			delete(body, "stream")
			raw, _ = json.Marshal(body)
		}
		req := executor.Request{Model: text(body["model"]), Payload: raw}
		if c.Count {
			req.Metadata = map[string]any{"action": "countTokens"}
		}
		payload, err := studioRequest(workerContext, req, executor.Options{SourceFormat: from, OriginalRequest: raw}, requestedStream)
		if err != nil {
			return err
		}
		return emit(metadata{Status: 200}, bytes.NewReader(payload))
	}
	if c.Provider == "antigravity" && c.URL == "generateContent" {
		// stream selects the executor method; it is not a GenerateContent field.
		delete(body, "stream")
		raw, err = json.Marshal(body)
		if err != nil {
			return err
		}
	}
	a := &auth.Auth{ID: "preparation", Provider: c.Provider, Attributes: map[string]string{"api_key": "preparation-only"}, Metadata: map[string]any{"access_token": "preparation-only"}}
	opts := executor.Options{SourceFormat: translator.FormatOpenAI, OriginalRequest: raw}
	cap := &capture{}
	var e auth.ProviderExecutor
	switch c.Provider {
	case "claude":
		a = responsesAuth(c)
		cap.host = responsesHost(c)
		opts.SourceFormat = translator.FormatOpenAIResponse
		opts.Headers = header(c.Headers)
		e = responsesExecutor(c.Provider)
	case "devin":
		cap.host = "server.codeium.com"
		a.Attributes["api_key"] = text(c.Credentials["sessionToken"])
		e = upstream.NewDevinExecutor(&config.Config{})
	case "codex", "xai":
		// HTTP generation is consumed as SSE even for nonstream SDK callers.
		// Use the same preparation method as the response translation phase.
		if c.URL != "/v1/responses/compact" {
			requestedStream = true
		}
		a = responsesAuth(c)
		opts.SourceFormat = translator.FormatOpenAIResponse
		opts.Headers = header(c.Headers)
		if c.URL == "/v1/chat/completions" {
			opts.SourceFormat = translator.FormatOpenAI
		}
		if c.URL == "/v1/responses/compact" {
			opts.Alt = "responses/compact"
		}
		e = responsesExecutor(c.Provider)
		cap.host = responsesHost(c)
		if c.Provider == "xai" && hasCompactionTrigger(body) {
			hostCommand := c
			hostCommand.URL = "/v1/responses/compact"
			cap.host = responsesHost(hostCommand)
		}
	case "gemini":
		cap.host = "generativelanguage.googleapis.com"
		opts.SourceFormat = translator.FromString("gemini")
		e = upstream.NewGeminiExecutor(&config.Config{})
	case "gemini-interactions":
		cap.host = "generativelanguage.googleapis.com"
		opts.SourceFormat = translator.FormatInteractions
		e = upstream.NewGeminiInteractionsExecutor(&config.Config{})
	case "antigravity":
		cap.host = "daily-cloudcode-pa.googleapis.com"
		a.Attributes["base_url"] = "https://" + cap.host
		// Deterministic capture-only fixture for v8.1.2: the executor needs no
		// extra auth metadata beyond what the shared fixture sets. access_token
		// with a future "expired" skips token refresh (no OAuth network call),
		// project_id skips project discovery, DisableCooling skips the cooldown
		// KV lookup and the credits-hint refresh, and ID "preparation" scopes
		// the per-credential session-ID/agent-envelope cache. With no model
		// enum snapshot in the fixture, request.labels.model_enum is omitted
		// while requestId keeps the agent/{cascade}/{millis}/{trajectory}/{step}
		// shape.
		a.Metadata["project_id"] = "preparation-project"
		a.Metadata["expired"] = time.Now().Add(time.Hour).Format(time.RFC3339)
		opts.SourceFormat = translator.FormatInteractions
		if c.URL == "generateContent" {
			opts.SourceFormat = translator.FromString("gemini")
		}
		e = upstream.NewAntigravityExecutor(&config.Config{DisableCooling: true})
	case "vertex":
		if strings.HasPrefix(c.URL, "/v1/") && !strings.HasSuffix(c.URL, "/interactions") {
			a = responsesAuth(c)
			body["model"] = helps.NormalizeVertexOpenAPIModel(text(body["model"]))
			raw, _ = json.Marshal(body)
			opts.OriginalRequest = raw
			opts.SourceFormat = translator.FormatOpenAIResponse
			if c.URL == "/v1/chat/completions" {
				opts.SourceFormat = translator.FormatOpenAI
			}
			opts.Headers = header(c.Headers)
			cap.host = responsesHost(c)
			e = responsesExecutor(c.Provider)
			break
		}
		cap.host = "aiplatform.googleapis.com"
		opts.SourceFormat = translator.FromString("gemini")
		if strings.HasSuffix(c.URL, "/interactions") {
			opts.SourceFormat = translator.FormatInteractions
			a.Attributes["interactions"] = "true"
		}
		e = upstream.NewGeminiVertexExecutor(&config.Config{})
	case "meta":
		cap.host = "api.meta.ai"
		opts.SourceFormat = translator.FormatOpenAIResponse
		e = upstream.NewMetaExecutor(&config.Config{})
	case "kimi", "kimi-ai":
		cap.host = "api.kimi.com"
		if c.Provider == "kimi-ai" {
			cap.host = "api.kimi.ai"
		}
		a.Attributes["base_url"] = "https://" + cap.host + "/coding"
		if c.URL == "/v1/responses" {
			opts.SourceFormat = translator.FormatOpenAIResponse
			if hasCompactionTrigger(body) {
				a = responsesAuth(c)
				requestedStream = true
			}
		}
		if c.URL == "/v1/messages" {
			opts.SourceFormat = translator.FormatClaude
		}
		e = upstream.NewKimiExecutor(&config.Config{})
	default:
		return errors.New("unsupported preparation provider")
	}
	if c.URL == "chat" {
		opts.SourceFormat = translator.FormatOpenAI
	}
	opts.ResponseFormat = opts.SourceFormat
	if c.Session != "" {
		opts.Metadata = map[string]any{executor.ExecutionSessionMetadataKey: c.Session}
	}
	ctx := context.WithValue(workerContext, "cliproxy.roundtripper", http.RoundTripper(cap))
	req := executor.Request{Model: text(body["model"]), Payload: raw}
	var executionErr error
	if c.Count {
		_, executionErr = e.CountTokens(ctx, a, req, opts)
	} else if requestedStream {
		_, executionErr = e.ExecuteStream(ctx, a, req, opts)
	} else {
		_, executionErr = e.Execute(ctx, a, req, opts)
	}
	if cap.request == nil {
		if executionErr != nil {
			return executionErr
		}
		return errors.New("preparation produced no request")
	}
	return emit(metadata{Status: 200, URL: cap.request.URL.String(), Headers: pairs(cap.request.Header)}, bytes.NewReader(cap.payload))
}
func prepare(c command, input io.Reader) error {
	raw, err := io.ReadAll(io.LimitReader(input, 256*1024*1024+1))
	if err != nil {
		return err
	}
	if len(raw) > 256*1024*1024 {
		return errors.New("Claude request exceeds 256 MiB")
	}
	var body map[string]any
	if err = json.Unmarshal(raw, &body); err != nil {
		return err
	}
	creds := c.Credentials
	a := &auth.Auth{ID: text(creds["accountId"]), Provider: "claude", Attributes: map[string]string{}, Metadata: map[string]any{}}
	if a.ID == "" {
		a.ID = "session"
	}
	if token := text(creds["apiKey"]); token != "" {
		a.Attributes["api_key"] = token
	} else {
		a.Metadata["access_token"] = text(creds["accessToken"])
	}
	a.Metadata["account_uuid"] = text(creds["accountId"])
	if device := text(creds["clientDeviceId"]); device != "" {
		a.Metadata["claude_device_ids"] = []string{device}
	}
	for _, v := range c.Continuities {
		key, seq, _, _, _ := helps.BeginClaudeContinuity(v.Identity, v.Session, false, v.Prompt)
		helps.PinClaudeSessionDate(key, v.Session, v.Date, 0)
		helps.CommitClaudeContinuity(key, seq, v.Message, v.Request, v.Prompt)
	}
	cfg := &config.Config{}
	cap := &capture{}
	ctx := context.WithValue(workerContext, "cliproxy.roundtripper", http.RoundTripper(cap))
	opts := executor.Options{Headers: header(c.Headers), SourceFormat: translator.FormatClaude, ResponseFormat: translator.FormatClaude, OriginalRequest: raw}
	if c.URL == "chat" {
		opts.SourceFormat = translator.FormatOpenAI
	}
	if !c.Native {
		opts.ResponseFormat = translator.FormatOpenAI
	}
	e := upstream.NewClaudeExecutor(cfg)
	req := executor.Request{Model: text(body["model"]), Payload: raw}
	req, opts = session.Enrich(req, opts)
	var executionErr error
	if c.Count {
		_, executionErr = e.CountTokens(ctx, a, req, opts)
	} else if stream, _ := body["stream"].(bool); stream {
		_, executionErr = e.ExecuteStream(ctx, a, req, opts)
	} else {
		_, executionErr = e.Execute(ctx, a, req, opts)
	}
	if cap.request == nil {
		if executionErr != nil {
			return executionErr
		}
		return errors.New("Claude preparation produced no request")
	}
	var prepared map[string]any
	_ = json.Unmarshal(cap.payload, &prepared)
	aliases := map[string]string{}
	before, _ := body["tools"].([]any)
	after, _ := prepared["tools"].([]any)
	if len(before) == len(after) {
		for i, b := range before {
			old, _ := b.(map[string]any)
			if c.URL == "chat" {
				old, _ = old["function"].(map[string]any)
			}
			next, _ := after[i].(map[string]any)
			from, to := text(next["name"]), text(old["name"])
			if from != "" && to != "" && from != to {
				aliases[from] = to
			}
		}
	}
	// Tool history can contain an alias even when this request declares no tools.
	originalNames := map[string]string{}
	var collect func(any, bool)
	collect = func(v any, before bool) {
		switch node := v.(type) {
		case map[string]any:
			if before && text(node["type"]) == "function" && text(node["id"]) != "" {
				if fn, ok := node["function"].(map[string]any); ok {
					originalNames[text(node["id"])] = text(fn["name"])
				}
			}
			if text(node["type"]) == "tool_use" && text(node["id"]) != "" {
				id, name := text(node["id"]), text(node["name"])
				if before {
					originalNames[id] = name
				} else if old := originalNames[id]; old != "" && old != name {
					aliases[name] = old
				}
			}
			for _, child := range node {
				collect(child, before)
			}
		case []any:
			for _, child := range node {
				collect(child, before)
			}
		}
	}
	collect(body["messages"], true)
	collect(prepared["messages"], false)
	stream, _ := prepared["stream"].(bool)
	if cap.continuity != nil {
		cap.continuity.Identity = "id:" + a.ID
	}
	return emit(metadata{Continuity: cap.continuity, Status: 200, Headers: pairs(cap.request.Header), URL: cap.request.URL.String(), Stream: stream, Aliases: aliases}, bytes.NewReader(cap.payload))
}
func cleanAntigravity(input io.Reader) error {
	raw, err := io.ReadAll(io.LimitReader(input, 256*1024*1024+1))
	if err != nil {
		return err
	}
	if len(raw) > 256*1024*1024 {
		return errors.New("Antigravity request exceeds 256 MiB")
	}
	var body map[string]any
	if err = json.Unmarshal(raw, &body); err != nil {
		return err
	}
	request, _ := body["request"].(map[string]any)
	model := text(body["model"])
	placeholder := strings.Contains(model, "claude") || strings.Contains(model, "gemini-3-pro") || strings.Contains(model, "gemini-3.1-pro")
	clean := func(value any, tool, parameter bool) any {
		if _, ok := value.(map[string]any); !ok {
			return value
		}
		// Match upstream cleanNestedSchema, including its tool-only wrapper.
		input := value
		if tool {
			input = map[string]any{"schema": value}
		}
		encoded, _ := json.Marshal(input)
		var cleaned string
		toolCleaner := util.CleanJSONSchemaForAntigravityTool
		if parameter && strings.Contains(model, "claude") {
			toolCleaner = util.CleanJSONSchemaForAntigravityClaudeTool
		}
		if tool {
			cleaned = toolCleaner(string(encoded), placeholder)
		} else {
			cleaned = util.CleanJSONSchemaForAntigravityResponse(string(encoded))
		}
		var result any
		if json.Unmarshal([]byte(cleaned), &result) != nil {
			return value
		}
		if tool {
			if wrapped, ok := result.(map[string]any); ok {
				if schema, found := wrapped["schema"]; found {
					return schema
				}
			}
			encoded, _ = json.Marshal(value)
			if json.Unmarshal([]byte(toolCleaner(string(encoded), placeholder)), &result) == nil {
				return result
			}
			return value
		}
		return result
	}
	tools, _ := request["tools"].([]any)
	for _, t := range tools {
		tool, _ := t.(map[string]any)
		for _, declKey := range []string{"functionDeclarations", "function_declarations"} {
			declarations, _ := tool[declKey].([]any)
			for _, d := range declarations {
				declaration, _ := d.(map[string]any)
				if value, ok := declaration["parametersJsonSchema"]; ok {
					declaration["parameters"] = value
					delete(declaration, "parametersJsonSchema")
				}
				for _, key := range []string{"parameters", "parametersJsonSchema", "parameters_json_schema", "response", "responseJsonSchema", "response_json_schema"} {
					if value, ok := declaration[key]; ok {
						declaration[key] = clean(value, true, strings.HasPrefix(key, "parameters"))
					}
				}
			}
		}
	}
	for _, container := range []string{"generationConfig", "generation_config"} {
		generation, _ := request[container].(map[string]any)
		for _, key := range []string{"responseSchema", "responseJsonSchema", "response_schema", "response_json_schema"} {
			if value, ok := generation[key]; ok {
				generation[key] = clean(value, false, false)
			}
		}
	}

	raw, err = json.Marshal(request)
	if err != nil {
		return err
	}
	return emit(metadata{Status: 200}, bytes.NewReader(raw))
}
func rawRequest(c command, input io.ReadCloser) error {
	var body io.Reader
	if c.HasBody {
		body = input
	}
	req, err := http.NewRequestWithContext(workerContext, c.Method, c.URL, body)
	if err != nil {
		return err
	}
	req.Header = make(http.Header)
	for _, p := range c.Headers {
		if c.Wire {
			req.Header[p[0]] = append(req.Header[p[0]], p[1])
		} else {
			req.Header.Add(p[0], p[1])
		}
	}
	// Headers.Get canonicalises lookups; raw captured Claude casing is preserved for writing.
	for k, v := range req.Header {
		if strings.EqualFold(k, "content-length") && len(v) > 0 {
			req.ContentLength, _ = strconv.ParseInt(v[0], 10, 64)
			delete(req.Header, k)
		}
	}
	res, err := clientFor(req).Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	decoded := io.Reader(res.Body)
	var closers []io.Closer
	defer func() {
		for i := len(closers) - 1; i >= 0; i-- {
			_ = closers[i].Close()
		}
	}()
	if c.Method != "HEAD" && res.StatusCode != 204 && res.StatusCode != 304 {
		for _, encoding := range reverse(strings.Split(strings.Join(res.Header.Values("Content-Encoding"), ","), ",")) {
			switch strings.ToLower(strings.TrimSpace(encoding)) {
			case "", "identity":
				continue
			case "gzip":
				r, e := gzip.NewReader(decoded)
				if e != nil {
					return e
				}
				decoded = r
				closers = append(closers, r)
			case "deflate":
				r := bufio.NewReader(decoded)
				prefix, _ := r.Peek(2)
				var d io.ReadCloser
				var e error
				if len(prefix) == 2 && (int(prefix[0])*256+int(prefix[1]))%31 == 0 {
					d, e = zlib.NewReader(r)
				} else {
					d = flate.NewReader(r)
				}
				if e != nil {
					return e
				}
				decoded = d
				closers = append(closers, d)
			case "br":
				decoded = brotli.NewReader(decoded)
			case "compress":
				r := lzw.NewReader(decoded, lzw.MSB, 8)
				decoded = r
				closers = append(closers, r)
			case "zstd":
				r, e := zstd.NewReader(decoded)
				if e != nil {
					return e
				}
				d := r.IOReadCloser()
				decoded = d
				closers = append(closers, d)
			default:
				return errors.New("unsupported content encoding")
			}
			res.Header.Del("Content-Encoding")
			res.Header.Del("Content-Length")
		}
	}
	return emit(metadata{Status: res.StatusCode, Headers: pairs(res.Header), URL: req.URL.String()}, decoded)
}
func reverse(v []string) []string {
	for i, j := 0, len(v)-1; i < j; i, j = i+1, j-1 {
		v[i], v[j] = v[j], v[i]
	}
	return v
}

type job struct {
	command command
	input   *io.PipeReader
	drained <-chan error
}

func holdCredentialLock(c command) error {
	lock := flock.New(c.URL)
	defer lock.Close()
	poll := time.Duration(max(1, c.PollMs)) * time.Millisecond
	if _, err := lock.TryLockContext(workerContext, poll); err != nil {
		return err
	}
	if err := emit(metadata{Status: 200}, nil); err != nil {
		return err
	}
	<-workerContext.Done()
	return nil
}

func main() {
	log.SetOutput(io.Discard)
	var cancel context.CancelFunc
	workerContext, cancel = context.WithCancel(context.Background())
	defer cancel()
	jobs := make(chan job)
	// The reader watches stdin even while a GET waits for response headers. A parent
	// crash closes stdin and cancels network work instead of orphaning a worker.
	go func() {
		defer close(jobs)
		defer cancel()
		reader := bufio.NewReader(os.Stdin)
		for {
			line, err := reader.ReadBytes('\n')
			if err != nil || len(line) > 1024*1024 {
				return
			}
			var c command
			if json.Unmarshal(line, &c) != nil {
				return
			}
			body := &frames{r: reader}
			input, writer := io.Pipe()
			drained := make(chan error, 1)
			jobs <- job{c, input, drained}
			_, err = io.Copy(writer, body)
			_ = writer.CloseWithError(err)
			if err != nil {
				err = body.Close()
			}
			drained <- err
			if err != nil {
				return
			}
		}
	}()
	for job := range jobs {
		c, input := job.command, job.input
		emitted = false
		var err error
		if c.Operation == "credential-lock" {
			err = holdCredentialLock(c)
		} else if c.Operation == "codex-models" {
			err = codexModels(c)
		} else if c.Operation == "prepare-claude" {
			err = prepare(c, input)
		} else if c.Operation == "prepare-body" {
			err = prepareBody(c, input)
		} else if c.Operation == "websocket" {
			err = bridgeWebsocket(c, input)
		} else if c.Operation == "clean-antigravity" {
			err = cleanAntigravity(input)
		} else if c.Operation == "translate-antigravity-interactions" {
			err = translateAntigravityInteractions(c, input)
		} else if c.Operation == "translate-responses" {
			err = translateResponses(c, input)
		} else if c.Operation == "managed-responses" {
			err = managedResponses(c, input)
		} else {
			err = rawRequest(c, input)
		}
		_ = input.Close()
		// Never put an error metadata line inside an already-started binary frame stream.
		if err != nil {
			if !emitted {
				status := 0
				if c.Operation != "http" {
					status = 400
				}
				if typed, ok := err.(interface{ StatusCode() int }); ok {
					status = typed.StatusCode()
				}
				_ = emit(metadata{Status: status, Error: err.Error()}, nil)
			}
			return
		}
		if <-job.drained != nil {
			return
		}
	}
}
