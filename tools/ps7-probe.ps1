# tools/ps7-probe.ps1 — 验证 PowerShell 7 的默认编码行为（UTF-8 无 BOM、读取不乱码）。
# 用法：& "$env:LOCALAPPDATA\Microsoft\WindowsApps\pwsh.exe" -NoProfile -File tools\ps7-probe.ps1
# 为什么单独成文件：PS 5.1 把 `-Command "…中文…"` 传给原生 exe 时会吃掉双引号（实测踩过）。

$PSVersionTable.PSVersion.ToString()
$PSVersionTable.PSEdition
"Encoding.Default => " + [System.Text.Encoding]::Default.WebName
"Console.Output   => " + [Console]::OutputEncoding.WebName

$line = '中文探针 abc'
$file = Join-Path $env:TEMP 'enc-probe-ps7.txt'
[System.IO.File]::WriteAllText($file, $line, (New-Object System.Text.UTF8Encoding($false)))

$bytes = [System.IO.File]::ReadAllBytes($file)
"first3 => " + (($bytes[0..2] | ForEach-Object { $_.ToString('x2') }) -join ' ')
$readBack = Get-Content $file -Raw
"read   => " + $readBack
"match  => " + ($readBack.Trim() -eq $line)

# BOM 对照：PS7 的 Set-Content -Encoding utf8 不加 BOM
Set-Content -LiteralPath $file -Value $line -Encoding utf8
$b2 = [System.IO.File]::ReadAllBytes($file)
"Set-Content utf8 first3 => " + (($b2[0..2] | ForEach-Object { $_.ToString('x2') }) -join ' ')
