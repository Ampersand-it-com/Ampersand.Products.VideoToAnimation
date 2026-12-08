# One-time setup on Windows: Python environments, Blender, the hand model, the web UI and a localhost certificate.
# Needs: Python 3.10 (the "py" launcher), Node.js 18+, ffmpeg on PATH, an NVIDIA GPU with a CUDA 12.x driver.
# The GVHMR weights and SMPL-X are licensed downloads: see README.md, "Weights".
#
#   powershell -ExecutionPolicy Bypass -File setup.ps1
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
Set-Location $Root

function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Need($cmd, $hint) { if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd not found: $hint" } }

Need py     "install Python 3.10 from python.org (with the py launcher)"
Need node   "install Node.js 18+ from nodejs.org"
Need ffmpeg "install ffmpeg and put it on PATH (winget install Gyan.FFmpeg)"
& py -3.10 -c "import sys" 2>$null
if ($LASTEXITCODE -ne 0) { throw "Python 3.10 not found: install it from python.org" }

Step "Main environment (.venv): torch 2.3 + CUDA 12.1, GVHMR"
if (-not (Test-Path .venv)) { & py -3.10 -m venv .venv }
$py = Join-Path $Root ".venv\Scripts\python.exe"
& $py -m pip install --upgrade pip setuptools wheel
& $py -m pip install -r requirements-win.txt
& $py -m pip install --no-build-isolation chumpy
& $py -m pip install -e .
# pytorch3d does not build on Windows: a pure-torch subset of it lives in third-party/pytorch3d_lite.
Set-Content -Encoding ascii .venv\Lib\site-packages\pytorch3d_lite.pth "../../../third-party/pytorch3d_lite"

Step "Hands environment (.venv-hands): MediaPipe"
if (-not (Test-Path .venv-hands)) { & py -3.10 -m venv .venv-hands }
& .venv-hands\Scripts\python.exe -m pip install --upgrade pip
& .venv-hands\Scripts\python.exe -m pip install mediapipe==1.3.0

Step "Hand model"
$hand = "inputs\checkpoints\mediapipe\hand_landmarker.task"
if (-not (Test-Path $hand)) {
  New-Item -ItemType Directory -Force (Split-Path $hand) | Out-Null
  Invoke-WebRequest "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task" -OutFile $hand
}

Step "Portable Blender 4.2 LTS (FBX export)"
if (-not (Test-Path Blender\blender.exe)) {
  $zip = Join-Path $env:TEMP "blender-4.2.23-windows-x64.zip"
  Invoke-WebRequest "https://download.blender.org/release/Blender4.2/blender-4.2.23-windows-x64.zip" -OutFile $zip
  Expand-Archive $zip -DestinationPath $Root -Force
  Rename-Item (Join-Path $Root "blender-4.2.23-windows-x64") "Blender"
  Remove-Item $zip
}

Step "Web UI (three.js)"
Push-Location web; npm install; Pop-Location

Step "Localhost HTTPS certificate (web\certs)"
if (-not (Test-Path web\certs\localhost.pfx)) {
  New-Item -ItemType Directory -Force web\certs | Out-Null
  $cert = New-SelfSignedCertificate -Subject "CN=localhost" -CertStoreLocation Cert:\CurrentUser\My `
    -KeyExportPolicy Exportable -NotAfter (Get-Date).AddYears(5) `
    -TextExtension @("2.5.29.17={text}DNS=localhost&IPAddress=127.0.0.1&IPAddress=::1", "2.5.29.19={text}CA=false")
  $pass = [guid]::NewGuid().ToString("N")
  Export-PfxCertificate -Cert $cert -FilePath web\certs\localhost.pfx -Password (ConvertTo-SecureString $pass -AsPlainText -Force) | Out-Null
  Export-Certificate -Cert $cert -FilePath web\certs\localhost.cer | Out-Null
  Set-Content -Encoding ascii web\certs\localhost.pass $pass
  Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)"
  Write-Host "To stop the browser warning, trust it once:"
  Write-Host "  Import-Certificate -FilePath `"$Root\web\certs\localhost.cer`" -CertStoreLocation Cert:\CurrentUser\Root"
}

Step "Weights"
& $py tools\video2fbx\place_downloads.py
Write-Host "`nIf anything is MISSING, download it (README.md, 'Weights') into the 'downloads' folder and run:"
Write-Host "  .venv\Scripts\python.exe tools\video2fbx\place_downloads.py"
Write-Host "Then start web-ui.bat."
