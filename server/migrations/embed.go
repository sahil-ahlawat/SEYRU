package migrations

import _ "embed"

//go:embed 001_initial.up.sql
var InitialUpSQL string

//go:embed 001_initial.down.sql
var InitialDownSQL string
