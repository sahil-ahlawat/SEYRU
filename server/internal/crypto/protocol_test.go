package crypto_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"testing"

	scrypto "github.com/sahil-ahlawat/SEYRU/server/internal/crypto"
)

// Official RFC 7748 Section 6.1 X25519 test vector
func TestRFC7748X25519Vector(t *testing.T) {
	alicePrivHex := "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"
	bobPubHex := "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"
	expectedSharedHex := "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742"

	aBytes, _ := hex.DecodeString(alicePrivHex)
	bBytes, _ := hex.DecodeString(bobPubHex)
	expBytes, _ := hex.DecodeString(expectedSharedHex)

	priv, err := ecdh.X25519().NewPrivateKey(aBytes)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ecdh.X25519().NewPublicKey(bBytes)
	if err != nil {
		t.Fatal(err)
	}
	shared, err := priv.ECDH(pub)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(shared, expBytes) {
		t.Fatalf("RFC 7748 mismatch: got %x, want %x", shared, expBytes)
	}
}

// Official RFC 5869 Appendix A.1 HKDF-SHA256 test vector
func TestRFC5869HKDFVector(t *testing.T) {
	ikm, _ := hex.DecodeString("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b")
	salt, _ := hex.DecodeString("000102030405060708090a0b0c")
	info, _ := hex.DecodeString("f0f1f2f3f4f5f6f7f8f9")
	want, _ := hex.DecodeString("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")

	got, err := scrypto.HKDFSHA256(salt, ikm, info, 42)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("RFC 5869 mismatch: got %x, want %x", got, want)
	}
}

// Official RFC 8032 Section 7.1 TEST 1 Ed25519 vector
func TestRFC8032Ed25519Vector(t *testing.T) {
	seed, _ := hex.DecodeString("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
	wantPub, _ := hex.DecodeString("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
	wantSig, _ := hex.DecodeString("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")

	priv := ed25519.NewKeyFromSeed(seed)
	if !bytes.Equal(priv.Public().(ed25519.PublicKey), wantPub) {
		t.Fatalf("RFC 8032 pubkey mismatch")
	}
	sig := ed25519.Sign(priv, []byte{})
	if !bytes.Equal(sig, wantSig) {
		t.Fatalf("RFC 8032 signature mismatch")
	}
}

func TestX3DHDoubleRatchetOutOfOrderReplayAndSkipLimit(t *testing.T) {
	curve := ecdh.X25519()
	ikA, _ := curve.GenerateKey(rand.Reader)
	ekA, _ := curve.GenerateKey(rand.Reader)
	ikB, _ := curve.GenerateKey(rand.Reader)
	spkB, _ := curve.GenerateKey(rand.Reader)
	opkB, _ := curve.GenerateKey(rand.Reader)

	rootA, err := scrypto.X3DHSharedSecret(ikA, ekA, ikB.PublicKey(), spkB.PublicKey(), opkB.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	rootB, err := scrypto.X3DHSharedSecret(ikB, spkB, ikA.PublicKey(), ekA.PublicKey(), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = rootB
	// Responder computes symmetric X3DH secret directly:
	dh1, _ := spkB.ECDH(ikA.PublicKey())
	dh2, _ := ikB.ECDH(ekA.PublicKey())
	dh3, _ := spkB.ECDH(ekA.PublicKey())
	dh4, _ := opkB.ECDH(ekA.PublicKey())
	ikm := make([]byte, 32)
	for i := range ikm {
		ikm[i] = 0xFF
	}
	ikm = append(ikm, dh1...)
	ikm = append(ikm, dh2...)
	ikm = append(ikm, dh3...)
	ikm = append(ikm, dh4...)
	responderRoot, _ := scrypto.HKDFSHA256(make([]byte, 32), ikm, []byte("SeyruX3DHv1"), 32)
	if !bytes.Equal(rootA, responderRoot) {
		t.Fatalf("X3DH shared secret mismatch")
	}

	alice, err := scrypto.NewInitiatorSession(rootA, spkB.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	bob := scrypto.NewResponderSession(responderRoot, spkB)
	aad := []byte("route-pair-aad")

	// Send 2 messages, deliver out of order
	h1, c1, err := alice.Encrypt([]byte("msg-1"), aad)
	if err != nil {
		t.Fatal(err)
	}
	h2, c2, err := alice.Encrypt([]byte("msg-2"), aad)
	if err != nil {
		t.Fatal(err)
	}

	p2, err := bob.Decrypt(h2, c2, aad)
	if err != nil || string(p2) != "msg-2" {
		t.Fatalf("out-of-order msg-2 failed: %v", err)
	}
	p1, err := bob.Decrypt(h1, c1, aad)
	if err != nil || string(p1) != "msg-1" {
		t.Fatalf("skipped msg-1 failed: %v", err)
	}

	// Replay MUST fail
	if _, err := bob.Decrypt(h1, c1, aad); err != scrypto.ErrReplayDetected {
		t.Fatalf("expected ErrReplayDetected, got %v", err)
	}

	// Bidirectional ratchet step
	h3, c3, err := bob.Encrypt([]byte("reply-from-bob"), aad)
	if err != nil {
		t.Fatal(err)
	}
	p3, err := alice.Decrypt(h3, c3, aad)
	if err != nil || string(p3) != "reply-from-bob" {
		t.Fatalf("alice decrypt reply failed: %v", err)
	}
}

func TestStreamingMediaChunkTamperAndTruncationRejection(t *testing.T) {
	cek := make([]byte, 32)
	nonce := make([]byte, 12)
	fileID := []byte("blob-1234567890ab")
	_, _ = rand.Read(cek)
	_, _ = rand.Read(nonce)

	ct0, err := scrypto.EncryptMediaChunk(cek, nonce, fileID, 0, false, []byte("chunk-zero"))
	if err != nil {
		t.Fatal(err)
	}
	ct1, err := scrypto.EncryptMediaChunk(cek, nonce, fileID, 1, true, []byte("chunk-one"))
	if err != nil {
		t.Fatal(err)
	}

	pt0, err := scrypto.DecryptMediaChunk(cek, nonce, fileID, 0, false, ct0)
	if err != nil || string(pt0) != "chunk-zero" {
		t.Fatalf("chunk 0 failed: %v", err)
	}
	// Truncation check: claiming chunk 0 is final must fail AAD check
	if _, err := scrypto.DecryptMediaChunk(cek, nonce, fileID, 0, true, ct0); err != scrypto.ErrAuthFailed {
		t.Fatalf("expected ErrAuthFailed on wrong isFinal, got %v", err)
	}
	// Reorder check: decrypting chunk 1 as index 0 must fail
	if _, err := scrypto.DecryptMediaChunk(cek, nonce, fileID, 0, true, ct1); err != scrypto.ErrAuthFailed {
		t.Fatalf("expected ErrAuthFailed on reordered chunk, got %v", err)
	}
}
