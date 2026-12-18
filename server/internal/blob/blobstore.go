package blob

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var (
	ErrInvalidPath       = errors.New("invalid blob path")
	ErrChunkTooLarge     = errors.New("chunk too large")
	ErrInsufficientSpace = errors.New("insufficient disk headroom")
)

const streamCopyBufSize = 32 * 1024

// LocalBlobStore writes opaque ciphertext chunks outside webroot with bounded streaming buffers and no path traversal.
type LocalBlobStore struct {
	rootDir string
}

func NewLocalBlobStore(rootDir string) (*LocalBlobStore, error) {
	abs, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o750); err != nil {
		return nil, err
	}
	return &LocalBlobStore{rootDir: abs}, nil
}

func (b *LocalBlobStore) HasDiskHeadroom(minFreeBytes, additionalBytes int64) error {
	if minFreeBytes <= 0 {
		return nil
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(b.rootDir, &st); err != nil {
		return nil
	}
	avail := int64(st.Bavail) * int64(st.Bsize)
	if avail-additionalBytes < minFreeBytes {
		return ErrInsufficientSpace
	}
	return nil
}

func (b *LocalBlobStore) NewUnpredictableRelPath() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	h := hex.EncodeToString(buf)
	return filepath.Join(h[:2], h[2:4], h), nil
}

func (b *LocalBlobStore) safeDir(relPath string) (string, error) {
	if relPath == "" || strings.Contains(relPath, "..") || filepath.IsAbs(relPath) {
		return "", ErrInvalidPath
	}
	joined := filepath.Clean(filepath.Join(b.rootDir, relPath))
	if !strings.HasPrefix(joined, b.rootDir+string(filepath.Separator)) {
		return "", ErrInvalidPath
	}
	if info, err := os.Lstat(joined); err == nil && (info.Mode()&os.ModeSymlink) != 0 {
		return "", ErrInvalidPath
	}
	return joined, nil
}

func (b *LocalBlobStore) WriteChunk(relPath string, chunkIndex int, data []byte) error {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return err
	}
	if chunkIndex < 0 || chunkIndex > 1024 {
		return ErrInvalidPath
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	target := filepath.Join(dir, fmt.Sprintf("chunk_%06d.bin", chunkIndex))
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

// WriteChunkStream copies a bounded chunk stream directly to disk using a 32 KiB buffer without full-chunk heap buffering.
func (b *LocalBlobStore) WriteChunkStream(relPath string, chunkIndex int, r io.Reader, maxChunkBytes int64) (int64, string, error) {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return 0, "", err
	}
	if chunkIndex < 0 || chunkIndex > 1024 || maxChunkBytes <= 0 {
		return 0, "", ErrInvalidPath
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return 0, "", err
	}
	target := filepath.Join(dir, fmt.Sprintf("chunk_%06d.bin", chunkIndex))
	tmp := target + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, "", err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = f.Close()
			_ = os.Remove(tmp)
		}
	}()

	hasher := sha256.New()
	limited := io.LimitReader(r, maxChunkBytes+1)
	buf := make([]byte, streamCopyBufSize)
	n, err := io.CopyBuffer(io.MultiWriter(f, hasher), limited, buf)
	if err != nil {
		return 0, "", err
	}
	if n > maxChunkBytes {
		return 0, "", ErrChunkTooLarge
	}
	if err := f.Close(); err != nil {
		return 0, "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		return 0, "", err
	}
	cleanup = false
	return n, hex.EncodeToString(hasher.Sum(nil)), nil
}

func (b *LocalBlobStore) ReadChunk(relPath string, chunkIndex int) ([]byte, error) {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return nil, err
	}
	if chunkIndex < 0 || chunkIndex > 1024 {
		return nil, ErrInvalidPath
	}
	target := filepath.Join(dir, fmt.Sprintf("chunk_%06d.bin", chunkIndex))
	if info, err := os.Lstat(target); err == nil && (info.Mode()&os.ModeSymlink) != 0 {
		return nil, ErrInvalidPath
	}
	return os.ReadFile(target)
}

// OpenChunk streams a stored chunk file without buffering the whole chunk in Go heap memory.
func (b *LocalBlobStore) OpenChunk(relPath string, chunkIndex int) (*os.File, int64, error) {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return nil, 0, err
	}
	if chunkIndex < 0 || chunkIndex > 1024 {
		return nil, 0, ErrInvalidPath
	}
	target := filepath.Join(dir, fmt.Sprintf("chunk_%06d.bin", chunkIndex))
	if info, err := os.Lstat(target); err == nil && (info.Mode()&os.ModeSymlink) != 0 {
		return nil, 0, ErrInvalidPath
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	return f, st.Size(), nil
}

func (b *LocalBlobStore) RemoveBlob(relPath string) error {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return err
	}
	return os.RemoveAll(dir)
}
