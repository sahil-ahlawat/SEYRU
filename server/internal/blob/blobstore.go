package blob

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var ErrInvalidPath = errors.New("invalid blob path")

// LocalBlobStore writes opaque ciphertext chunks outside webroot with atomic temp+rename and no path traversal.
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

func (b *LocalBlobStore) RemoveBlob(relPath string) error {
	dir, err := b.safeDir(relPath)
	if err != nil {
		return err
	}
	return os.RemoveAll(dir)
}
