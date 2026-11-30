
---

## 🟡 陷阱 #20：本机 `pwsh` 实际是 PowerShell 5.1（ACP=936），`Get-Content | Set-Content` 会把 UTF-8 写成 mojibake + BOM

### 现象

用 `Get-Content x.mjs -Raw` 读一个 UTF-8 文件、改完再 `Set-Content x.mjs -Encoding utf8` 写回：

- 中文变成 `涓枃鎺㈤拡` 一类乱码（GBK 误读 UTF-8 的典型形态）；
- 文件头多出 `ef bb bf`（BOM）；
- Node 的 ESM 解析器直接抛 `SyntaxError: Invalid or unexpected token`，测试文件整体跑不起来。

2026-12-01 实测中，两个测试文件就这样被写坏过一次（已用 `edit`/`write` 重写修复）。

### 实测证据（2026-12-01，本机）

```
PSVersionTable.PSVersion   = 5.1.22621.4391  (Desktop, PSHOME=System32\WindowsPowerShell\v1.0)
Get-Command pwsh           -> 无（工具名叫 pwsh，实际跑的是 powershell.exe 5.1）
[Console]::OutputEncoding  = utf-8
[Console]::InputEncoding   = gb2312 ; [Encoding]::Default = gb2312 ; chcp = 936
探针：UTF-8 写入「中文探针 abc」→ Get-Content -Raw 读出「涓枃鎺㈤拡 abc」
写回后 first3 = ef bb bf（BOM）→ node --test 报 Invalid or unexpected token
```

### 根因

1. 工具名是 `pwsh`，但 PATH 里没有 PowerShell 7，落到 5.1；
2. PS 5.1 的 `Get-Content` / `Set-Content` 默认按 **ANSI 代码页（本机 936/GBK）** 处理无 BOM 文件；
3. PS 5.1 的 `-Encoding utf8` 是**带 BOM**（PS7 才是无 BOM），于是一次操作双重损坏。

### 修复

- **治本**：装 PowerShell 7（`winget install --id Microsoft.PowerShell`），让 `pwsh` 真解析到 7。
- **不装也能干活**：改文本一律用 `edit` / `write` 工具；非要用 PowerShell，就走
  `magpie-teleai\tools\utf8.ps1` 的 `Read-Utf8` / `Write-Utf8NoBom`（内部是 .NET 显式 UTF-8 无 BOM）。
- **禁止**：`Set-Content -Encoding utf8`、`-replace ... | Set-Content` 管线、中文走命令行参数（`InputEncoding=gb2312`）。

### 复发检测

```powershell
$node = 'D:\AutoClaw2\resources\vendor\node\node.exe'
& $node 'magpie-teleai\tools\check-encoding.mjs' .
# 期望：无 [bom] / [invalid-utf8] / [mojibake]；报了就是又被 PS 5.1 写坏
```

> 已知误报：`KNOWN_ISSUES.md` 自己就在讨论 U+FFFD 替换字符，该行不算损坏；
> `google-registrar\_chrome_profile\**` 是第三方扩展文件，带 BOM 属正常。
