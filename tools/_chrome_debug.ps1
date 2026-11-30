# tools/_chrome_debug.ps1 - relaunch Chrome on the REAL profile with a debug port (ASCII only).
# Why: the TeleAI console session lives in that profile; v20 cookies cannot be read any other way,
# and we drive the console UI instead of decrypting cookies.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\_chrome_debug.ps1 -Port 9377 -Url https://console.teleai.com.cn/

param(
    [int]$Port = 9377,
    [string]$Url = "https://console.teleai.com.cn/"
)

$chrome = @(
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chrome) { Write-Host "[x] chrome not found"; exit 2 }

Get-Process chrome -ErrorAction SilentlyContinue | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
Start-Sleep -Seconds 2
Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2

$ud = Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data"
Start-Process -FilePath $chrome -ArgumentList @(
    "--user-data-dir=$ud",
    "--remote-debugging-port=$Port",
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--profile-directory=Default",
    $Url
) | Out-Null

for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 700
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/version" -UseBasicParsing -TimeoutSec 3
        if ($r.StatusCode -eq 200) { Write-Host "[ok] cdp ready on $Port"; exit 0 }
    } catch { }
}
Write-Host "[x] cdp never answered on $Port"
exit 1
