# Changelog

## 0.3.3 — 2026-12-03

- 统一 `teleai` 签到复用本地 TeleAgent 网页 token：当前账号为开放平台 API Key 时也能自动领取每日积分。
- 没有网页 token 时返回 `ineligible`，不再把开放平台 Key 误发给积分门户。
- 移除没有执行逻辑的 `checkin` 选项；自动签到统一交给 Magpie「设置 → 每日签到 → teleai」调度。
- 新增统一签到入口离线测试。
- 修复发版自检在包含空格的 Windows 路径下把 `%20` 当目录名的问题。

## 0.3.2 — 2026-12-02

**修「很久不出字」**：

- 新增 `defaultEffort`（默认 `low`）：客户端没指定思考档时补 `reasoning_effort`，
  两条线都生效。实测首字延迟：chat-lite 2602→1278ms、chat-flagship 从「只有 reasoning」
  变成 1079ms 出正文、xing-vl2.0 12467→486ms。设为 `off` 可关闭。
- 修掉负面映射：`reasoning_effort: medium` 不再被改写成 `high`（旧行为把首字延迟放大一倍）。
- 测试 86/86（新增默认档三态用例：补 low / 客户端优先 / off 不干预）。

## 0.3.1 — 2026-12-01

- 图标：用天翼AI 官网 favicon（`https://www.teleai.com.cn/teleAI.ico`，48×48 方形标志）
  转 PNG 后以 data URI 写进 `package.json` 的 `magpie.icon`，装完卡片直接显示官方图标。
  素材留在 `assets/teleai-icon.png`（PNG）与 `assets/teleAI.ico`（原始 ico）。

## 0.3.0 — 2026-12-01

**合并成一张卡**：一个 provider（`teleai`）= 两条线 10 个模型。

- 插件层合并：入口只导出 `TeleAIPlugin` 一个工厂，`teleagent-web` provider 取消；
  它的 loader、登录方式、积分/签到全部并进 `teleai`。GUI 因此只有一张
  「天翼AI 双区（开放平台 + 网页版）」卡（magpie 本身没有合卡配置项，只能这样合）。
- 分流：模型名 `chat-*` → 网页版（HMAC 签名），其余 → 开放平台；`/v1/models` 返回两表并集。
- 三个登录方式同挂一张卡：开放平台 Key / 浏览器登录 / 粘贴 operationToken。
- 网页 token 本地 store 兜底：宿主选中的账号是 API Key 时，`chat-*` 仍能取到 token。
- 用量聚合：两条线的窗口合并展示（`开放平台 · …` / `网页版 · …`）。
- 修复：静态模型表键改用上游真实小写 id（`telechat3-438b-a24b` 等）+ 补 `xing-vl2.0`；
  新增 `canonicalModelId()` 把 console 展示名归一到真实 id。
- 测试 85/85 全绿（新增：单导出、单 slot 10 模型、分流判据、内部工厂仍可单跑）。

## 0.1.0 — 2026-12-01

首个发布版。

- 双 provider：`teleai`（开放平台 API Key）+ `teleagent-web`（TeleAgent 网页登录态）。
- 共用三道出站闸（并发/窗口/节奏）+ 退避重试 + 账号级熔断 + 模型健康快照 + retry-after 封顶。
- `teleai`：Key 校验、静态+在线模型表、EOP/OpenAI 双信封错误解析、批量导入、本地用量窗口。
- `teleagent-web`：浏览器登录（CDP）、粘贴 token、两步 HMAC 签名、确定性 deviceId、
  思考档位削档、错误码字典（40104/40105/40108/40109/402/1210…）、积分门户 + 幂等签到、
  token 续期、批量导入。
- 83 个单元测试全绿（stub fetch / 假时钟 / 合成 JWT / RFC6455 官方向量），零运行时依赖。
- 工具：`tools/check-encoding.mjs`（编码体检）、`tools/fix-encoding.mjs`（自动修复）、`scripts/check.mjs`（发版自检）。
