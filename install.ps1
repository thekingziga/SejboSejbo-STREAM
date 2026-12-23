# Installs SEJBOSEJBO.TV on Windows without Docker. Run in PowerShell:
#   powershell -ExecutionPolicy Bypass -File install.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$MediaMtx = "1.23.0"
$MediaMtxHash = "4bd2a2d5347c9644faa1479aacfb6bd7d376870f4b27a60de829ac8d3c5a1534"

function Update-SessionPath {
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

function Install-Program($Command, $Id) {
  if (Get-Command $Command -ErrorAction SilentlyContinue) { return }
  Write-Host "Installing $Id"
  winget install --id $Id --exact --accept-source-agreements --accept-package-agreements
  Update-SessionPath
  if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) { throw "$Command was not found after installing $Id. Open a new PowerShell window and run this again." }
}

function New-Secret($Length) {
  $chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
  $bytes = New-Object byte[] $Length
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

Install-Program "node" "OpenJS.NodeJS.LTS"
Install-Program "ffmpeg" "Gyan.FFmpeg"
$version = [version](node -p "process.versions.node")
if ($version -lt [version]"22.9.0") { throw "Node.js $version is too old, 22.9 or newer is needed. Update it and run this again." }

if (-not (Test-Path "bin\mediamtx.exe")) {
  Write-Host "Downloading MediaMTX $MediaMtx (receives OBS)"
  $zip = Join-Path $env:TEMP "mediamtx-$MediaMtx.zip"
  $ProgressPreference = "SilentlyContinue"
  Invoke-WebRequest -UseBasicParsing "https://github.com/bluenviron/mediamtx/releases/download/v$MediaMtx/mediamtx_v${MediaMtx}_windows_amd64.zip" -OutFile $zip
  if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $MediaMtxHash) { Remove-Item $zip; throw "The MediaMTX download is damaged. Run this again." }
  Expand-Archive $zip -DestinationPath "bin" -Force
  Remove-Item $zip
}

npm.cmd ci --omit=dev --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { throw "npm failed" }

if (-not (Test-Path ".env")) {
  $password = New-Secret 16
  $lines = Get-Content ".env.example" -Encoding UTF8 | ForEach-Object {
    if ($_ -like "ADMIN_PASSWORD=*") { "ADMIN_PASSWORD=$password" }
    elseif ($_ -like "SESSION_SECRET=*") { "SESSION_SECRET=$(New-Secret 48)" }
    else { $_ }
  }
  # Node reads a byte order mark as part of the first name, so write the file without one
  [IO.File]::WriteAllLines((Join-Path $PSScriptRoot ".env"), [string[]]$lines)
  Write-Host "Created .env. Log in as admin with password $password"
}

Set-Content "start.cmd" -Encoding ASCII -Value "@echo off`r`ncd /d `"%~dp0`"`r`nnpm start`r`npause"
Write-Host ""
Write-Host "Done. Double-click start.cmd, then open http://localhost:3030"
Write-Host "The admin page shows whether your graphics card is used."
