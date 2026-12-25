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

//go:embed 003_delivery_dedup.up.sql
var DeliveryDedupUpSQL string

//go:embed 003_delivery_dedup.down.sql
var DeliveryDedupDownSQL string

//go:embed 004_invite_short_codes.up.sql
var InviteShortCodesUpSQL string

//go:embed 004_invite_short_codes.down.sql
var InviteShortCodesDownSQL string

//go:embed 005_identity_handles.up.sql
var IdentityHandlesUpSQL string

//go:embed 005_identity_handles.down.sql
var IdentityHandlesDownSQL string
