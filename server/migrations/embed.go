package migrations

import _ "embed"

//go:embed 001_initial.up.sql
var InitialUpSQL string

//go:embed 001_initial.down.sql
var InitialDownSQL string

//go:embed 002_calls_and_attestation.up.sql
var CallsAndAttestationUpSQL string

//go:embed 002_calls_and_attestation.down.sql
var CallsAndAttestationDownSQL string
