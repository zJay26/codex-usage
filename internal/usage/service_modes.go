package usage

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

func appliedTier(p eventPayload) string {
	var tier string
	if json.Unmarshal(p.ThreadSettings.ServiceTier, &tier) != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(tier))
}

func applyThreadSettings(cursor *store.FileCursor, p eventPayload) {
	// 设置没有 turn_id，只能沿同一物理日志向后生效，不能传播到父子或其他线程。
	if cursor.SessionID != "" && p.ThreadID == cursor.SessionID {
		cursor.Accounting.AppliedTier = appliedTier(p)
	}
}

func appliedMode(cursor *store.FileCursor) model.ServiceMode {
	if tier := cursor.Accounting.AppliedTier; tier != "" {
		return model.ModeFromTier(tier, "jsonl_thread_settings")
	}
	return model.ServiceMode{}
}

func (s *Scanner) applyTurnContext(ctx context.Context, home, session string, p turnContextPayload) error {
	if p.TurnID == "" || session == "" {
		return nil
	}
	if err := s.Store.FillTurnModel(ctx, home, session, p.TurnID, p.Model); err != nil {
		return err
	}
	var tier string
	if json.Unmarshal(p.ServiceTier, &tier) != nil || tier == "" {
		return nil
	}
	return s.Store.PutTurnModes(ctx, []store.TurnMode{{Home: home, SessionID: session, TurnID: p.TurnID, Mode: model.ModeFromTier(tier, "jsonl_turn_context")}})
}

// 仅更新历史事件的模型和速度。按原文件顺序重放设置，跳过 fork 的父线程历史。
func (s *Scanner) backfillJSONLModes(ctx context.Context, home, path string, cursor *store.FileCursor) error {
	if cursor.Offset <= 0 || s.Store.ModeFileChecked(ctx, path) {
		return nil
	}
	start := int64(0)
	cursor.Accounting.AppliedTier = ""
	if cursor.ForkedFromID != "" {
		inspection, err := s.inspectRollout(ctx, path, cursor.Size)
		if err != nil {
			return err
		}
		if inspection.ReplayOffset <= 0 {
			return nil
		}
		start = inspection.ReplayOffset
		cursor.Accounting.AppliedTier = inspection.AppliedTier
	}
	f, err := openRollout(ctx, path, cursor.Size, start)
	if err != nil {
		return err
	}
	defer f.Close()
	reader := bufio.NewReaderSize(io.LimitReader(f, cursor.Offset-start), 64<<10)
	var turn, detailedTurn string
	// 老版可能在新轮次的上下文到达前沿用了上一轮模型。只修正自己未声明模型的请求。
	pendingModels := make(map[string][]string)
	// Only the first occurrence in the original physical file can establish
	// the speed at the request's actual position.
	seen := make(map[string]bool)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		record, n, complete, large, err := readSelectiveRecord(reader, s.MaxRelevantRecord)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if n == 0 {
			break
		}
		if !complete || large || len(record) == 0 {
			continue
		}
		var env envelope
		if json.Unmarshal(record, &env) != nil {
			continue
		}
		switch env.Type {
		case "turn_context":
			var p turnContextPayload
			if json.Unmarshal(env.Payload, &p) == nil {
				turn = firstNonEmpty(p.TurnID, turn)
				if err := s.applyTurnContext(ctx, home, cursor.SessionID, p); err != nil {
					return err
				}
				if p.Model != "" {
					for _, id := range pendingModels[p.TurnID] {
						if err := s.Store.BackfillEvent(ctx, id, path, home, cursor.SessionID, p.TurnID, p.Model, model.ServiceMode{}); err != nil {
							return err
						}
					}
					delete(pendingModels, p.TurnID)
				}
			}
		case "event_msg":
			var p eventPayload
			if json.Unmarshal(env.Payload, &p) != nil {
				continue
			}
			if p.Type == "thread_settings_applied" {
				applyThreadSettings(cursor, p)
			} else if p.Type == "token_count" {
				turn = firstNonEmpty(p.TurnID, turn)
				if turn == "" || turn == detailedTurn {
					continue
				}
				var info tokenInfo
				if json.Unmarshal(p.Info, &info) != nil || info.Total.usage().IsZero() {
					continue
				}
				if inherited, err := s.checkForkSnapshot(ctx, path, cursor, turn, info); err != nil {
					return err
				} else if inherited {
					continue
				}
				id := scopedEventID(cursor.SessionID, &store.FileCursor{TurnID: turn}, info.Total.usage())
				if seen[id] {
					continue
				}
				seen[id] = true
				if err := s.Store.BackfillEvent(ctx, id, path, home, cursor.SessionID, turn, "", appliedMode(cursor)); err != nil {
					return err
				}
			}
		case "token_usage_record":
			var p responseUsageRecord
			if json.Unmarshal(env.Payload, &p) != nil || p.ThreadID != cursor.SessionID || p.TurnID == "" || p.ResponseID == "" {
				continue
			}
			if cursor.ForkedFromID != "" {
				cursor.Accounting.ForkBaseChecked = true
			}
			detailedTurn = p.TurnID
			id := responseEventID(p.ThreadID, p.ResponseID)
			if seen[id] {
				continue
			}
			seen[id] = true
			if p.Model == "" && p.TurnID != turn {
				pendingModels[p.TurnID] = append(pendingModels[p.TurnID], id)
			}
			if err := s.Store.BackfillEvent(ctx, id, path, home, p.ThreadID, p.TurnID, p.Model, appliedMode(cursor)); err != nil {
				return err
			}
		}
	}
	if err := s.Store.PutCursor(ctx, *cursor); err != nil {
		return err
	}
	return s.Store.MarkModeFileChecked(ctx, path)
}

