package usage

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zJay26/codex-usage/internal/model"
	"github.com/zJay26/codex-usage/internal/store"
)

const (
	defaultMaxRelevantRecord = 8 << 20
	recordProbeLimit         = 16 << 10
	// Explicit fork replay boundaries persist their positive byte offset.
	// A negative value marks the alternate single-metadata format whose first
	// token snapshot supplied an implicit inherited baseline.
	implicitForkReplayOffset = -1
)

type Scanner struct {
	Store             *store.Store
	MaxRelevantRecord int
	Now               func() time.Time
	mu                sync.Mutex
	busy              atomic.Bool
	lastAttempt       atomic.Pointer[ScanAttempt]
	progress          atomic.Pointer[ScanProgress]
	archiveOwners     map[string]archiveOwner
	rollouts          []string        // 当前 Home 的发现结果，供分叉边界核对使用
	turnBaselines     map[string]bool // private to one file transaction
}

type ScanResult struct {
	Homes          int      `json:"homes"`
	Files          int64    `json:"files"`
	Records        int64    `json:"records"`
	EventsInserted int64    `json:"events_inserted"`
	Corrections    int64    `json:"classification_corrections"`
	Duplicates     int64    `json:"duplicates"`
	Warnings       int64    `json:"warnings"`
	BlockedFiles   int64    `json:"blocked_files"`
	Unattributed   int64    `json:"unattributed_sessions"`
	StateDatabases []string `json:"state_databases,omitempty"`
	ElapsedMillis  int64    `json:"elapsed_ms"`
	blockedPaths   map[string]bool
}

type ScanAttempt struct {
	blockedPaths map[string]bool
	FinishedAt   time.Time `json:"finished_at"`
	Files        int64     `json:"files"`
	BlockedFiles int64     `json:"blocked_files"`
	Failed       bool      `json:"failed"`
}

type ScanProgress struct {
	Home    int `json:"home"`
	Homes   int `json:"homes"`
	Checked int `json:"checked"`
	Total   int `json:"total"`
}

func (s *Scanner) LastAttempt() *ScanAttempt {
	if s == nil {
		return nil
	}
	return s.lastAttempt.Load()
}

func (s *Scanner) Progress() *ScanProgress { return s.progress.Load() }

func (a *ScanAttempt) Blocked(path string) bool { return a != nil && a.blockedPaths[path] }

func (r *ScanResult) blockFile(path string) {
	if r.blockedPaths == nil {
		r.blockedPaths = make(map[string]bool)
	}
	r.blockedPaths[path] = true
	r.BlockedFiles = int64(len(r.blockedPaths))
}

type HomeDiscovery struct {
	Home        string
	StateDB     string
	Sessions    []model.SessionInfo
	Paths       []string
	Fallback    bool
	WarningKind string
	Warning     string
	walkErr     error
}

func (s *Scanner) Scan(ctx context.Context, homes []string, rebuild bool) (result ScanResult, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.busy.Store(true)
	defer s.busy.Store(false)
	started := time.Now()
	defer func() {
		s.progress.Store(nil)
		s.rollouts = nil
		result.ElapsedMillis = time.Since(started).Milliseconds()
		s.lastAttempt.Store(&ScanAttempt{FinishedAt: time.Now(), Files: result.Files, BlockedFiles: result.BlockedFiles, Failed: err != nil, blockedPaths: result.blockedPaths})
	}()
	if s.Store == nil {
		return ScanResult{}, errors.New("scanner store is nil")
	}
	if s.MaxRelevantRecord <= 0 {
		s.MaxRelevantRecord = defaultMaxRelevantRecord
	}
	if s.Now == nil {
		s.Now = time.Now
	}
	if rebuild {
		// 旧账本在整个重建期间仍可读。新账本仅在全部文件成功后提交。
		err = s.Store.RebuildHistorical(ctx, func(tx *store.Store) error {
			worker := Scanner{Store: tx, MaxRelevantRecord: s.MaxRelevantRecord, Now: s.Now}
			var scanErr error
			result, scanErr = worker.scanPass(ctx, homes, true, s.progress.Store)
			return scanErr
		})
		if err != nil {
			result.EventsInserted, result.Corrections = 0, 0
			return result, err
		}
		s.archiveOwners = nil
	} else if reason, required, checkErr := s.Store.HistoricalRebuildReason(ctx); checkErr != nil {
		return ScanResult{}, checkErr
	} else if required {
		rebuildErr := &RebuildRequiredError{Kind: "schema_upgrade_rebuild", Detail: reason}
		_ = s.Store.AddWarning(ctx, rebuildErr.Kind, rebuildErr.Path, rebuildErr.Error())
		return ScanResult{Homes: len(homes), Warnings: 1}, rebuildErr
	} else {
		result, err = s.scanPass(ctx, homes, false, s.progress.Store)
	}
	// 单个日志失败不应阻断已入账请求的诊断回填。
	for _, rawHome := range homes {
		if home, e := canonicalPath(rawHome); e == nil && ctx.Err() == nil {
			s.scanDiagnosticModes(ctx, home)
		}
	}
	return result, err
}

