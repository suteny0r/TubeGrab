$ErrorActionPreference = "Stop"

$project = Split-Path -Parent $PSScriptRoot
$certDir = Join-Path $project "build\certs"
New-Item -ItemType Directory -Force -Path $certDir | Out-Null

$pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
$secure = ConvertTo-SecureString -String $pw -Force -AsPlainText

$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject "CN=TubeGrab by suteny0r, O=suteny0r" `
  -CertStoreLocation Cert:\CurrentUser\My `
  -NotAfter (Get-Date).AddYears(3)

$pfx = Join-Path $certDir "tubegrab.pfx"
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $secure -Force | Out-Null
Set-Content -Path (Join-Path $certDir "password.txt") -Value $pw -Encoding Ascii

Write-Output "Certificate created: $pfx"
Write-Output "Thumbprint: $($cert.Thumbprint)"
Write-Output "Expires: $($cert.NotAfter)"
