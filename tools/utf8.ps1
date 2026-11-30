# tools/utf8.ps1 — 在 Windows PowerShell 5.1 里安全读写 UTF-8（无 BOM）。
#
# 为什么需要它（2026-12-01 实测）：
#   本机 `pwsh` 实际解析到 powershell.exe 5.1，ACP=936(gb2312)，于是
#     $t = Get-Content x.mjs -Raw              # ← 按 GBK 读 UTF-8，中文变「涓枃」
#     $t -replace 'a','b' | Set-Content x.mjs  # ← 再写回：mojibake + ef bb bf(BOM)
#   Node 的 ESM 解析器见 BOM 直接报 Invalid or unexpected token。
#
# 正确姿势（本文件提供）：
#   . .\tools\utf8.ps1
#   $t = Read-Utf8 .\x.mjs
#   Write-Utf8NoBom .\x.mjs ($t -replace 'a','b')
#   Test-Encoding .            # 等价于 node tools/check-encoding.mjs .
#
# 铁律：5.1 里**任何**改文本文件的操作都要走这两个函数；
#       或者干脆用 edit / write 工具，别让 PowerShell 碰文本内容。

$ErrorActionPreference = 'Stop'

function Read-Utf8 {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true, Position = 0)][string]$Path)

    $resolved = (Resolve-Path -LiteralPath $Path).Path
    $text = [System.IO.File]::ReadAllText($resolved, (New-Object System.Text.UTF8Encoding($false)))
    if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
    return $text
}

function Write-Utf8NoBom {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true, Position = 0)][string]$Path,
        [Parameter(Mandatory = $true, Position = 1)][AllowEmptyString()][string]$Text
    )

    $resolved = [System.IO.Path]::GetFullPath($Path)
    $dir = [System.IO.Path]::GetDirectoryName($resolved)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($resolved, $Text, (New-Object System.Text.UTF8Encoding($false)))
    return $resolved
}

function Test-Encoding {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Path = '.')

    $node = $env:MAGPIE_NODE
    if (-not $node) {
        foreach ($candidate in @('D:\AutoClaw2\resources\vendor\node\node.exe', 'node')) {
            if ($candidate -eq 'node' -or (Test-Path -LiteralPath $candidate)) { $node = $candidate; break }
        }
    }
    $script = Join-Path $PSScriptRoot 'check-encoding.mjs'
    & $node $script $Path
    return $LASTEXITCODE
}

Export-ModuleMember -Function Read-Utf8, Write-Utf8NoBom, Test-Encoding