func (s *Scanner) scanPass(ctx context.Context, homes []string, rebuilding bool, report func(*ScanProgress)) (ScanResult, error) {
	result := ScanResult{Homes: len(homes)}
	var firstFailure error
	seenSessionHome := map[string]string{}
	owners := make(map[string]archiveOwner)
	owner := archiveOwnerLookup(ctx, s.archiveOwners, owners)
	for homeIndex, rawHome := range homes {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		home, err := canonicalPath(rawHome)
		if err != nil {
			if rebuilding {
				return result, err
			}
			result.Warnings++
			if firstFailure == nil {
				firstFailure = err
			}
			_ = s.Store.AddWarning(ctx, "home_path", rawHome, err.Error())
			continue
		}
		discovery := discoverHome(ctx, home, owner)
		if !rebuilding && discovery.walkErr == nil && len(discovery.Paths) == 0 {
			if known, err := s.Store.HasRolloutHistory(ctx, home); err != nil {
				return result, err
			} else if known {
				discovery.walkErr = fmt.Errorf("原有日志目录现在为空，请核对 Codex Home 或挂载路径：%s", home)
			}
		}
		if discovery.walkErr != nil {
			if rebuilding {
				return result, discovery.walkErr
			}
			if firstFailure == nil {
				firstFailure = discovery.walkErr
			}
			result.Warnings++
			if err := s.Store.AddWarning(ctx, "home_path", home, discovery.walkErr.Error()); err != nil {
				return result, err
			}
		}
		s.rollouts = discovery.Paths
		if discovery.StateDB != "" {
			result.StateDatabases = append(result.StateDatabases, discovery.StateDB)
		}
		if discovery.Warning != "" {
			result.Warnings++
		}

		metadata := make(map[string]model.SessionInfo, len(discovery.Sessions))
		for _, session := range discovery.Sessions {
			if previous, ok := seenSessionHome[session.SessionID]; ok && !samePath(previous, home) {
				result.Warnings++
				_ = s.Store.AddWarning(ctx, "shared_codex_home_history", session.SessionID,
					fmt.Sprintf("同一 session 同时出现在 %s 和 %s；安装前历史无法可靠按电脑拆分，已按 session 去重", previous, home))
			} else if session.SessionID != "" {
				seenSessionHome[session.SessionID] = home
			}
			if session.RolloutPath != "" {
				abs, pathErr := canonicalPath(session.RolloutPath)
				if pathErr == nil {
					session.RolloutPath = abs
					metadata[pathKey(abs)] = session
				}
			}
			if err := s.Store.UpsertSession(ctx, session); err != nil {
				return result, err
			}
		}

		var files int64
		blockedBefore := result.BlockedFiles
		moved, err := s.movedWarnings(ctx, home, discovery.Paths)
		if err != nil {
			return result, err
		}
		var unchanged []bool
		if !rebuilding && len(discovery.Paths) >= 16 {
			report(&ScanProgress{Home: homeIndex + 1, Homes: len(homes), Total: len(discovery.Paths)})
			unchanged, err = s.unchangedFiles(ctx, home, discovery.Paths, moved)
			if err != nil {
				return result, err
			}
		}
		for i, path := range discovery.Paths {
			if err := ctx.Err(); err != nil {
				return result, err
			}
			report(&ScanProgress{Home: homeIndex + 1, Homes: len(homes), Checked: i, Total: len(discovery.Paths)})
			if unchanged != nil && unchanged[i] {
				files++
				result.Files++
				continue
			}
			info, statErr := os.Stat(path)
			if statErr != nil || !info.Mode().IsRegular() {
				if statErr == nil {
					statErr = fmt.Errorf("不是常规日志文件：%s", path)
				}
				if rebuilding {
					return result, statErr
				}
				result.Warnings++
				result.blockFile(path)
				// An archive move may race discovery. Retry it next pass
				// without permanently warning for a transient missing path.
				if !errors.Is(statErr, os.ErrNotExist) {
					if err := s.Store.AddWarning(ctx, "rollout_stat", path, statErr.Error()); err != nil {
						return result, err
					}
				}
				continue
			}
			if !isRollout(path) {
				continue
			}
			files++
			result.Files++
			fileResult, err := s.scanFile(ctx, home, path, metadata[pathKey(path)], moved[path])
			result.Records += fileResult.Records
			result.EventsInserted += fileResult.EventsInserted
			result.Corrections += fileResult.Corrections
			result.Duplicates += fileResult.Duplicates
			result.Warnings += fileResult.Warnings
			if err != nil {
				if rebuilding || ctx.Err() != nil {
					return result, err
				}
				var changed *RebuildRequiredError
				var pathErr *os.PathError
				kind := "rollout_scan"
				switch {
				case errors.As(err, &changed):
					kind = changed.Kind
				case errors.Is(err, errRolloutZstd):
					kind = "rollout_zstd"
				case errors.Is(err, store.ErrResponseConflict), errors.As(err, &pathErr):
				default:
					return result, err
				}
				result.Warnings++
				result.blockFile(path)
				if warnErr := s.Store.AddWarning(ctx, kind, path, err.Error()); warnErr != nil {
					return result, warnErr
				}
				if firstFailure == nil && kind != "rollout_zstd" {
					firstFailure = err
				}
			}
		}

		report(nil)
		if result.BlockedFiles != blockedBefore || discovery.walkErr != nil {
			continue
		}
		if err := s.Store.UpdateScanState(ctx, home, discovery.StateDB, files, discovery.WarningKind, discovery.Warning); err != nil {
			return result, err
		}
	}
	s.archiveOwners = owners
	if firstFailure == nil && result.BlockedFiles == 0 && len(homes) > 0 {
		return result, s.Store.MarkCompleteScan(ctx, s.Now())
	}
	return result, firstFailure
}

func (s *Scanner) Busy() bool { return s.busy.Load() }

type fileScanResult struct {
	Records        int64
	EventsInserted int64
	Corrections    int64
	Duplicates     int64
	Warnings       int64
}

// RebuildRequiredError means continuing safely requires deleting and deriving
// the historical ledger again. Detection itself never performs that deletion.
type RebuildRequiredError struct {
	Kind   string
	Path   string
	Detail string
}

func (e *RebuildRequiredError) Error() string {
	return e.Detail + "；现有统计已保留，需要用户确认后才能重建"
}

