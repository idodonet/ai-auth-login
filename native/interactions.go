package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/runtime/executor/helps"
	translator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
)

type interactionTranslation struct {
	Original json.RawMessage `json:"original"`
	Prepared json.RawMessage `json:"prepared"`
}

type translationError struct{ error }

func (translationError) StatusCode() int { return 502 }

func interactionResponse(raw []byte) (gjson.Result, []byte) {
	root := gjson.ParseBytes(raw)
	if failure := root.Get("error"); failure.Exists() && failure.Type != gjson.Null {
		return root, []byte(failure.Raw)
	}
	if nested := root.Get("response"); nested.Exists() {
		if nested.Type != gjson.Null {
			root = nested
		} else {
			normalized, _ := sjson.DeleteBytes(raw, "response")
			root = gjson.ParseBytes(normalized)
		}
	}
	if failure := root.Get("error"); failure.Exists() && failure.Type != gjson.Null {
		return root, []byte(failure.Raw)
	}
	return root, nil
}

func interactionErrorStatus(payload []byte) int {
	status := gjson.GetBytes(payload, "code").Int()
	if status >= 400 && status <= 599 {
		return int(status)
	}
	return 502
}

func interactionBlockError(root gjson.Result) []byte {
	reason := root.Get("promptFeedback.blockReason").String()
	if strings.TrimSpace(reason) == "" {
		return nil
	}
	out, _ := json.Marshal(map[string]string{
		"message": "Antigravity blocked prompt: " + reason,
		"type":    "invalid_request_error", "code": "content_filter",
	})
	return out
}

func invalidInteractionCandidates(root gjson.Result, complete bool) bool {
	candidates := root.Get("candidates")
	if !candidates.Exists() {
		return complete
	}
	if !candidates.IsArray() {
		return true
	}
	items := candidates.Array()
	if complete && len(items) == 0 {
		return true
	}
	for _, candidate := range items {
		if !candidate.IsObject() {
			return true
		}
		content := candidate.Get("content")
		if content.Exists() && !content.IsObject() {
			return true
		}
		parts := content.Get("parts")
		if parts.Exists() && !parts.IsArray() {
			return true
		}
		for _, part := range parts.Array() {
			if !part.IsObject() {
				return true
			}
		}
		if complete && len(parts.Array()) == 0 && strings.TrimSpace(candidate.Get("finishReason").String()) == "" {
			return true
		}
	}
	return false
}

func interactionReason(payload []byte, reason string) []byte {
	path := ""
	if gjson.GetBytes(payload, "interaction").Exists() {
		path = "interaction."
	}
	finish := ""
	if reason == "MAX_TOKENS" {
		finish = "length"
		payload, _ = sjson.SetBytes(payload, path+"status", "incomplete")
	} else if reason == "SAFETY" || reason == "RECITATION" || reason == "PROHIBITED_CONTENT" || reason == "BLOCKLIST" {
		finish = "content_filter"
	}
	if finish != "" {
		payload, _ = sjson.SetBytes(payload, path+"finish_reason", finish)
	}
	return payload
}