type debugToken struct {
	text   string
	quoted bool
}

// Lex Debug output before looking up fields: user text may contain entire fake submissions.
func debugTokens(body string) ([]debugToken, bool) {
	var out []debugToken
	for i := 0; i < len(body); {
		c := body[i]
		if c == ' ' || c == '\n' || c == '\r' || c == '\t' {
			i++
			continue
		}
		if c == '"' {
			start := i
			i++
			closed := false
			for i < len(body) {
				if body[i] == '\\' {
					i += 2
					continue
				}
				if body[i] == '"' {
					i++
					closed = true
					break
				}
				i++
			}
			if !closed || i > len(body) {
				return nil, false
			}
			// Long prompt strings need only a boundary, never their contents.
			value := ""
			if i-start <= 256 {
				value, _ = strconv.Unquote(body[start:i])
			}
			out = append(out, debugToken{value, true})
			continue
		}
		if strings.ContainsRune("{}[]():,=", rune(c)) {
			out = append(out, debugToken{string(c), false})
			i++
			continue
		}
		start := i
		for i < len(body) && !strings.ContainsRune(" \n\r\t{}[]():,=\"", rune(body[i])) {
			i++
		}
		out = append(out, debugToken{body[start:i], false})
	}
	return out, true
}

func debugField(tokens []debugToken, name string) []debugToken {
	// Value is either { ... } or Type { ... }; fields must be direct members.
	start := 0
	for start < len(tokens) && tokens[start].text != "{" {
		start++
	}
	start++
	depth := 0
	for i := start; i+1 < len(tokens); i++ {
		t := tokens[i]
		if t.quoted {
			continue
		}
		if depth == 0 && t.text == "}" {
			break
		}
		if depth == 0 && t.text == name && tokens[i+1].text == ":" {
			j := i + 2
			d := 0
			for ; j < len(tokens); j++ {
				v := tokens[j]
				if v.quoted {
					continue
				}
				if d == 0 && (v.text == "," || v.text == "}") {
					break
				}
				if strings.Contains("{[(", v.text) {
					d++
				}
				if strings.Contains("}])", v.text) {
					d--
				}
			}
			return tokens[i+2 : j]
		}
		if strings.Contains("{[(", t.text) {
			depth++
		}
		if strings.Contains("}])", t.text) {
			depth--
		}
	}
	return nil
}

