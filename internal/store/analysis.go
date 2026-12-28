package store

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/zJay26/codex-usage/internal/model"
)

// Keep anonymous rows distinct even if a literal ID uses the historical
// missing-value label. Escape just the reserved prefix, reversibly.
func SessionKey(id string) string {
	if id == "" {
		return "jsonl-unknown"
	}
	if strings.HasPrefix(id, "jsonl-unknown") {
		return "jsonl-unknown:" + id
	}
	return id
}
func rawSessionID(key string) string {
	if key == "jsonl-unknown" {
		return ""
	}
	return strings.TrimPrefix(key, "jsonl-unknown:")
}

// SessionScope is internal only: HTTP clients cannot supply SQL, IDs are bound
// as one JSON array so arbitrarily large subtrees need no variable-limit hacks.
func SessionScope(f model.Filter, ids []string) model.Filter {
	values := append([]string{}, ids...)
	for i, id := range values {
		values[i] = rawSessionID(id)
	}
	encoded, _ := json.Marshal(values)
	f.SessionScope = string(encoded)
	return f
}

// SessionRanks reads just the index keys needed for tree pagination.
func (s *Store) SessionRanks(ctx context.Context, f model.Filter) (map[string]int64, error) {
	where, args := canonicalWhere(f, "e")
	rows, err := s.reader().QueryContext(ctx, `SELECT e.session_id,MAX(e.usage_at) FROM usage_events e WHERE `+where+` GROUP BY e.session_id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ranks := map[string]int64{}
	for rows.Next() {
		var id string
		var at int64
		if err := rows.Scan(&id, &at); err != nil {
			return nil, err
		}
		id = SessionKey(id)
		ranks[id] = at
	}
	return ranks, rows.Err()
}

// AnalysisRows keeps request boundaries for weighted pricing. Only the fields
// needed for local attribution are read, never prompts, output or source paths.
func (s *Store) AnalysisRows(ctx context.Context, f model.Filter, visit func(model.UsageEvent) error) error {
	where, args := canonicalWhere(f, "e")
	rows, err := s.reader().QueryContext(ctx, `SELECT session_id,turn_id,model,service_mode,local_date,usage_at,agent_type,project_path,thread_title,confidence,
 input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens,total_tokens FROM usage_events e WHERE `+where, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var e model.UsageEvent
		var at int64
		if err := rows.Scan(&e.SessionID, &e.TurnID, &e.Model, &e.ServiceMode.ServiceMode, &e.LocalDate, &at, &e.AgentType, &e.ProjectPath, &e.ThreadTitle, &e.Confidence,
			&e.Usage.Input, &e.Usage.CachedInput, &e.Usage.CacheWriteInput, &e.Usage.Output, &e.Usage.ReasoningOutput, &e.Usage.Total); err != nil {
			return err
		}
		e.Timestamp = timeFromUnix(at)
		e.SessionID = SessionKey(e.SessionID)
		if err := visit(e); err != nil {
			return err
		}
	}
	return rows.Err()
}
