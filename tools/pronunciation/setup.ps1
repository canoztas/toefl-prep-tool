<#
  Creates tools/pronunciation/.venv and installs everything the assessor needs.
  Usage:  powershell -ExecutionPolicy Bypass -File setup.ps1 [-Cpu] [-TorchIndex <url>]
  -Cpu         install the CPU-only torch build (no NVIDIA GPU)
  -TorchIndex  PyTorch wheel index; default is CUDA 12.8, which RTX 50xx cards need
#>
param(
    [switch]$Cpu,
    [string]$TorchIndex = "https://download.pytorch.org/whl/cu128",
    [string]$TorchVersion = "2.11.0"
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$venv = Join-Path $here ".venv"
$py = Join-Path $venv "Scripts\python.exe"

if ($Cpu) { $TorchIndex = "https://download.pytorch.org/whl/cpu" }

if (-not (Test-Path $py)) {
    Write-Host "Creating venv at $venv"
    if (Get-Command py -ErrorAction SilentlyContinue) { & py -3.12 -m venv $venv }
    else { & python -m venv $venv }
    if ($LASTEXITCODE -ne 0) { throw "could not create the venv (Python 3.10-3.12 is required)" }
}

& $py -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed" }

Write-Host "Installing torch $TorchVersion from $TorchIndex"
& $py -m pip install "torch==$TorchVersion" "torchaudio==$TorchVersion" --index-url $TorchIndex
if ($LASTEXITCODE -ne 0) { throw "torch install failed" }

& $py -m pip install -r (Join-Path $here "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "requirements install failed" }

& $py (Join-Path $here "assess.py") --check
if ($LASTEXITCODE -ne 0) { throw "assess.py --check failed" }
Write-Host "Done. Models download on first run into $here\models"
