package api

import "github.com/sahil-ahlawat/SEYRU/server/internal/attestation"

func (s *Server) SetAttestationVerifierForTest(v *attestation.Verifier) {
	s.verifier = v
}
