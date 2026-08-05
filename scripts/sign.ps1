$ErrorActionPreference = "Stop"

$project = Split-Path -Parent $PSScriptRoot
$certDir = Join-Path $project "build\certs"
$pfx = Join-Path $certDir "tubegrab.pfx"
$pwFile = Join-Path $certDir "password.txt"

if (-not (Test-Path $pfx)) { throw "Certificate not found: $pfx. Run scripts\make-cert.ps1 first." }
if (-not (Test-Path $pwFile)) { throw "Password file not found: $pwFile" }

$env:CSC_LINK = $pfx
$env:CSC_KEY_PASSWORD = (Get-Content $pwFile -Raw).Trim()

Write-Output "Signing with $pfx"
Push-Location $project
npx electron-builder --win
Pop-Location
Remove-Item Env:\CSC_LINK -ErrorAction SilentlyContinue
Remove-Item Env:\CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
