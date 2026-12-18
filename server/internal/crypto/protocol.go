package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const MaxSkipKeys = 256

var (
	ErrReplayDetected   = errors.New("replay detected")
	ErrTooManySkipped   = errors.New("skipped message key limit exceeded")
	ErrAuthFailed       = errors.New("aead authentication failed")
	ErrInvalidKeyLength = errors.New("invalid key length")
)

// HKDFSHA256 implements RFC 5869 extract-and-expand using standard library crypto/hmac + sha256.
func HKDFSHA256(salt, ikm, info []byte, length int) ([]byte, error) {
	if len(salt) == 0 {
		salt = make([]byte, sha256.Size)
	}
	prkMac := hmac.New(sha256.New, salt)
	_, _ = prkMac.Write(ikm)
	prk := prkMac.Sum(nil)

	var out []byte
	var prev []byte
	counter := byte(1)
	for len(out) < length {
		expMac := hmac.New(sha256.New, prk)
		_, _ = expMac.Write(prev)
		_, _ = expMac.Write(info)
		_, _ = expMac.Write([]byte{counter})
		prev = expMac.Sum(nil)
		out = append(out, prev...)
		counter++
	}
	return out[:length], nil
}

// X3DHSharedSecret derives a 32-byte root key from 4 DH exchanges (or 3 without OPK) per Signal X3DH spec.
func X3DHSharedSecret(
	ikA *ecdh.PrivateKey,
	ekA *ecdh.PrivateKey,
	ikBPub *ecdh.PublicKey,
	spkBPub *ecdh.PublicKey,
	opkBPub *ecdh.PublicKey,
) ([]byte, error) {
	dh1, err := ikA.ECDH(spkBPub)
	if err != nil {
		return nil, err
	}
	dh2, err := ekA.ECDH(ikBPub)
	if err != nil {
		return nil, err
	}
	dh3, err := ekA.ECDH(spkBPub)
	if err != nil {
		return nil, err
	}

	ikm := make([]byte, 32, 32+32*4)
	for i := range ikm {
		ikm[i] = 0xFF
	}
	ikm = append(ikm, dh1...)
	ikm = append(ikm, dh2...)
	ikm = append(ikm, dh3...)
	if opkBPub != nil {
		dh4, err := ekA.ECDH(opkBPub)
		if err != nil {
			return nil, err
		}
		ikm = append(ikm, dh4...)
	}
	return HKDFSHA256(make([]byte, 32), ikm, []byte("SeyruX3DHv1"), 32)
}

type RatchetHeader struct {
	DHPub []byte
	PN    uint32
	N     uint32
}

type RatchetSession struct {
	DHs      *ecdh.PrivateKey
	DHr      *ecdh.PublicKey
	RootKey  []byte
	CKs      []byte
	CKr      []byte
	Ns       uint32
	Nr       uint32
	PN       uint32
	Skipped  map[string][]byte
	SeenKeys map[string]struct{}
}

func NewInitiatorSession(sharedRoot []byte, peerRatchetPub *ecdh.PublicKey) (*RatchetSession, error) {
	dhs, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	dhOut, err := dhs.ECDH(peerRatchetPub)
	if err != nil {
		return nil, err
	}
	derived, err := HKDFSHA256(sharedRoot, dhOut, []byte("SeyruRatchetRoot"), 64)
	if err != nil {
		return nil, err
	}
	return &RatchetSession{
		DHs:      dhs,
		DHr:      peerRatchetPub,
		RootKey:  derived[:32],
		CKs:      derived[32:],
		Skipped:  make(map[string][]byte),
		SeenKeys: make(map[string]struct{}),
	}, nil
}

func NewResponderSession(sharedRoot []byte, ownRatchetPriv *ecdh.PrivateKey) *RatchetSession {
	rk := make([]byte, len(sharedRoot))
	copy(rk, sharedRoot)
	return &RatchetSession{
		DHs:      ownRatchetPriv,
		RootKey:  rk,
		Skipped:  make(map[string][]byte),
		SeenKeys: make(map[string]struct{}),
	}
}

func kdfChain(ck []byte) (nextCK, mk []byte) {
	m1 := hmac.New(sha256.New, ck)
	_, _ = m1.Write([]byte{0x01})
	mk = m1.Sum(nil)

	m2 := hmac.New(sha256.New, ck)
	_, _ = m2.Write([]byte{0x02})
	nextCK = m2.Sum(nil)
	return nextCK, mk
}

func (s *RatchetSession) Encrypt(plaintext, aad []byte) (RatchetHeader, []byte, error) {
	nextCK, mk := kdfChain(s.CKs)
	s.CKs = nextCK
	hdr := RatchetHeader{
		DHPub: s.DHs.PublicKey().Bytes(),
		PN:    s.PN,
		N:     s.Ns,
	}
	s.Ns++
	ct, err := sealAESGCM(mk, plaintext, appendHeaderAAD(aad, hdr))
	return hdr, ct, err
}

