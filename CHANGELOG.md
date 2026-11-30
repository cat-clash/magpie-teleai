# Changelog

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