func debugTier(v []debugToken) (model.ServiceMode, bool) {
	parts := []string{}
	for _, t := range v {
		if t.quoted {
			parts = append(parts, strconv.Quote(t.text))
		} else {
			parts = append(parts, t.text)
		}
	}
	s := strings.Join(parts, "")
	if s == "None" || s == "" {
		return model.ServiceMode{}, false
	}
	if s == "Some(None)" {
		return model.ModeFromTier("default", "diagnostic_turn_input"), true
	}
	for _, prefix := range []string{"Some(Some(", "Some("} {
		suffix := ")"
		if prefix == "Some(Some(" {
			suffix = "))"
		}
		if strings.HasPrefix(s, prefix) && strings.HasSuffix(s, suffix) {
			tier, err := strconv.Unquote(strings.TrimSuffix(strings.TrimPrefix(s, prefix), suffix))
			if err == nil {
				return model.ModeFromTier(tier, "diagnostic_turn_input"), true
			}
		}
	}
	return model.ServiceMode{}, false
}

func parseDiagnosticMode(body string) (string, model.ServiceMode, bool) {
	tokens, ok := debugTokens(body)
	if !ok {
		return "", model.ServiceMode{}, false
	}
	return legacySubmissionMode(tokens)
}

func legacySubmissionMode(tokens []debugToken) (string, model.ServiceMode, bool) {
	for i := 0; i+4 < len(tokens); i++ {
		if tokens[i].quoted || tokens[i].text != "Submission" || tokens[i+1].text != "sub" || tokens[i+2].text != "=" || tokens[i+3].text != "Submission" || tokens[i+4].text != "{" {
			continue
		}
		sub := tokens[i+3:]
		id := debugField(sub, "id")
		op := debugField(sub, "op")
		if len(id) != 1 || !id[0].quoted || id[0].text == "" || len(op) == 0 || op[0].text != "TurnInput" {
			return "", model.ServiceMode{}, false
		}
		request := debugField(op, "request")
		if len(request) == 0 || request[0].text != "TurnInputRequest" {
			return "", model.ServiceMode{}, false
		}
		settings := debugField(request, "thread_settings")
		mode, found := debugTier(debugField(settings, "service_tier"))
		// Accept a direct start setting, but do not guess precedence if two
		// explicit fields in this request disagree about the mode.
		if startMode, startFound := debugTier(debugField(debugField(request, "start"), "service_tier")); startFound {
			if found && mode.ServiceMode != startMode.ServiceMode {
				return id[0].text, model.ServiceMode{ServiceMode: model.ModeUnknown, ModeSource: "diagnostic_turn_input_conflict", ModeAssumed: true}, true
			}
			mode, found = startMode, true
		}
		return id[0].text, mode, found
	}
	return "", model.ServiceMode{}, false
}

// 新版诊断不再打印完整 Submission。只接受当前线程的结构化字段，
// 避免从用户输入、功能开关或嵌套日志中猜测速度。
func diagnosticMode(thread, target, body string) (string, model.ServiceMode, bool) {
	prefix := "session_loop{thread_id=" + thread + "}:"
	trimmed, matching := strings.CutPrefix(body, prefix)
	body = strings.TrimSpace(trimmed)
	var tokens []debugToken
	if target == "codex_core::session::handlers" && strings.Contains(body, "Submission") {
		var ok bool
		tokens, ok = debugTokens(body)
		if !ok {
			return "", model.ServiceMode{}, false
		}
		// Decide from tokens, not substrings. Old writers vary whitespace
		// around '=', and quoted input can contain a literal sub=Submission.
		if id, mode, found := legacySubmissionMode(tokens); found {
			return id, mode, true
		}
	}
	if thread == "" || !matching {
		return "", model.ServiceMode{}, false
	}
	if target == "feedback_tags" {
		const field = " tags_json="
		at := strings.LastIndex(body, field)
		if at < 0 {
			return "", model.ServiceMode{}, false
		}
		var tags struct {
			Tier string `json:"service_tier"`
		}
		if json.Unmarshal([]byte(body[at+len(field):]), &tags) != nil || tags.Tier == "" {
			return "", model.ServiceMode{}, false
		}
		tokens, ok := debugTokens(body[:at])
		if !ok {
			return "", model.ServiceMode{}, false
		}
		var turn string
		for i := 0; i+4 < len(tokens); i++ {
			if tokens[i].quoted || (tokens[i].text != "run_sampling_request" && tokens[i].text != "try_run_sampling_request") ||
				tokens[i+1].text != "{" || tokens[i+2].text != "turn_id" || tokens[i+3].text != "=" {
				continue
			}
			id := tokens[i+4].text
			if id == "" || turn != "" && turn != id {
				return "", model.ServiceMode{}, false
			}
			turn = id
		}
		return turn, model.ModeFromTier(tags.Tier, "diagnostic_feedback_tags"), turn != ""
	}
	if target != "codex_core::session::handlers" || len(tokens) == 0 || tokens[0].quoted || tokens[0].text != "Submission" {
		return "", model.ServiceMode{}, false
	}
	var id, owner, operation string
	for i := 1; i+2 < len(tokens); i++ {
		if tokens[i].quoted || tokens[i+1].text != "=" {
			continue
		}
		v := tokens[i+2].text
		switch tokens[i].text {
		case "submission_id":
			id = v
		case "thread_id":
			owner = v
		case "operation":
			operation = v
		case "op":
			if owner != thread || id == "" || operation != "turn_input" || v != "TurnInput" || tokens[i+2].quoted {
				return "", model.ServiceMode{}, false
			}
			settings := debugField(tokens[i+2:], "requested_settings")
			mode, found := debugTier(debugField(settings, "service_tier"))
			return id, mode, found
		}
	}
	return "", model.ServiceMode{}, false
}