// The input prefix carries original/prepared requests outside the 1 MiB command
// header. Remaining input is the bounded, streaming upstream response body.
func translateAntigravityInteractions(c command, input io.Reader) error {
	var size uint32
	if err := binary.Read(input, binary.BigEndian, &size); err != nil {
		return err
	}
	if size > 256*1024*1024 {
		return errors.New("translation context exceeds 256 MiB")
	}
	prefix := make([]byte, size)
	if _, err := io.ReadFull(input, prefix); err != nil {
		return err
	}
	var context interactionTranslation
	if err := json.Unmarshal(prefix, &context); err != nil {
		return err
	}
	from, to := translator.FromString("antigravity"), translator.FormatInteractions
	var param any
	if !c.Stream {
		raw, err := io.ReadAll(io.LimitReader(input, 256*1024*1024+1))
		if err != nil {
			return translationError{err}
		}
		if len(raw) > 256*1024*1024 || !gjson.ValidBytes(raw) {
			return translationError{errors.New("invalid Antigravity response")}
		}
		root, upstreamError := interactionResponse(raw)
		if upstreamError != nil {
			return emit(metadata{Status: interactionErrorStatus(upstreamError)}, strings.NewReader(`{"error":`+string(upstreamError)+`}`))
		}
		if blocked := interactionBlockError(root); blocked != nil {
			return emit(metadata{Status: 400}, strings.NewReader(`{"error":`+string(blocked)+`}`))
		}
		if invalidInteractionCandidates(root, true) {
			return translationError{errors.New("invalid Antigravity candidates")}
		}
		out := translator.TranslateNonStream(workerContext, from, to, c.Model, context.Original, context.Prepared, []byte(root.Raw), &param)
		out = interactionReason(out, root.Get("candidates.0.finishReason").String())
		if len(out) == 0 || !gjson.ValidBytes(out) {
			return translationError{errors.New("invalid Interactions translation")}
		}
		return emit(metadata{Status: 200}, bytes.NewReader(out))
	}
	reader, writer := io.Pipe()
	defer reader.Close()
	go func() {
		var err error
		finishReason := ""
		defer func() { _ = writer.CloseWithError(err) }()
		write := func(payload []byte) bool {
			for _, chunk := range translator.TranslateStream(workerContext, from, to, c.Model, context.Original, context.Prepared, payload, &param) {
				if index := bytes.Index(chunk, []byte("data: ")); index >= 0 {
					data := bytes.TrimSpace(chunk[index+6:])
					if gjson.GetBytes(data, "event_type").String() == "interaction.completed" {
						patched := interactionReason(data, finishReason)
						chunk = append(append(bytes.Clone(chunk[:index+6]), patched...), '\n', '\n')
					}
				}
				if _, err = writer.Write(chunk); err != nil {
					return false
				}
			}
			return true
		}
		scanner := bufio.NewScanner(input)
		scanner.Buffer(nil, helps.StreamScannerBuffer)
		var data []string
		frameBytes := 0
		terminal := false
		fail := func(payload []byte) bool {
			_, err = io.WriteString(writer, "event: interaction.failed\ndata: {\"event_type\":\"interaction.failed\",\"error\":"+string(payload)+"}\n\n")
			terminal = true
			return false
		}
		frame := func() bool {
			if len(data) == 0 {
				return true
			}
			payload := []byte(strings.Join(data, "\n"))
			data = nil
			frameBytes = 0
			if bytes.Equal(bytes.TrimSpace(payload), []byte("[DONE]")) {
				return true
			}
			if !gjson.ValidBytes(payload) {
				err = errors.New("invalid Antigravity stream JSON")
				return false
			}
			values := []gjson.Result{gjson.ParseBytes(payload)}
			if values[0].IsArray() {
				values = values[0].Array()
			}
			for _, value := range values {
				root, upstreamError := interactionResponse([]byte(value.Raw))
				if upstreamError != nil {
					return fail(upstreamError)
				}
				if blocked := interactionBlockError(root); blocked != nil {
					return fail(blocked)
				}
				if !root.IsObject() || invalidInteractionCandidates(root, false) {
					return fail([]byte(`{"message":"Invalid Antigravity stream candidates","type":"server_error","code":"invalid_upstream_response"}`))
				}
				if reason := strings.TrimSpace(root.Get("candidates.0.finishReason").String()); reason != "" {
					finishReason = reason
					terminal = true
				}
				if !write([]byte(root.Raw)) {
					return false
				}
			}
			if terminal {
				write([]byte("[DONE]"))
				return false
			}
			return true
		}
		for scanner.Scan() {
			line := strings.TrimSuffix(scanner.Text(), "\r")
			if line == "" {
				if !frame() {
					return
				}
				continue
			}
			if strings.HasPrefix(line, "data:") {
				frameBytes += len(line)
				if frameBytes > helps.StreamScannerBuffer {
					err = errors.New("Antigravity SSE frame exceeds limit")
					return
				}
				data = append(data, strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " "))
			}
		}
		if scanner.Err() != nil {
			err = scanner.Err()
			return
		}
		if !frame() {
			return
		}
		if !terminal {
			err = errors.New("Antigravity stream ended before completion")
		}
	}()
	return emit(metadata{Status: 200}, reader)
}