func (s *RatchetSession) Decrypt(hdr RatchetHeader, ciphertext, aad []byte) ([]byte, error) {
	tag := fmt.Sprintf("%x:%d", hdr.DHPub, hdr.N)
	if _, seen := s.SeenKeys[tag]; seen {
		return nil, ErrReplayDetected
	}
	if mk, ok := s.Skipped[tag]; ok {
		delete(s.Skipped, tag)
		s.SeenKeys[tag] = struct{}{}
		return openAESGCM(mk, ciphertext, appendHeaderAAD(aad, hdr))
	}

	peerPub, err := ecdh.X25519().NewPublicKey(hdr.DHPub)
	if err != nil {
		return nil, err
	}

	if s.DHr == nil || !s.DHr.Equal(peerPub) {
		if err := s.skipMessageKeys(hdr.PN); err != nil {
			return nil, err
		}
		if err := s.dhRatchetStep(peerPub); err != nil {
			return nil, err
		}
	}

	if err := s.skipMessageKeys(hdr.N); err != nil {
		return nil, err
	}
	nextCK, mk := kdfChain(s.CKr)
	s.CKr = nextCK
	s.Nr++
	s.SeenKeys[tag] = struct{}{}
	return openAESGCM(mk, ciphertext, appendHeaderAAD(aad, hdr))
}

func (s *RatchetSession) skipMessageKeys(until uint32) error {
	if s.CKr == nil {
		return nil
	}
	if uint64(s.Nr)+MaxSkipKeys < uint64(until) {
		return ErrTooManySkipped
	}
	for s.Nr < until {
		if len(s.Skipped) >= MaxSkipKeys {
			return ErrTooManySkipped
		}
		nextCK, mk := kdfChain(s.CKr)
		s.CKr = nextCK
		tag := fmt.Sprintf("%x:%d", s.DHr.Bytes(), s.Nr)
		s.Skipped[tag] = mk
		s.Nr++
	}
	return nil
}

func (s *RatchetSession) dhRatchetStep(peerPub *ecdh.PublicKey) error {
	s.PN = s.Ns
	s.Ns = 0
	s.Nr = 0
	s.DHr = peerPub

	dh1, err := s.DHs.ECDH(s.DHr)
	if err != nil {
		return err
	}
	d1, err := HKDFSHA256(s.RootKey, dh1, []byte("SeyruRatchetRoot"), 64)
	if err != nil {
		return err
	}
	s.RootKey = d1[:32]
	s.CKr = d1[32:]

	newDH, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	s.DHs = newDH
	dh2, err := s.DHs.ECDH(s.DHr)
	if err != nil {
		return err
	}
	d2, err := HKDFSHA256(s.RootKey, dh2, []byte("SeyruRatchetRoot"), 64)
	if err != nil {
		return err
	}
	s.RootKey = d2[:32]
	s.CKs = d2[32:]
	return nil
}

// EncryptMediaChunk authenticates fileId + chunkIndex + isFinal per ADR-0002 / S04.
func EncryptMediaChunk(cek, baseNonce12, fileID []byte, chunkIndex uint32, isFinal bool, plaintext []byte) ([]byte, error) {
	if len(cek) != 32 || len(baseNonce12) != 12 {
		return nil, ErrInvalidKeyLength
	}
	nonce := deriveChunkNonce(baseNonce12, chunkIndex)
	aad := mediaChunkAAD(fileID, chunkIndex, isFinal)
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return gcm.Seal(nil, nonce, plaintext, aad), nil
}

func DecryptMediaChunk(cek, baseNonce12, fileID []byte, chunkIndex uint32, isFinal bool, ciphertext []byte) ([]byte, error) {
	if len(cek) != 32 || len(baseNonce12) != 12 {
		return nil, ErrInvalidKeyLength
	}
	nonce := deriveChunkNonce(baseNonce12, chunkIndex)
	aad := mediaChunkAAD(fileID, chunkIndex, isFinal)
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, ErrAuthFailed
	}
	return pt, nil
}

func deriveChunkNonce(base12 []byte, idx uint32) []byte {
	out := make([]byte, 12)
	copy(out, base12)
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], idx)
	for i := 0; i < 4; i++ {
		out[8+i] ^= b[i]
	}
	return out
}

func mediaChunkAAD(fileID []byte, idx uint32, isFinal bool) []byte {
	out := make([]byte, len(fileID)+5)
	copy(out, fileID)
	binary.BigEndian.PutUint32(out[len(fileID):], idx)
	if isFinal {
		out[len(fileID)+4] = 1
	}
	return out
}

func appendHeaderAAD(aad []byte, hdr RatchetHeader) []byte {
	out := make([]byte, len(aad)+len(hdr.DHPub)+8)
	copy(out, aad)
	copy(out[len(aad):], hdr.DHPub)
	binary.BigEndian.PutUint32(out[len(aad)+len(hdr.DHPub):], hdr.PN)
	binary.BigEndian.PutUint32(out[len(aad)+len(hdr.DHPub)+4:], hdr.N)
	return out
}

func sealAESGCM(mk, plaintext, aad []byte) ([]byte, error) {
	block, err := aes.NewCipher(mk)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	return gcm.Seal(nonce, nonce, plaintext, aad), nil
}

func openAESGCM(mk, ciphertext, aad []byte) ([]byte, error) {
	block, err := aes.NewCipher(mk)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(ciphertext) < gcm.NonceSize() {
		return nil, ErrAuthFailed
	}
	nonce := ciphertext[:gcm.NonceSize()]
	pt, err := gcm.Open(nil, nonce, ciphertext[gcm.NonceSize():], aad)
	if err != nil {
		return nil, ErrAuthFailed
	}
	return pt, nil
}
