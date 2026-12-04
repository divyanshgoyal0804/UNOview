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
# On-edge analytics model: YOLOX-s ONNX (Apache-2.0), official Megvii-BaseDetection/YOLOX release asset.
$YoloxUrl = 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx'
$YoloxSha256 = 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063'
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

# --- On-edge analytics: model (SHA-256 verified) and FFmpeg. Analytics switches itself off, with a log line, if either is missing.
$ModelDir = Join-Path $Root 'models'
$Model = Join-Path $ModelDir 'yolox_s.onnx'
New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
if (-not ((Test-Path $Model) -and ((Get-FileHash $Model -Algorithm SHA256).Hash.ToLower() -eq $YoloxSha256))) {
  Write-Host 'Downloading the YOLOX-s analytics model (~36 MB)...'
  $mtmp = [IO.Path]::GetTempFileName()
  try {
    Invoke-WebRequest $YoloxUrl -OutFile $mtmp
    if ((Get-FileHash $mtmp -Algorithm SHA256).Hash.ToLower() -ne $YoloxSha256) { throw 'checksum mismatch' }
    Move-Item -Force $mtmp $Model
  } catch {
    Write-Warning "Could not download/verify the analytics model ($($_.Exception.Message)); analytics will stay off. Expected SHA-256 $YoloxSha256"
  } finally {
    Remove-Item -Force $mtmp -ErrorAction SilentlyContinue
  }
}
# --- Workforce face recognition models from the OpenCV Zoo (YuNet: MIT, SFace: Apache-2.0), pinned commit and SHA-256.
# Optional: without them people are still counted but never identified. Set WORKFORCE_FACE_RECOGNITION=false to skip.
$Zoo = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models'
$FaceModels = @(
  @{ Path = 'face_detection_yunet/face_detection_yunet_2023mar.onnx'; Sha = '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' },
  @{ Path = 'face_recognition_sface/face_recognition_sface_2021dec.onnx'; Sha = '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79' }
)
if ($env:WORKFORCE_FACE_RECOGNITION -ne 'false') {
  foreach ($m in $FaceModels) {
    $dest = Join-Path $ModelDir (Split-Path $m.Path -Leaf)
    if ((Test-Path $dest) -and ((Get-FileHash $dest -Algorithm SHA256).Hash.ToLower() -eq $m.Sha)) { continue }
    Write-Host "Downloading $(Split-Path $m.Path -Leaf)..."
    $ftmp = [IO.Path]::GetTempFileName()
    try {
      Invoke-WebRequest "$Zoo/$($m.Path)" -OutFile $ftmp
      if ((Get-FileHash $ftmp -Algorithm SHA256).Hash.ToLower() -ne $m.Sha) { throw 'checksum mismatch' }
      Move-Item -Force $ftmp $dest
    } catch {
      Write-Warning "Could not download/verify a face model ($($_.Exception.Message)); face recognition will stay off."
    } finally {
      Remove-Item -Force $ftmp -ErrorAction SilentlyContinue
    }
  }
}
function Find-Ffmpeg {
  if ($env:FFMPEG_PATH -and (Test-Path $env:FFMPEG_PATH)) { return $env:FFMPEG_PATH }
  $cmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  # winget installs under the user profile and a fresh PATH is only visible to new shells
  $hit = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($hit) { return $hit.FullName }
  return $null
}
$Ffmpeg = Find-Ffmpeg
if (-not $Ffmpeg -and (Get-Command winget -ErrorAction SilentlyContinue)) {
  Write-Host 'Installing FFmpeg with winget (Gyan.FFmpeg)...'
  winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements
  $Ffmpeg = Find-Ffmpeg
}
if ($Ffmpeg) { $env:FFMPEG_PATH = $Ffmpeg; Write-Host "FFmpeg: $Ffmpeg" }
else { Write-Warning 'FFmpeg not found; on-edge analytics will stay off. Install it with: winget install Gyan.FFmpeg  (then run this script again) or set FFMPEG_PATH.' }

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

# Always build, so updated code is picked up after a git pull / new download.
Push-Location $Root
if (-not (Test-Path (Join-Path $Root 'node_modules'))) {
  Write-Host 'Installing dependencies...'
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
}
Write-Host 'Building the edge agent...'
npm run build -w '@unoview/device-sdk'
if ($LASTEXITCODE -ne 0) { throw 'device-sdk build failed' }
npm run build -w '@unoview/edge-agent'
if ($LASTEXITCODE -ne 0) { throw 'edge-agent build failed' }
Pop-Location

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
  # Keep the agent running: if it ever exits, start it again after a short pause (Ctrl+C to stop).
  while ($true) {
    node apps\edge-agent\dist\main.js
    Write-Warning "Edge agent exited (code $LASTEXITCODE). Restarting in 5 seconds..."
    Start-Sleep -Seconds 5
    if ($mtx.HasExited) {
      $mtx = Start-Process -FilePath $Bin -ArgumentList (Join-Path $Root 'infra\mediamtx\edge.yml') -PassThru -NoNewWindow
      Write-Host "MediaMTX restarted (pid $($mtx.Id))."
    }
  }
} finally {
  Pop-Location
  if (-not $mtx.HasExited) { Stop-Process -Id $mtx.Id -Force }
}
