# Install the Cloud Voice worker natively on Windows: no WSL, no Docker.
#
#   powershell -ExecutionPolicy Bypass -File scripts\native-install.ps1 -Root D:\CloudVoice
#
# Fetches a pinned uv into <Root>\bin, lets uv provide Python, then hands over to
# worker\native\install.py. Engines, models, caches and data all live under Root.
param(
    [Parameter(Mandatory = $true)][string]$Root,
    [string]$Engines = "",
    [string]$Cuda = "auto"
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$UvVersion = "0.13.14"
$RepoDir = Split-Path -Parent $PSScriptRoot
New-Item -ItemType Directory -Force -Path (Join-Path $Root "bin") | Out-Null
$Root = (Resolve-Path $Root).Path
$Uv = Join-Path $Root "bin\uv.exe"

$current = ""
if (Test-Path $Uv) { $current = ((& $Uv --version) -split " ")[1] }
if ($current -ne $UvVersion) {
    Write-Output "Fetching uv $UvVersion..."
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("cloud-voice-uv-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $zip = Join-Path $tmp "uv.zip"
    $url = "https://github.com/astral-sh/uv/releases/download/$UvVersion/uv-x86_64-pc-windows-msvc.zip"
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip; break }
        catch { if ($attempt -eq 4) { throw }; Start-Sleep -Seconds (3 * $attempt) }
    }
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    Copy-Item -Force (Get-ChildItem -Path $tmp -Recurse -Filter uv.exe | Select-Object -First 1).FullName $Uv
    Remove-Item -Recurse -Force $tmp
}

# Drop any preset uv variables so everything stays inside the root.
Get-ChildItem Env: | Where-Object { $_.Name -like "UV_*" } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$env:UV_CACHE_DIR = Join-Path $Root "cache\uv"
$env:UV_PYTHON_INSTALL_DIR = Join-Path $Root "python"
$env:UV_PYTHON_PREFERENCE = "only-managed"
$env:UV_NO_PROGRESS = "1"
$env:UV_PYTHON_INSTALL_BIN = "0"
$env:PYTHONUTF8 = "1"
$arguments = @("run", "--no-project", "--python", "3.12", (Join-Path $RepoDir "worker\native\install.py"),
    "--root", $Root, "--uv", $Uv, "--cuda", $Cuda)
if ($Engines) { $arguments += @("--engines", $Engines) }
& $Uv @arguments
exit $LASTEXITCODE
