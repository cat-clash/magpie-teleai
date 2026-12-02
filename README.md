# magpie-teleai

天翼AI / TeleAI 的 magpie 插件：**一个 provider、一张卡、两条线、10 个模型**，共用同一套「防限流」出站设施。

| 线路 | 凭据 | 上游 | 模型 |
|---|---|---|---|
| 开放平台 | API Key（console 创建） | `https://api-maas.teleai.com.cn/v1` | `telechat3-438b-a24b` / `xing4.0-29b-a4b` / `xing4.0-29b-intent` / `xing4.1-preview` / `xing-vl2.0`（视觉） |
| 网页版 | 浏览器登录 / 粘贴 token | `https://agent.teleai.com.cn/superCowork/sapi/api/v1` | `chat-pro` / `chat-flagship` / `chat-flash` / `chat-lite` / `chat-nano` |

**分流规则**：模型名 `chat-*` 走网页版（两步 HMAC 签名），其余走开放平台。一个 provider（`teleai`）里同时挂两套登录方式，所以 GUI 只有一张卡；网页 token 另存本机 store，宿主选中的是 Key 账号时 `chat-*` 仍能拿到 token。

```
magpie plugin add github:cat-clash/magpie-teleai
magpie provider on teleai
magpie plugin login teleai            # 方式一：粘贴开放平台 Key
magpie plugin login teleai 2          # 方式二：浏览器登录（网页版）
magpie plugin login teleai 3          # 方式三：粘贴 operationToken
```

> v0.3.0 起合并成单 provider：早先的 `teleagent-web` provider 不再存在，模型的 provider 前缀统一为 `teleai/`。
> 装完 provider 可能被写成 `off: true`（magpie 插件重载/进程重启都会），记得 `magpie provider on <id>`。
> 登录态与积分存 `~/.local/share/magpie-teleai/accounts.json`，**不碰** `~/.config/magpie`。

## 防限流出站闸（两条线共用，全部可配）

### 首字延迟：默认压一档思考（`defaultEffort`）

天翼这 10 个模型默认都先吐 `reasoning_content`，所以「很久不出字」多数不是插件慢，
是**上游在思考**。实测（2026-12-02，经网关流式）加上 `reasoning_effort: low` 后：

| 模型 | 默认首字 | 加 low 后 | 备注 |
|---|---|---|---|
| chat-lite | 2602ms | **1278ms** | |
| chat-pro | 默认只有 reasoning | **1315ms 出正文** | 96 token 内原来无 content |
| chat-flagship | 默认只有 reasoning | **1079ms 出正文** | |
| xing-vl2.0（开放平台） | 12467ms（冷启动） | **486ms** | |

所以插件默认给**没指定思考档**的请求补 `reasoning_effort: low`：

```powershell
# 关掉这个行为（想保持上游默认档）
magpie plugin options <插件spec> '{"defaultEffort":"off"}'
# 或用更深的档
magpie plugin options <插件spec> '{"defaultEffort":"high"}'
```

客户端自己指定了 `reasoning_effort` / `thinking` / `enable_thinking` 时**一律不覆盖**。

另外 `medium` 不再被改写成 `high`（旧行为，实测把首字延迟放大一倍且容易只出 reasoning）。

请求在**发出去之前**过三道闸，撞限流之前就先避让：

1. **并发闸** `maxInFlight`（key 2 / web 2）——单凭据同时在飞上限；
2. **窗口闸** `rpm`（30 / 20）/ `tpm`（60000）/ `tpd`（0=关）——滑动窗口，超了等到窗口滑出；
3. **节奏闸** `pacingMinMs`(250) + `pacingJitterMs`(150)——相邻放行最小间隔 + 抖动，把突发打散。

撞上之后还有四道保险：

- **退避重试** `retryMax`(2)：429/5xx/传输层错误按 `retryBaseMs × 2^n` 退避重试（429 用 `busyRetryBaseMs`，且尊重上游 `retry-after`）；
- **熔断** `breakerThreshold`(5) / `breakerCooldownMs`(120s)：连续账号级失败 → 本地直接回 `429 breaker_open` + retry-after，**不再打上游**；
- **分档**：账号级（401/429/欠费）→ 429 + retry-after 让宿主换号；模型级（404/模型不存在）→ 404 不误杀账号；上游 5xx → 不记账号失败；
- **retry-after 封顶** `retryAfterCap`(900s)：永远不把天级 rest 抛给宿主（吸取 KNOWN_ISSUES BUG #1 的教训）。

## teleai（API Key）