func (s *Scanner) scanFileTransaction(ctx context.Context, home, path string, meta model.SessionInfo, info os.FileInfo) (fileScanResult, error) {
	var result fileScanResult
	cursor, exists, err := s.Store.GetCursor(ctx, path)
	if err != nil {
		return result, err
	}
	var owner sessionMetaPayload
	if exists {
		compressed := compressedRollout(path)
		var change *RebuildRequiredError
		if (!compressed && cursor.Offset > info.Size()) || cursor.Size > info.Size() {
			change = &RebuildRequiredError{Kind: "rollout_truncated", Path: path,
				Detail: fmt.Sprintf("文件从 %d 缩短到 %d", cursor.Size, info.Size())}
		} else if prefix, hashErr := hashFilePrefix(path, cursor.Size); hashErr != nil {
			return result, hashErr
		} else if cursor.PrefixHash != "" && prefix != cursor.PrefixHash {
			change = &RebuildRequiredError{Kind: "rollout_rewritten", Path: path,
				Detail: "文件已在原有扫描范围内重写"}
		}
		if change != nil {
			if !compressed {
				return result, change
			}
			verified, verifyErr := s.verifyReplacement(ctx, home, path, cursor, info)
			if verifyErr != nil {
				return result, verifyErr
			}
			if !verified {
				return result, change
			}
			exists = false
		}
	}
	if exists {
		if err := s.backfillRelationship(ctx, path, cursor); err != nil {
			return result, err
		}
		if matched, err := s.retryForkSnapshot(ctx, path, &cursor); err != nil {
			return result, err
		} else if matched {
			if err := s.Store.PutCursor(ctx, cursor); err != nil {
				return result, err
			}
		}
		pendingForkReplay := cursor.ForkedFromID != "" && cursor.ReplayOffset == 0 && cursor.Offset == 0
		compressed := compressedRollout(path)
		if cursor.Size == info.Size() && (compressed || cursor.Offset == info.Size()) && !pendingForkReplay {
			if err := s.backfillJSONLModes(ctx, home, path, &cursor); err != nil {
				return result, err
			}
			return result, s.Store.ClearResolvedFileWarnings(ctx, path)
		}
		cursor.ModifiedNanos = 0 // Legacy column, ignored even for pre-upgrade cursors.
		if pendingForkReplay {
			inspection, inspectErr := s.inspectRollout(ctx, path, info.Size())
			if inspectErr != nil {
				return result, inspectErr
			}
			if inspection.ReplayOffset > 0 {
				owner = inspection.Owner
				cursor.Accounting.AppliedTier = inspection.AppliedTier
				cursor.Offset = inspection.ReplayOffset
				cursor.ReplayOffset = inspection.persistedReplayOffset()
				cursor.Cumulative = inspection.Baseline
			} else {
				cursor.Size = info.Size()
				cursor.PrefixHash, err = hashFilePrefix(path, info.Size())
				if err != nil {
					return result, err
				}
				if err := s.Store.PutCursor(ctx, cursor); err != nil {
					return result, err
				}
				return result, nil
			}
		}
	}
	if !exists {
		cursor = store.FileCursor{
			Path:        path,
			CodexHome:   home,
			SessionID:   meta.SessionID,
			Model:       meta.Model,
			ProjectPath: meta.ProjectPath,
			Source:      firstNonEmpty(meta.Source, meta.ThreadSource),
			AgentType:   meta.AgentType,
		}
		inspection, inspectErr := s.inspectRollout(ctx, path, info.Size())
		if inspectErr != nil {
			return result, inspectErr
		}
		if inspection.OwnerID != "" {
			owner = inspection.Owner
			cursor.SessionID = inspection.OwnerID
			cursor.ForkedFromID = inspection.ForkedFromID
			cursor.ProjectPath = firstNonEmpty(inspection.Owner.Cwd, cursor.ProjectPath)
			cursor.Source = firstNonEmpty(inspection.Owner.Originator, rawText(inspection.Owner.Source),
				inspection.Owner.ThreadSource, cursor.Source)
			cursor.AgentType = model.ClassifyAgent(cursor.Source, rawText(inspection.Owner.Source),
				inspection.Owner.ThreadSource)
		}
		if inspection.ReplayOffset > 0 {
			cursor.Accounting.AppliedTier = inspection.AppliedTier
			cursor.Offset = inspection.ReplayOffset
			cursor.ReplayOffset = inspection.persistedReplayOffset()
			cursor.Cumulative = inspection.Baseline
		} else if inspection.ForkedFromID != "" {
			// A fork is written in stages. Do not expose its copied parent
			// prefix as child usage while the parent boundary is incomplete.
			cursor.Size = info.Size()
			cursor.PrefixHash, err = hashFilePrefix(path, info.Size())
			if err != nil {
				return result, err
			}
			if err := s.Store.PutCursor(ctx, cursor); err != nil {
				return result, err
			}
			return result, nil
		}
	}
	if exists {
		if err := s.backfillJSONLModes(ctx, home, path, &cursor); err != nil {
			return result, err
		}
	}
	if cursor.SessionID != "" {
		if err := s.inheritSessionProgress(ctx, &cursor); err != nil {
			return result, err
		}
	}
	file, err := openRollout(ctx, path, info.Size(), cursor.Offset)
	if err != nil {
		return result, err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 64<<10)
	committedOffset := cursor.Offset
	for {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		recordStart := committedOffset
		record, consumed, complete, tooLarge, err := readSelectiveRecord(reader, s.MaxRelevantRecord)
		if err != nil && !errors.Is(err, io.EOF) {
			return result, err
		}
		if consumed == 0 && errors.Is(err, io.EOF) {
			break
		}
		if !complete {
			// Leave the cursor at the start of a partial line. A later append
			// will replay only this incomplete record.
			break
		}
		committedOffset += consumed
		result.Records++
		if tooLarge {
			result.Warnings++
			if err := s.Store.AddWarning(ctx, "record_too_large", path,
				fmt.Sprintf("相关 JSONL 记录超过 %d 字节，已跳过且未载入完整内容（offset=%d）", s.MaxRelevantRecord, recordStart)); err != nil {
				return result, err
			}
			continue
		}
		if len(record) == 0 {
			if errors.Is(err, io.EOF) {
				break
			}
			continue
		}
		beforeRecord := cursor
		if parseErr := s.processRecord(ctx, record, recordStart, path, home, meta, &cursor, &result); parseErr != nil {
			if !isRecordError(parseErr) {
				return result, parseErr
			}
			delete(s.turnBaselines, cursor.TurnID)
			cursor = beforeRecord
			result.Warnings++
			if err := s.Store.AddWarning(ctx, "jsonl_record", path,
				fmt.Sprintf("offset=%d: %v", recordStart, parseErr)); err != nil {
				return result, err
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
	}

	cursor.Path = path
	cursor.CodexHome = home
	cursor.Offset = committedOffset
	cursor.Size = info.Size()
	cursor.PrefixHash, err = hashFilePrefix(path, info.Size())
	if err != nil {
		return result, err
	}
	if err := s.Store.PutCursor(ctx, cursor); err != nil {
		return result, err
	}
	if !exists {
		if err := s.Store.MarkModeFileChecked(ctx, path); err != nil {
			return result, err
		}
	}
	if cursor.SessionID != "" {
		session := meta
		if firstNonEmpty(owner.ID, owner.SessionID) == cursor.SessionID {
			session.ParentSessionID = firstNonEmpty(model.SpawnParent(owner.Source), meta.ParentSessionID)
			session.ForkedFromID = firstNonEmpty(owner.ForkedFromID, meta.ForkedFromID)
			session.CLIValue = firstNonEmpty(owner.CLIValue, meta.CLIValue)
			if err := s.Store.MarkRelationshipChecked(ctx, path); err != nil {
				return result, err
			}
		}
		session.SessionID = cursor.SessionID
		session.RolloutPath = path
		session.CodexHome = home
		session.ProjectPath = firstNonEmpty(cursor.ProjectPath, meta.ProjectPath)
		session.Model = firstNonEmpty(cursor.Model, meta.Model)
		session.Source = firstNonEmpty(cursor.Source, meta.Source)
		session.AgentType = firstNonEmpty(cursor.AgentType, meta.AgentType, "main")
		if err := s.Store.UpsertSession(ctx, session); err != nil {
			return result, err
		}
	}
	if err := s.Store.ClearResolvedFileWarnings(ctx, path); err != nil {
		return result, err
	}
	return result, nil
}

type envelope struct {
	Timestamp string          `json:"timestamp"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type sessionMetaPayload struct {
	HistoryBase   *historyBoundary `json:"history_base"`
	ID            string           `json:"id"`
	SessionID     string           `json:"session_id"`
	Cwd           string           `json:"cwd"`
	Originator    string           `json:"originator"`
	CLIValue      string           `json:"cli_version"`
	Source        json.RawMessage  `json:"source"`
	ThreadSource  string           `json:"thread_source"`
	ModelProvider string           `json:"model_provider"`
	ForkedFromID  string           `json:"forked_from_id"`
}

type turnContextPayload struct {
	ServiceTier json.RawMessage `json:"service_tier"`
	TurnID      string          `json:"turn_id"`
	Cwd         string          `json:"cwd"`
	Model       string          `json:"model"`
}

type eventPayload struct {
	Type           string `json:"type"`
	TurnID         string `json:"turn_id"`
	ThreadID       string `json:"thread_id"`
	ThreadSettings struct {
		ServiceTier json.RawMessage `json:"service_tier"`
	} `json:"thread_settings"`
	Info json.RawMessage `json:"info"`
}

type tokenInfo struct {
	Total tokenVector `json:"total_token_usage"`
	Last  tokenVector `json:"last_token_usage"`
}

type tokenVector struct {
	Input           *int64 `json:"input_tokens"`
	CachedInput     *int64 `json:"cached_input_tokens"`
	CacheWriteInput *int64 `json:"cache_write_input_tokens"`
	Output          *int64 `json:"output_tokens"`
	ReasoningOutput *int64 `json:"reasoning_output_tokens"`
	Total           *int64 `json:"total_tokens"`
}

func (v tokenVector) usage() model.TokenUsage {
	return model.TokenUsage{
		Input:           int64Value(v.Input),
		CachedInput:     int64Value(v.CachedInput),
		CacheWriteInput: int64Value(v.CacheWriteInput),
		Output:          int64Value(v.Output),
		ReasoningOutput: int64Value(v.ReasoningOutput),
		Total:           int64Value(v.Total),
	}.Compatible()
}

func (v tokenVector) withMissingSubsets(previous model.TokenUsage) model.TokenUsage {
	current := v.usage()
	if v.CachedInput == nil {
		current.CachedInput = previous.CachedInput
	}
	if v.CacheWriteInput == nil {
		current.CacheWriteInput = previous.CacheWriteInput
	}
	if v.ReasoningOutput == nil {
		current.ReasoningOutput = previous.ReasoningOutput
	}
	return current
}

func int64Value(value *int64) int64 {
	if value == nil {
		return 0
	}
	return *value
}

func (s *Scanner) processRecord(
	ctx context.Context,
	record []byte,
	offset int64,
	path, home string,
	meta model.SessionInfo,
	cursor *store.FileCursor,
	result *fileScanResult,
) error {
	var env envelope
	if err := json.Unmarshal(record, &env); err != nil {
		return &recordError{fmt.Errorf("损坏 JSON: %w", err)}
	}
	switch env.Type {
	case "session_meta":
		var payload sessionMetaPayload
		if err := json.Unmarshal(env.Payload, &payload); err != nil {
			return &recordError{err}
		}
		candidateID := firstNonEmpty(payload.ID, payload.SessionID)
		if cursor.SessionID == "" {
			cursor.SessionID = firstNonEmpty(candidateID, meta.SessionID)
			cursor.ForkedFromID = payload.ForkedFromID
		} else if candidateID != "" && candidateID != cursor.SessionID {
			// Fork rollouts can embed a copied parent session_meta after the
			// child's own metadata. Ownership is immutable per physical file.
			// If an implicit single-metadata fork later grows such a boundary,
			// discard its provisional interpretation and rebuild from the now
			// explicit replay boundary.
			if cursor.ReplayOffset == implicitForkReplayOffset &&
				(cursor.ForkedFromID == "" || candidateID == cursor.ForkedFromID) {
				return &RebuildRequiredError{Kind: "fork_replay_detected", Path: path,
					Detail: "单 metadata fork 后续补全了父线程历史重放边界"}
			}
			return nil
		}
		if err := s.inheritSessionProgress(ctx, cursor); err != nil {
			return err
		}
		cursor.ProjectPath = firstNonEmpty(payload.Cwd, cursor.ProjectPath, meta.ProjectPath)
		cursor.Source = firstNonEmpty(payload.Originator, rawText(payload.Source),
			payload.ThreadSource, cursor.Source, meta.Source)
		cursor.AgentType = model.ClassifyAgent(cursor.Source, rawText(payload.Source),
			payload.ThreadSource, meta.ThreadSource)
		if existing, err := s.Store.Session(ctx, cursor.SessionID); err == nil &&
			existing.CodexHome != "" && !samePath(existing.CodexHome, home) {
			if err := s.Store.AddWarning(ctx, "shared_codex_home_history", cursor.SessionID,
				fmt.Sprintf("同一 session 同时出现在 %s 和 %s；安装前历史无法可靠按电脑拆分，已按 session 去重", existing.CodexHome, home)); err != nil {
				return err
			}
			result.Warnings++
		}
		return s.Store.UpsertSession(ctx, model.SessionInfo{
			ParentSessionID: model.SpawnParent(payload.Source), ForkedFromID: payload.ForkedFromID,
			SessionID:    cursor.SessionID,
			RolloutPath:  path,
			CodexHome:    home,
			Title:        meta.Title,
			ProjectPath:  cursor.ProjectPath,
			Model:        firstNonEmpty(cursor.Model, meta.Model),
			Source:       cursor.Source,
			ThreadSource: firstNonEmpty(payload.ThreadSource, meta.ThreadSource),
			AgentType:    cursor.AgentType,
			CLIValue:     firstNonEmpty(payload.CLIValue, meta.CLIValue),
			TokensUsed:   meta.TokensUsed,
			CreatedAt:    meta.CreatedAt,
			UpdatedAt:    meta.UpdatedAt,
			Archived:     meta.Archived,
		})
	case "turn_context":
		var payload turnContextPayload
		if err := json.Unmarshal(env.Payload, &payload); err != nil {
			return &recordError{err}
		}
		cursor.TurnID = firstNonEmpty(payload.TurnID, cursor.TurnID)
		cursor.Accounting.PendingTurnID = ""
		cursor.Model = firstNonEmpty(payload.Model, cursor.Model, meta.Model)
		cursor.ProjectPath = firstNonEmpty(payload.Cwd, cursor.ProjectPath, meta.ProjectPath)
		return s.applyTurnContext(ctx, home, cursor.SessionID, payload)
	case "token_usage_record":
		return s.processResponse(ctx, env, path, home, meta, cursor, result)
	case "event_msg":
		var payload eventPayload
		if err := json.Unmarshal(env.Payload, &payload); err != nil {
			return &recordError{err}
		}
		if payload.Type == "thread_settings_applied" {
			applyThreadSettings(cursor, payload)
			return nil
		}
		if payload.Type == "task_started" {
			cursor.Accounting.PendingTurnID = payload.TurnID
			return nil
		}
		if payload.Type != "token_count" {
			return nil
		}
		if len(payload.Info) == 0 || bytes.Equal(bytes.TrimSpace(payload.Info), []byte("null")) {
			return nil
		}
		var info tokenInfo
		if err := json.Unmarshal(payload.Info, &info); err != nil {
			return &recordError{err}
		}
		if info.Total.usage().IsZero() {
			return nil
		}
		if !info.Total.usage().NonNegative() {
			return &recordError{fmt.Errorf("invalid token vector")}
		}
		cursor.TurnID = firstNonEmpty(payload.TurnID, cursor.TurnID)
		if inherited, err := s.checkForkSnapshot(ctx, path, cursor, cursor.TurnID, info); err != nil {
			return err
		} else if inherited {
			cursor.Accounting.LastTurnID = cursor.TurnID
			cursor.Accounting.LastTokenUsage = info.Last.usage()
			cursor.Cumulative = info.Total.usage()
			cursor.LastEventID = ""
			result.Duplicates++
			return nil
		}
		unverifiedBoundary := selectCounterScope(cursor, info)
		if detailed, err := s.Store.ResponseTurn(ctx, cursor.SessionID, cursor.TurnID); err != nil {
			return err
		} else if detailed {
			return s.observeLegacyResponseTurn(ctx, info, path, cursor, result)
		}
		if err := s.inheritTurnProgress(ctx, cursor); err != nil {
			return err
		}
		cursor.Accounting.LastTokenUsage = info.Last.usage()
		rawCurrent := info.Total.usage()
		current := info.Total.withMissingSubsets(cursor.Cumulative)
		if current.IsZero() {
			return nil
		}
		if current.Equal(cursor.Cumulative) {
			result.Duplicates++
			// A repeated snapshot can establish that a new turn continued the
			// prior counter. Persist that interpretation even without a new event;
			// otherwise the next scan can inherit the previous turn's stale scope.
			if cursor.SessionID != "" {
				return s.Store.PutSessionProgress(ctx, cursor.SessionID, cursor.Segment, current, cursor.Accounting)
			}
			return nil
		}
		if current.Total > 0 && current.Total == cursor.Cumulative.Total {
			difference := current.Sub(cursor.Cumulative)
			scopeTurn := ""
			if cursor.Accounting.Scope == "turn" {
				scopeTurn = cursor.TurnID
			}
			corrected, err := s.Store.CorrectEventUsage(
				ctx, cursor.LastEventID, cursor.SessionID, cursor.Segment, difference, scopeTurn,
			)
			if err != nil {
				return err
			}
			cursor.Cumulative = current
			if corrected {
				result.Corrections++
			} else {
				result.Duplicates++
			}
			if cursor.SessionID != "" {
				return s.Store.PutSessionProgress(ctx, cursor.SessionID, cursor.Segment, current, cursor.Accounting)
			}
			return nil
		}
		if cursor.InheritedBaseline && !current.MonotonicFrom(cursor.Cumulative) {
			// A restored/resumed rollout can replay an older prefix. Keep the
			// session-wide high-water mark and wait until the file catches up.
			if cursor.Cumulative.MonotonicFrom(current) || current.Total <= cursor.Cumulative.Total {
				cursor.Accounting.LastTokenUsage = model.TokenUsage{}
				result.Duplicates++
				return nil
			}
		}
		delta := current
		confidence := model.ConfidenceExact
		if unverifiedBoundary {
			confidence = model.ConfidenceGapFallback
			if err := s.Store.AddWarning(ctx, "cumulative_boundary_unverified", path,
				fmt.Sprintf("offset=%d：新 Turn 的首个快照无法证明累计是否重置；保留此前基线按差值计量，可能缺少用量", offset)); err != nil {
				return err
			}
			result.Warnings++
		}
		if !cursor.Cumulative.IsZero() {
			if current.MonotonicFrom(cursor.Cumulative) {
				delta = current.Sub(cursor.Cumulative)
				cursor.InheritedBaseline = false
			} else {
				last := info.Last.usage()
				if last.IsZero() || !last.NonNegative() {
					return &recordError{fmt.Errorf("累计 Token 回退且 last_token_usage 不可用: previous=(%s), current=(%s)",
						cursor.Cumulative, current)}
				}
				cursor.Segment++
				delta = last
				if rawCurrent.Equal(last) {
					// Modern Codex JSONL restarts total_token_usage at each new
					// turn while thread_token_usage remains session-wide. When the
					// restarted total exactly equals last_token_usage, the complete
					// increment is known and remains exact rather than a data gap.
					current = rawCurrent
					cursor.InheritedBaseline = false
				} else {
					confidence = model.ConfidenceGapFallback
					if err := s.Store.AddWarning(ctx, "cumulative_gap_fallback", path,
						fmt.Sprintf("offset=%d previous=(%s) current=(%s) last=(%s)，累计边界无法完整核对，使用 last_token_usage 保守补位",
							offset, cursor.Cumulative, current, last)); err != nil {
						return err
					}
					result.Warnings++
				}
			}
		}
		if delta.IsZero() {
			cursor.Cumulative = current
			return nil
		}
		if !delta.NonNegative() {
			return &recordError{fmt.Errorf("计算出负 Token 增量: %s", delta)}
		}
		timestamp, parseErr := parseTimestamp(env.Timestamp)
		if parseErr != nil {
			confidence = model.ConfidenceGapFallback
			if err := s.Store.AddWarning(ctx, "timestamp", path,
				fmt.Sprintf("offset=%d: %v；事件保留为未归属时间", offset, parseErr)); err != nil {
				return err
			}
			result.Warnings++
		}
		sessionID := firstNonEmpty(cursor.SessionID, meta.SessionID, "unknown-"+shortHash(path))
		event := model.UsageEvent{
			ID:          scopedEventID(sessionID, cursor, current),
			ServiceMode: appliedMode(cursor),
			Timestamp:   timestamp,
			Segment:     cursor.Segment,
			ObservedAt:  s.Now(),
			MachineID:   s.Store.Machine().ID,
			SessionID:   sessionID,
			TurnID:      cursor.TurnID,
			Model:       firstNonEmpty(cursor.Model, meta.Model),
			Source:      firstNonEmpty(cursor.Source, meta.Source, meta.ThreadSource),
			AgentType:   firstNonEmpty(cursor.AgentType, meta.AgentType, "main"),
			ProjectPath: firstNonEmpty(cursor.ProjectPath, meta.ProjectPath),
			ThreadTitle: meta.Title,
			Usage:       delta,
			Provenance:  model.ProvenanceSessionJSONL,
			Confidence:  confidence,
			CodexHome:   home,
		}
		inserted, err := s.Store.InsertEvent(ctx, event, path)
		if err != nil {
			return err
		}
		if inserted {
			result.EventsInserted++
		} else {
			result.Duplicates++
		}
		cursor.LastEventID = event.ID
		cursor.Cumulative = current
		if err := s.Store.PutSessionProgress(ctx, sessionID, cursor.Segment, current, cursor.Accounting); err != nil {
			return err
		}
		return nil
	default:
		return nil
	}
}

func (s *Scanner) inheritSessionProgress(ctx context.Context, cursor *store.FileCursor) error {
	if cursor.SessionID == "" {
		return nil
	}
	accounting, err := s.Store.SessionAccounting(ctx, cursor.SessionID)
	if err != nil {
		return err
	}
	if accounting.LegacyHistory && !cursor.Accounting.LegacyHistory {
		return &RebuildRequiredError{Kind: "counter_scope_replay", Path: cursor.Path, Detail: "升级前的 Session 出现在新的物理文件中，旧计量标识不能安全验证重放边界"}
	}
	if cursor.Accounting.Scope == "turn" || accounting.Scope == "turn" {
		// Turn counters belong to this physical replay position. Reusing the last
		// turn's value as a session high-water mark would suppress resumed usage.
		cursor.Accounting.Scope = "turn"
		return nil
	}
	usage, segment, ok, err := s.Store.GetSessionProgress(ctx, cursor.SessionID)
	if err != nil {
		return err
	}
	if !ok {
		if !cursor.Cumulative.IsZero() {
			return s.Store.PutSessionProgress(ctx, cursor.SessionID, cursor.Segment, cursor.Cumulative)
		}
		return nil
	}
	if usage.Equal(cursor.Cumulative) {
		if segment > cursor.Segment {
			cursor.Segment = segment
		}
		return nil
	}
	if usage.Total >= cursor.Cumulative.Total {
		cursor.Cumulative = usage
		cursor.Accounting.LastTokenUsage = model.TokenUsage{}
		cursor.Segment = segment
		cursor.InheritedBaseline = true
	}
	return nil
}

type rolloutInspection struct {
	Owner        sessionMetaPayload
	OwnerID      string
	ForkedFromID string
	ReplayOffset int64
	Baseline     model.TokenUsage
	Implicit     bool
	AppliedTier  string

	implicitCandidate bool
	implicitOffset    int64
	implicitBaseline  model.TokenUsage
	legacyOffset      int64
	legacyBaseline    model.TokenUsage
	modernPrefix      bool
}

// inspectRollout reads only metadata and token_count records. A fork file owns
// the first session_meta. Older writers put a copied parent session_meta after
// the replayed token prefix. Newer multi-agent writers put it before a complete
// parent transcript snapshot; the child's first UUIDv7 task_started record then
// terminates that replay. Some writers omit both explicit boundaries; for those
// files, the first total-last snapshot establishes an implicit inherited
// baseline and the first last_token_usage remains child usage.
func (s *Scanner) inspectRollout(ctx context.Context, path string, size int64) (rolloutInspection, error) {
	var out rolloutInspection
	file, err := openRollout(ctx, path, size, 0)
	if err != nil {
		return out, err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 64<<10)
	var offset, contextOffset int64
	var contextTurn string
	for {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		record, consumed, complete, tooLarge, readErr := readSelectiveRecord(reader, s.MaxRelevantRecord)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return out, readErr
		}
		if consumed == 0 && errors.Is(readErr, io.EOF) {
			return out.finalize(), nil
		}
		if !complete {
			return out, nil
		}
		recordStart := offset
		offset += consumed
		if !tooLarge && len(record) > 0 {
			var env envelope
			if json.Unmarshal(record, &env) == nil {
				switch env.Type {
				case "turn_context":
					var payload turnContextPayload
					if json.Unmarshal(env.Payload, &payload) == nil {
						contextTurn, contextOffset = payload.TurnID, recordStart
					}
				case "token_usage_record":
					var payload responseUsageRecord
					if json.Unmarshal(env.Payload, &payload) == nil && out.ForkedFromID != "" &&
						payload.ThreadID == out.OwnerID && payload.TurnID != "" && payload.ResponseID != "" &&
						validTokenUsage(payload.Usage.usage()) && !payload.Usage.usage().IsZero() {
						// Explicit request ownership proves a child continuation even
						// when there is no legacy token_count/task_started boundary.
						out.ReplayOffset = recordStart
						if contextTurn == payload.TurnID {
							out.ReplayOffset = contextOffset
						}
						return out, nil
					}
				case "session_meta":
					var payload sessionMetaPayload
					if json.Unmarshal(env.Payload, &payload) == nil {
						candidate := firstNonEmpty(payload.ID, payload.SessionID)
						if out.OwnerID == "" {
							out.Owner = payload
							out.OwnerID = candidate
							out.ForkedFromID = payload.ForkedFromID
							if out.ForkedFromID == "" {
								return out, nil
							}
						} else if candidate != "" && candidate != out.OwnerID &&
							(out.ForkedFromID == "" || candidate == out.ForkedFromID) {
							if out.Baseline.IsZero() {
								// Modern subagent rollouts copy the parent metadata first,
								// then replay the complete parent transcript. Wait for the
								// child task_started boundary instead of counting that replay.
								out.modernPrefix = true
							} else if out.legacyOffset == 0 {
								// Legacy rollouts put the parent metadata after their copied
								// token prefix. Preserve both the offset and baseline here.
								out.legacyOffset = offset
								out.legacyBaseline = out.Baseline
							}
						}
					}
				case "event_msg":
					if out.OwnerID != "" && out.ForkedFromID != "" {
						var payload eventPayload
						if json.Unmarshal(env.Payload, &payload) != nil {
							continue
						}
						if payload.Type == "thread_settings_applied" && payload.ThreadID == out.OwnerID {
							out.AppliedTier = appliedTier(payload)
						}
						if payload.Type == "task_started" &&
							uuidV7AtOrAfter(payload.TurnID, out.OwnerID) {
							out.ReplayOffset = offset
							return out, nil
						}
						if payload.Type == "token_count" && len(payload.Info) > 0 {
							var info tokenInfo
							if json.Unmarshal(payload.Info, &info) == nil {
								current := info.Total.withMissingSubsets(out.Baseline)
								if !current.IsZero() {
									if !out.implicitCandidate {
										if baseline, ok := implicitForkBaseline(current, info.Last.usage()); ok {
											out.implicitCandidate = true
											out.implicitOffset = recordStart
											out.implicitBaseline = baseline
										}
									}
									out.Baseline = current
								}
							}
						}
					}
				}
			}
		}
		if errors.Is(readErr, io.EOF) {
			return out.finalize(), nil
		}
	}
}

func (in rolloutInspection) finalize() rolloutInspection {
	if in.ReplayOffset == 0 && in.legacyOffset > 0 {
		in.ReplayOffset = in.legacyOffset
		in.Baseline = in.legacyBaseline
		return in
	}
	if in.modernPrefix {
		// A modern fork may be observed while its replay prefix is still being
		// written. Keep it pending rather than exposing copied parent usage.
		in.ReplayOffset = 0
		in.Baseline = model.TokenUsage{}
		return in
	}
	if in.ReplayOffset == 0 && in.ForkedFromID != "" && in.implicitCandidate {
		in.ReplayOffset = in.implicitOffset
		in.Baseline = in.implicitBaseline
		in.Implicit = true
	}
	return in
}

func uuidV7AtOrAfter(candidate, owner string) bool {
	if len(candidate) != 36 || len(owner) != 36 || candidate[14] != '7' || owner[14] != '7' {
		return false
	}
	for _, index := range []int{8, 13, 18, 23} {
		if candidate[index] != '-' || owner[index] != '-' {
			return false
		}
	}
	for index := 0; index < 36; index++ {
		if index == 8 || index == 13 || index == 18 || index == 23 {
			continue
		}
		if !isHex(candidate[index]) || !isHex(owner[index]) {
			return false
		}
	}
	return strings.Compare(strings.ToLower(candidate), strings.ToLower(owner)) >= 0
}

func isHex(value byte) bool {
	return value >= '0' && value <= '9' || value >= 'a' && value <= 'f' || value >= 'A' && value <= 'F'
}

func (in rolloutInspection) persistedReplayOffset() int64 {
	if in.Implicit {
		return implicitForkReplayOffset
	}
	return in.ReplayOffset
}

func implicitForkBaseline(total, last model.TokenUsage) (model.TokenUsage, bool) {
	if last.IsZero() || !validTokenUsage(total) || !validTokenUsage(last) || !total.MonotonicFrom(last) {
		return model.TokenUsage{}, false
	}
	baseline := total.Sub(last)
	return baseline, validTokenUsage(baseline)
}

func validTokenUsage(usage model.TokenUsage) bool {
	return usage.NonNegative() &&
		usage.CachedInput <= usage.Input && usage.CacheWriteInput <= usage.Input-usage.CachedInput &&
		usage.ReasoningOutput <= usage.Output &&
		usage.Input <= math.MaxInt64-usage.Output &&
		usage.Input+usage.Output == usage.Total
}

const prefixBytes = 4096

func hashFilePrefix(path string, size int64) (string, error) {
	if size <= 0 {
		return "", nil
	}
	return hashPrefix(path, make([]byte, min(size, prefixBytes)))
}

func hashPrefix(path string, data []byte) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	n, err := io.ReadFull(file, data)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return "", err
	}
	sum := sha256.Sum256(data[:n])
	return hex.EncodeToString(sum[:]), nil
}

func DiscoverHome(ctx context.Context, home string) HomeDiscovery {
	return discoverHome(ctx, home, func(path string) string { return rolloutOwner(ctx, path) })
}

func discoverHome(ctx context.Context, home string, owner func(string) string) HomeDiscovery {
	out := HomeDiscovery{Home: home}
	if canonical, err := canonicalPath(home); err == nil {
		home = canonical
		out.Home = canonical
	}
	directoryPaths, walkErr := discoverRollouts(home)
	out.walkErr = walkErr
	out.StateDB = store.FindLatestStateDB(home)
	if out.StateDB != "" {
		sessions, err := store.ReadStateThreads(ctx, out.StateDB, home)
		if err == nil {
			seen := map[string]bool{}
			byName := map[string][]string{}
			for _, candidate := range directoryPaths {
				key := rolloutName(candidate)
				byName[key] = append(byName[key], candidate)
			}
			missing := 0
			for index, session := range sessions {
				if session.RolloutPath == "" {
					continue
				}
				resolved := resolveStateRollout(home, session, byName, owner)
				if resolved == "" {
					missing++
					continue
				}
				sessions[index].RolloutPath = resolved
				key := pathKey(resolved)
				if !seen[key] {
					seen[key] = true
					out.Paths = append(out.Paths, resolved)
				}
			}
			out.Sessions = sessions
			for _, candidate := range directoryPaths {
				key := pathKey(candidate)
				if !seen[key] {
					seen[key] = true
					out.Paths = append(out.Paths, candidate)
				}
			}
			// Codex's state index can lag behind new or archived rollouts. The
			// directory union is authoritative for discovery; supplementation is
			// not a schema failure or an accounting gap.
			if missing > 0 {
				out.WarningKind = "state_rollout_missing"
				out.Warning = fmt.Sprintf("状态库中 %d 条记录的 JSONL 仍不可用；已检查 sessions 与 archived_sessions 并尝试匹配搬迁路径。现有统计已保留，请核对 Codex Home 或从备份恢复源文件；重建无法恢复已删除的 JSONL。", missing)
			}
			sort.Strings(out.Paths)
			return out
		} else {
			out.WarningKind = "state_schema"
			out.Warning = err.Error()
		}
	}
	out.Fallback = true
	out.Paths = directoryPaths
	return out
}

// rolloutName accepts state paths from another OS after a home is copied.
func rolloutName(path string) string {
	parts := strings.Split(strings.ReplaceAll(path, `\`, "/"), "/")
	return strings.TrimSuffix(strings.ToLower(parts[len(parts)-1]), ".zst")
}

func resolveStateRollout(home string, session model.SessionInfo, byName map[string][]string, owner func(string) string) string {
	path := stripExtendedPath(session.RolloutPath)
	if !filepath.IsAbs(path) {
		path = filepath.Join(home, path)
	}
	if abs, err := canonicalPath(path); err == nil {
		if info, err := os.Stat(abs); err == nil && !info.IsDir() {
			return abs
		}
	}
	// A matching filename alone must never attach another session's metadata.
	// Only a unique candidate whose first session_meta owns this ID is safe.
	if session.SessionID == "" {
		return ""
	}
	var matched string
	for _, candidate := range byName[rolloutName(session.RolloutPath)] {
		if owner(candidate) != session.SessionID {
			continue
		}
		if matched != "" && !samePath(matched, candidate) {
			return ""
		}
		matched = candidate
	}
	return matched
}

// Read a bounded prefix, never a full transcript or a copied parent metadata
// record later in a fork. Incomplete or unverified headers remain unresolved.
func rolloutOwner(ctx context.Context, path string) string {
	header := rolloutHeader(ctx, path)
	return firstNonEmpty(header.ID, header.SessionID)
}

func rolloutHeader(ctx context.Context, path string) sessionMetaPayload {
	file, err := openRollout(ctx, path, math.MaxInt64, 0)
	if err != nil {
		return sessionMetaPayload{}
	}
	defer file.Close()
	reader := bufio.NewReaderSize(io.LimitReader(file, 1<<20), 64<<10)
	for ctx.Err() == nil {
		record, _, complete, tooLarge, err := readSelectiveRecord(reader, 1<<20)
		if !complete || err != nil {
			return sessionMetaPayload{}
		}
		if tooLarge || len(record) == 0 {
			continue
		}
		var env envelope
		if json.Unmarshal(record, &env) != nil {
			return sessionMetaPayload{}
		}
		if env.Type == "session_meta" {
			var payload sessionMetaPayload
			if json.Unmarshal(env.Payload, &payload) == nil {
				return payload
			}
			return sessionMetaPayload{}
		}
	}
	return sessionMetaPayload{}
}

func walkRollouts(home string) []string {
	paths, _ := discoverRollouts(home)
	return paths
}

func discoverRollouts(home string) ([]string, error) {
	info, err := os.Stat(home)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("无法读取 Codex Home 目录：%s", home)
	}
	var out []string
	var firstErr error
	for _, root := range []string{
		filepath.Join(home, "sessions"),
		filepath.Join(home, "archived_sessions"),
	} {
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil {
				// Each of the two optional subdirectories may be absent.
				if firstErr == nil && !(path == root && errors.Is(err, os.ErrNotExist)) {
					firstErr = err
				}
				return nil
			}
			if entry.IsDir() {
				return nil
			}
			if isRollout(entry.Name()) {
				if canonical, canonicalErr := canonicalPath(path); canonicalErr == nil {
					out = append(out, canonical)
				}
			}
			return nil
		})
	}
	sort.Strings(out)
	return out, firstErr
}

// readSelectiveRecord streams a JSONL record. It keeps only a small probe for
// irrelevant records and never allocates an entire prompt/reply/tool-output
// line. Relevant metadata, task-boundary, and token records are capped separately.
func readSelectiveRecord(reader *bufio.Reader, maxRelevant int) (record []byte, consumed int64, complete, tooLarge bool, finalErr error) {
	var probe []byte
	var kept []byte
	relevant := false
	decided := false
	for {
		fragment, err := reader.ReadSlice('\n')
		// Most metadata fits in one buffer. Inspect it before making any copies.
		if consumed == 0 && err == nil {
			if !interestingProbe(fragment[:min(len(fragment), recordProbeLimit)]) {
				return nil, int64(len(fragment)), true, false, nil
			}
			if len(fragment) > maxRelevant {
				return nil, int64(len(fragment)), true, true, nil
			}
			return bytes.TrimRight(fragment, "\r\n"), int64(len(fragment)), true, false, nil
		}
		consumed += int64(len(fragment))
		if !decided {
			if !tooLarge && len(kept)+len(fragment) <= maxRelevant {
				kept = append(kept, fragment...)
			} else {
				tooLarge = true
				kept = nil
			}
			remaining := recordProbeLimit - len(probe)
			if remaining > 0 {
				if len(fragment) < remaining {
					probe = append(probe, fragment...)
				} else {
					probe = append(probe, fragment[:remaining]...)
				}
			}
			relevant = interestingProbe(probe)
			if relevant || len(probe) >= recordProbeLimit || bytes.Contains(fragment, []byte{'\n'}) || err == io.EOF {
				decided = true
				if !relevant {
					kept = nil
					tooLarge = false
				}
			}
		} else if relevant && !tooLarge {
			if len(kept)+len(fragment) <= maxRelevant {
				kept = append(kept, fragment...)
			} else {
				tooLarge = true
				kept = nil
			}
		}
		if err == nil {
			complete = true
			record = bytes.TrimSuffix(kept, []byte{'\n'})
			record = bytes.TrimSuffix(record, []byte{'\r'})
			return record, consumed, complete, tooLarge, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if consumed == 0 {
				return nil, consumed, false, tooLarge, io.EOF
			}
			if !relevant {
				return nil, consumed, false, false, io.EOF
			}
			if tooLarge {
				return nil, consumed, false, true, io.EOF
			}
			// JSONL writers can finish a valid final line without '\n'. It is
			// complete only when the JSON itself is syntactically complete.
			if json.Valid(bytes.TrimSpace(kept)) {
				return bytes.TrimSpace(kept), consumed, true, false, io.EOF
			}
			return nil, consumed, false, tooLarge, io.EOF
		}
		return nil, consumed, false, tooLarge, err
	}
}

func interestingProbe(probe []byte) bool {
	return bytes.Contains(probe, []byte(`"session_meta"`)) ||
		bytes.Contains(probe, []byte(`"turn_context"`)) ||
		bytes.Contains(probe, []byte(`"thread_settings_applied"`)) ||
		bytes.Contains(probe, []byte(`"task_started"`)) ||
		bytes.Contains(probe, []byte(`"token_usage_record"`)) ||
		bytes.Contains(probe, []byte(`"token_count"`))
}

func parseTimestamp(value string) (time.Time, error) {
	if value == "" {
		return time.Time{}, errors.New("缺少 timestamp")
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed.UTC(), nil
		}
	}
	return time.Time{}, fmt.Errorf("无法解析 timestamp %q", value)
}

func rawText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	lower := strings.ToLower(string(raw))
	switch {
	case strings.Contains(lower, `"guardian"`):
		return "guardian"
	case strings.Contains(lower, `"memory"`):
		return "memory"
	case strings.Contains(lower, `"subagent"`), strings.Contains(lower, `"thread_spawn"`):
		return "subagent"
	}
	var value map[string]any
	if json.Unmarshal(raw, &value) == nil {
		for _, key := range []string{"type", "name", "source"} {
			if v, ok := value[key].(string); ok && v != "" {
				return v
			}
		}
	}
	return ""
}

func stableJSONLEventID(sessionID string, segment int64, cumulative model.TokenUsage) string {
	value := fmt.Sprintf("jsonl\x00%s\x00%d\x00%d\x00%d\x00%d\x00%d\x00%d\x00%d",
		sessionID, segment, cumulative.Input, cumulative.CachedInput,
		cumulative.CacheWriteInput, cumulative.Output, cumulative.ReasoningOutput,
		cumulative.Total)
	sum := sha256.Sum256([]byte(value))
	return "jsonl:" + hex.EncodeToString(sum[:])
}

func shortHash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:6])
}

func pathKey(path string) string {
	clean := filepath.Clean(stripExtendedPath(path))
	if os.PathSeparator == '\\' {
		return strings.ToLower(clean)
	}
	return clean
}

func canonicalPath(path string) (string, error) {
	clean := filepath.Clean(stripExtendedPath(strings.TrimSpace(path)))
	if clean == "." && strings.TrimSpace(path) == "" {
		return "", errors.New("empty path")
	}
	abs, err := filepath.Abs(clean)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func stripExtendedPath(path string) string {
	lower := strings.ToLower(path)
	if strings.HasPrefix(lower, `\\?\unc\`) {
		return `\\` + path[len(`\\?\UNC\`):]
	}
	if strings.HasPrefix(lower, `\\?\`) {
		return path[len(`\\?\`):]
	}
	return path
}

func samePath(a, b string) bool { return pathKey(a) == pathKey(b) }

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
