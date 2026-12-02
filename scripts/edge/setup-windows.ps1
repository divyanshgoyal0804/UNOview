<#
UNOview edge machine setup for Windows (native processes, no Docker).

  $env:CENTRAL_URL = 'wss://vms.example.com/api/edge/connect'
  $env:EDGE_TOKEN  = '<agentId>.<secret>'
  powershell -ExecutionPolicy Bypass -File scripts\edge\setup-windows.ps1

Downloads a pinned MediaMTX release, writes .env.edge (random internal MediaMTX password),
then starts MediaMTX and the edge agent. Run from a checked-out repository with Node.js >= 20.6.
Windows Defender Firewall will prompt for mediamtx.exe: allow it on private (and public if needed) networks
so browsers can reach WebRTC ICE on UDP/TCP 8189. No secrets are stored in this script.
#>
$ErrorActionPreference = 'Stop'

$MediaMtxVersion = '1.21.4'   # keep in sync with docker-compose.yml
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Dir = if ($env:EDGE_HOME) { $env:EDGE_HOME } else { Join-Path $Root '.edge' }
$EnvFile = Join-Path $Root '.env.edge'

if (-not [Environment]::Is64BitOperatingSystem) { throw 'A 64-bit Windows is required' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js >= 20.6 is required' }

$central = $env:CENTRAL_URL
if (-not $central) { $central = Read-Host 'Central URL (wss://.../api/edge/connect)' }
$token = $env:EDGE_TOKEN
if (-not $token) {
  $sec = Read-Host 'Edge token (<agentId>.<secret>)' -AsSecureString
  $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}

New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Bin = Join-Path $Dir 'mediamtx.exe'
if (-not (Test-Path $Bin)) {
  # MediaMTX publishes windows_amd64 only; ARM64 Windows runs it under emulation.
  $archive = "mediamtx_v${MediaMtxVersion}_windows_amd64.zip"
  $base = "https://github.com/bluenviron/mediamtx/releases/download/v${MediaMtxVersion}"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading MediaMTX v$MediaMtxVersion..."
    Invoke-WebRequest "$base/$archive" -OutFile (Join-Path $tmp $archive)
    try {
      Invoke-WebRequest "$base/checksums.sha256" -OutFile (Join-Path $tmp 'checksums.sha256')
      $line = Get-Content (Join-Path $tmp 'checksums.sha256') | Where-Object { $_ -match [regex]::Escape($archive) } | Select-Object -First 1
      $want = ($line -split '\s+')[0].ToLower()
      $got = (Get-FileHash (Join-Path $tmp $archive) -Algorithm SHA256).Hash.ToLower()
      if ($want -ne $got) { throw 'MediaMTX checksum mismatch' }
    } catch [System.Net.WebException] {
      Write-Warning 'checksums.sha256 not available; skipping verification'
    }
    Expand-Archive (Join-Path $tmp $archive) -DestinationPath $tmp -Force
    Copy-Item (Join-Path $tmp 'mediamtx.exe') $Bin
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

if (-not (Test-Path $EnvFile)) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pass = ([Convert]::ToBase64String($bytes)) -replace '[/+=]', ''
  @(
    "CENTRAL_URL=$central",
    "EDGE_TOKEN=$token",
    'EDGE_MEDIA_HOST=127.0.0.1',
    'RTSP_PROXY_LISTEN_HOST=127.0.0.1',
    'EDGE_MEDIAMTX_API_URL=http://127.0.0.1:9997',
    'EDGE_MEDIAMTX_WEBRTC_URL=http://127.0.0.1:8889',
    'EDGE_MEDIAMTX_USER=unoview',
    "EDGE_MEDIAMTX_PASS=$pass",
    '# MTX_WEBRTCADDITIONALHOSTS=   # public/LAN IP browsers use for WebRTC ICE (optional)'
  ) | Set-Content -Encoding ascii $EnvFile
  # Restrict the file to the current user.
  icacls $EnvFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
  Write-Host "Wrote $EnvFile"
} else {
  Write-Host "Using existing $EnvFile"
}

if (-not (Test-Path (Join-Path $Root 'apps\edge-agent\dist\main.js'))) {
  Write-Host 'Building the edge agent...'
  Push-Location $Root
  npm ci; npm run build -w '@unoview/device-sdk'; npm run build -w '@unoview/edge-agent'
  Pop-Location
}

# Load .env.edge into this process (inherited by both children).
Get-Content $EnvFile | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2
  [Environment]::SetEnvironmentVariable($k, $v, 'Process')
}
$env:MTX_AUTHINTERNALUSERS_0_USER = $env:EDGE_MEDIAMTX_USER
$env:MTX_AUTHINTERNALUSERS_0_PASS = $env:EDGE_MEDIAMTX_PASS

$mtx = Start-Process -FilePath $Bin -ArgumentList (Join-Path $Root 'infra\mediamtx\edge.yml') -PassThru -NoNewWindow
Write-Host "MediaMTX started (pid $($mtx.Id)). Allow the firewall prompt for UDP/TCP 8189. Starting the edge agent..."
try {
  Push-Location $Root
  node apps\edge-agent\dist\main.js
} finally {
  Pop-Location
  if (-not $mtx.HasExited) { Stop-Process -Id $mtx.Id -Force }
}