- 登录：`magpie plugin login teleai` 粘贴 Key（自动 `GET /v1/models` 校验 + 报模型数）；
- 支持批量导入（`magpie accounts import teleai <file>`，每行一把 Key / 备注<TAB>Key / JSON）；
- 模型表：静态兜底（TeleChat3-438B-A24B、Xing4.0-29B-A4B）+ 在线 `/v1/models` 合并覆盖；
- 用量窗口：本分钟请求 / 本分钟 tokens / 今日 tokens（本地闸的实时统计，不发额外请求）；
- 错误信封两种都认：EOP 网关（`{code:"10011022",message,...}` + `X-Error-Code` 头）与 OpenAI 形状。

## teleagent-web（网页登录态）

能力来自三个社区插件的实测结论合并（goodtome/magpie-teleagent-login、cuddlesgiggles/teleagent-auth、anbulang/opencode-teleagent-auth）：

- **登录三选一**：浏览器登录（CDP 拉起临时 profile，自动回收 token）/ 粘贴 token（F12 → Cookie → `operationToken`，可带 `tenant:` 前缀）/ 批量导入；
- **签名**：两步 HMAC-SHA256（`derived = HMAC(jwt第三段, superagent-auth-v1/{jwt}/{installId}/{ts}/{nonce})` → `sig = HMAC(derived, 7行串)`），每请求新 nonce/时间戳，重试自动重签；
- **设备身份**：桌面端 `device-meta.json` 原值优先，没有则按账号 id 确定性派生（同账号稳定）；
- **模型**：`chat-pro / chat-flagship / chat-flash / chat-lite / chat-nano`，上下文/输出上限逐模型不同（lite/nano 输出 16384），目录外 id **本地 404 拦掉**（上游会静默回落）；
- **思考档位**：只认 `low/high/max`，`medium→high`、`off/none/false→删字段`，只碰思考键；
- **错误码字典**：`40104 签名无效→500(kept)`、`40108 token无效→401(expired)`、`40109 封禁→429`、`40105 疑似攻击→500(kept)`、`402/4029 积分不足→429`、`1210 参数不支持→400`，账号级/协议级/模型级三分；
- **积分门户**：`points/detail` 读余额与到期窗口（按来源拆组），每日签到走 `checkDayTask → checkTask?type=daily_login`，**幂等**（先查已领再领、领完复查，2xx 但没签上如实报失败）；
- **续期**：`auth/token-refresh`（40112–40116/HTTP 401 = 必须重登，不重试）。

## 配置（`magpie plugin options`，默认值）

| key | 默认 | 说明 |
|---|---|---|
| `rpm` | 30 | 每分钟请求上限（0=关） |
| `tpm` | 60000 | 每分钟 token 上限（0=关） |
| `tpd` | 0 | 每日 token 上限（+08 日界，0=关） |
| `maxInFlight` | 2 | 单 Key 在飞上限 |
| `maxConcurrency` | 4 | 宿主侧并发 |
| `pacingMinMs` / `pacingJitterMs` | 250 / 150 | 节奏闸 |
| `retryMax` / `retryBaseMs` / `busyRetryBaseMs` | 2 / 800 / 4000 | 退避重试 |
| `retryAfterCap` | 900 | 交给宿主的 retry-after 上限（秒） |
| `breakerThreshold` / `breakerCooldownMs` | 5 / 120000 | 熔断 |
| `webRpm` / `webMaxInFlight` | 20 / 2 | teleagent-web 独立闸（更保守） |
| `webAppVersion` | 3.0.1 | 参与签名的版本头 |
| `relayApiKey` | "" | 中继 key（缺省按 env `TELEAGENT_API_KEY` → 桌面端 `TeleAgent.jsonc` → env `TELEAGENT_RELAY_KEY` 解析） |

每日签到由 Magpie「设置 → 每日签到 → teleai」自动调度。统一入口会复用本地保存的 TeleAgent 网页 token，因此即使当前账号是开放平台 API Key 也能签到；没有网页 token 时返回 `ineligible`，不会把 API Key 误发给积分门户。

## 开发

```bash
node --test tests/*.test.mjs     # 83 个用例，全部不联网（stub fetch / 假时钟 / 合成 JWT）
node tools/check-encoding.mjs .  # 编码体检（BOM/非法 UTF-8/mojibake）
node scripts/check.mjs           # 发版契约自检
```

零运行时依赖（只用 Node/Bun 内置），`engines.node >= 22`。编码事故史见 `KNOWN_ISSUES.md 陷阱 #21`：本机 `pwsh` 是 PS 5.1，**改文本文件不要用 PowerShell**。

## 协议来源与免责

上游无公开 API 文档，协议来自社区逆向（2026-11 实测，客户端 2.7–3.0.x）。上游改版会出现 `40104/40105` 这类签名/头组变化，此时**别反复重试**（本身是异常流量特征），等插件更新。
