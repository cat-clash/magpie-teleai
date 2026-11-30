# tools/setup-teleai.ps1 - one-shot: import TeleAI open-platform API key(s),
# switch the provider on, then run the integration check over every model of
# both providers of this plugin.
#
# ASCII-only on purpose (PS 5.1 reads .ps1 as ANSI; Chinese here would corrupt).
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\setup-teleai.ps1 -KeyFile C:\path\keys.txt
#
# keys.txt: one API key per line. "label<TAB>key" also works.

param(
    [Parameter(Mandatory = $true)][string]$KeyFile,
    [string]$Python = "C:\Users\c\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe"
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here

if (-not (Test-Path -LiteralPath $KeyFile)) {
    Write-Host "[x] key file not found: $KeyFile"
    exit 2
}

# Strip a UTF-8 BOM if the file was saved by Notepad; keep line structure.
$bytes = [System.IO.File]::ReadAllBytes($KeyFile)
if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
    $tmp = Join-Path $env:TEMP 'teleai-keys-nobom.txt'
    [System.IO.File]::WriteAllBytes($tmp, $bytes[3..($bytes.Length - 1)])
    $KeyFile = $tmp
    Write-Host "[i] stripped UTF-8 BOM"
}

$lines = [System.IO.File]::ReadAllLines($KeyFile, [System.Text.UTF8Encoding]::new($false)) | Where-Object { $_.Trim() -ne '' }
Write-Host "[i] keys in file: $($lines.Count)"

Write-Host "`n=== 1/3 import keys -> teleai ==="
magpie accounts import teleai $KeyFile --yes
$importRc = $LASTEXITCODE
Write-Host "import rc=$importRc"
if ($importRc -ne 0) {
    Write-Host "[x] import failed; provider not switched on. Fix the key and rerun."
    exit 1
}

Write-Host "`n=== 2/3 switch provider on ==="
magpie provider on teleai
Write-Host "provider on rc=$LASTEXITCODE"
magpie providers 2>&1 | Select-String -Pattern 'teleai|TeleAI'
magpie provider models teleai 2>&1 | Select-Object -First 12

Write-Host "`n=== 3/3 integration check (both providers, every model) ==="
Push-Location $repo
& $Python (Join-Path $here 'integrate-check.py')
$checkRc = $LASTEXITCODE
Pop-Location

Write-Host "`n--- summary ---"
Write-Host "import rc=$importRc  check rc=$checkRc"
exit $checkRc
