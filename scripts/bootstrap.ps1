# Seyru Bootstrap (Windows PowerShell)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

Write-Host "=== Seyru Bootstrap (Windows PowerShell) ==="
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js >= 20 required" }
if (-not (Get-Command go -ErrorAction SilentlyContinue)) { throw "Go 1.24+ required" }
if (-not (Get-Command py -ErrorAction SilentlyContinue)) { throw "Python 3.10+ required" }

Write-Host "[1/3] Installing mobile dependencies..."
npm --prefix mobile install --no-audit --no-fund

Write-Host "[2/3] Building Go server binary..."
New-Item -ItemType Directory -Force -Path "server/bin", "server/data/blobs" | Out-Null
$env:GOTOOLCHAIN = "local"
go -C server build -o bin/seyru-server.exe ./cmd/seyru-server

Write-Host "[3/3] Creating local dev environment if missing..."
if (-not (Test-Path "infra/.env")) {
    Copy-Item "infra/.env.example" "infra/.env"
    Write-Host "Created infra/.env from example (replace dummy keys before public use)."
}

Write-Host "Bootstrap complete."
