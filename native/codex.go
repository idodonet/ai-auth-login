package main

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
)

// Match the installed desktop client's normalized model-discovery version.
// CLIProxyAPI's default is older; its supported OAuth header override applies
// equally to HTTP and managed WebSocket requests and leaves API keys alone.
// responsesAuth also selects the supported per-credential header policy so the
// final upstream policy does not reset this configured version.
func codexConfig() *config.Config {
	cfg := &config.Config{}
	cfg.CodexHeaderDefaults.UserAgent = "codex-tui/0.163.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.163.0)"
	return cfg
}

func codexModels(c command) error {
	if c.Native {
		// The original updater is nonblocking, bounded and refreshes every three
		// hours, retaining the embedded/last good catalog on failure. Its lifetime
		// belongs to this helper, which the owning SDK session closes.
		registry.StartModelsUpdater(workerContext)
	}
	var models []*registry.ModelInfo
	switch strings.ToLower(strings.TrimSpace(c.Model)) {
	case "free":
		models = registry.GetCodexFreeModels()
	case "team", "business", "go":
		models = registry.GetCodexTeamModels()
	case "plus":
		models = registry.GetCodexPlusModels()
	default:
		models = registry.GetCodexProModels()
	}
	result := make([]map[string]any, 0, len(models))
	for _, m := range models {
		result = append(result, map[string]any{"id": m.ID, "object": "model", "created": m.Created, "owned_by": m.OwnedBy})
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return emit(metadata{Status: 200}, bytes.NewReader(raw))
}
