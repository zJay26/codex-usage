package usage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/klauspost/compress/zstd"
)

func compressedRollout(path string) bool {
	const suffix = ".jsonl.zst"
	return len(path) >= len(suffix) && strings.EqualFold(path[len(path)-len(suffix):], suffix)
}

func isRollout(path string) bool {
	return strings.EqualFold(filepath.Ext(path), ".jsonl") || compressedRollout(path)
}

var errRolloutZstd = errors.New("invalid zstd rollout")

type archiveOwner struct {
	size   int64
	prefix string
	id     string
}

func archiveOwnerLookup(ctx context.Context, previous, current map[string]archiveOwner) func(string) string {
	return func(path string) string {
		if !compressedRollout(path) {
			return rolloutOwner(ctx, path)
		}
		// 仅复用上次已验证的归属，文件变化或消失后重新核对压缩头。
		info, err := os.Stat(path)
		if err != nil {
			return ""
		}
		prefix, err := hashFilePrefix(path, info.Size())
		if err != nil {
			return ""
		}
		entry, ok := previous[path]
		if !ok || entry.size != info.Size() || entry.prefix != prefix {
			entry = archiveOwner{size: info.Size(), prefix: prefix, id: rolloutOwner(ctx, path)}
		}
		if entry.id != "" {
			current[path] = entry
		}
		return entry.id
	}
}

// 文件大小和前缀哈希基于磁盘内容，游标和 fork 边界始终基于解码后的 JSONL 字节。
type rolloutReader struct {
	ctx     context.Context
	file    *os.File
	reader  io.Reader
	decoder *zstd.Decoder
}

func openRollout(ctx context.Context, path string, size, offset int64) (*rolloutReader, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	r := &rolloutReader{ctx: ctx, file: f}
	if !compressedRollout(path) {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			f.Close()
			return nil, err
		}
		r.reader = io.LimitReader(f, size-offset)
		return r, nil
	}

	if size == 0 {
		f.Close()
		return nil, fmt.Errorf("%w: %w", errRolloutZstd, io.ErrUnexpectedEOF)
	}
	r.decoder, err = zstd.NewReader(io.LimitReader(f, size), zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxWindow(64<<20))
	if err != nil {
		f.Close()
		return nil, err
	}
	r.reader = r.decoder
	// Zstandard 流无法随机定位。仅追加帧、回填和跳过 fork 前缀时需要重放。
	if offset > 0 {
		if _, err := io.CopyN(io.Discard, r, offset); err != nil {
			r.Close()
			if errors.Is(err, io.EOF) {
				return nil, fmt.Errorf("%w: %w", errRolloutZstd, io.ErrUnexpectedEOF)
			}
			return nil, err
		}
	}
	return r, nil
}

func (r *rolloutReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := r.reader.Read(p)
	if r.decoder != nil && err != nil && err != io.EOF {
		return n, fmt.Errorf("%w: %w", errRolloutZstd, err)
	}
	return n, err
}

func (r *rolloutReader) Close() error {
	if r.decoder != nil {
		r.decoder.Close()
	}
	return r.file.Close()
}