// Run after JSONL ingestion, in the existing background scan. Each bounded batch
// commits only mode metadata; SQLite readers continue serving the dashboard.
func (s *Scanner) scanDiagnosticModes(ctx context.Context, home string) {
	entries, _ := os.ReadDir(home)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasPrefix(entry.Name(), "logs_") || !strings.HasSuffix(entry.Name(), ".sqlite") {
			continue
		}
		path := filepath.Join(home, entry.Name())
		progress, err := s.Store.DiagnosticCursor(ctx, path)
		if err != nil {
			continue
		}
		if err = s.scanDiagnosticFile(ctx, home, path, &progress); err != nil {
			progress.State = "unavailable"
		}
		_ = s.Store.PutDiagnosticCursor(ctx, progress)
	}
}

func (s *Scanner) scanDiagnosticFile(ctx context.Context, home, path string, p *store.DiagnosticProgress) error {
	db, err := store.OpenDiagnostics(path)
	if err != nil {
		return err
	}
	defer db.Close()
	var first, last int64
	if err := db.QueryRowContext(ctx, `SELECT COALESCE(MIN(id),0),COALESCE(MAX(id),0) FROM logs`).Scan(&first, &last); err != nil {
		return err
	}
	if last < p.LastID {
		p.LastID, p.LastTS = 0, 0
	}
	if p.LastID > 0 && p.LastTS > 0 {
		var stamp int64
		err := db.QueryRowContext(ctx, `SELECT ts FROM logs WHERE id=?`, p.LastID).Scan(&stamp)
		if err == nil && stamp != p.LastTS {
			p.LastID, p.LastTS = 0, 0
		} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	if p.LastID < first-1 {
		p.LastID = first - 1
	}
	p.TargetID = last
	p.State = "pending"
	if err := s.Store.PutDiagnosticCursor(ctx, *p); err != nil {
		return err
	}
	for p.LastID < last {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(p.LastID+20000, last)
		rows, err := db.QueryContext(ctx, `SELECT thread_id,target,feedback_log_body FROM logs WHERE id>? AND id<=?
			AND target IN ('codex_core::session::handlers','feedback_tags') AND thread_id IS NOT NULL
			AND length(feedback_log_body)<=8388608`, p.LastID, end)
		if err != nil {
			return err
		}
		items := []store.TurnMode{}
		for rows.Next() {
			var thread, target, body string
			if err := rows.Scan(&thread, &target, &body); err != nil {
				rows.Close()
				return err
			}
			if turn, mode, ok := diagnosticMode(thread, target, body); ok {
				items = append(items, store.TurnMode{Home: home, SessionID: thread, TurnID: turn, Mode: mode})
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		if err := s.Store.PutTurnModes(ctx, items); err != nil {
			return err
		}
		p.LastID = end
		p.LastTS = 0
		err = db.QueryRowContext(ctx, `SELECT ts FROM logs WHERE id=?`, end).Scan(&p.LastTS)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := s.Store.PutDiagnosticCursor(ctx, *p); err != nil {
			return err
		}
	}
	p.State = "complete"
	return nil
}
