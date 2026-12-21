# codex-canary

**面向 OpenAI Codex（CLI 与桌面端）的零额外请求、低延迟“静默降级”被动哨兵。**

[English README](./README.md)

近期社区已有多起实锤案例（如 [openai/codex#69123](https://github.com/openai/codex/issues/69123)）：订阅账号在 Codex 中请求旗舰模型 `gpt-6.3-astra`，接口回显仍是 `"model": "gpt-6.3-astra"`、周限额照常按旗舰扣除，但底层实际被静默路由到了廉价小模型 `gpt-5.6-luna`。

传统的指纹探测（如 Dubias）或音频探针每次核查都要主动发额外请求，无法常驻日常对话。**`codex-canary` 走的是完全不同的被动审计路线：**
- **日常 0 额外请求、不改网络代理、不改变 TLS 指纹**：只增量读取 Codex 自己落盘的本地 `rollout-*.jsonl` 会话遥测；
- **极低延迟预警**：挂在 Codex 原生 `PostToolUse` + `Stop` Hook 上，普通对话刚跑几步就能亮灯告警；
- **桌面端友好**：提供复制即用的安装提示词 + 内置 Codex Skill + 原生 OS 桌面通知，不懂命令行也能装、能看、能查；
- **按需一秒实锤**：平时绝不主动发探测请求；真报警时，可手动执行（或在聊天框里让 Codex 执行）一次 `verify`，用 1 次 0.2 秒静音 WAV 音频探针 + 响应头一锤定音。

---

## Codex 桌面端用户（全程无需敲命令行）

直接把下面这段提示词复制发给 Codex 桌面端即可完成安装：

> 请运行 `npx -y codex-canary install` 安装静默降级哨兵，并告诉我改了哪些文件（它会在 `~/.codex/hooks.json` 注册 `PostToolUse` 和 `Stop` 钩子、安装默认非常驻不占上下文的 `$codex-canary` 技能，并先备份 `~/.codex/config.toml` 再把 `model_reasoning_summary` 设为 `"detailed"` 以开启单步加速检测；如果不想改 `config.toml` 就加上 `--no-summary-config`）。装完提醒我去 `/hooks` 点一次信任。

在 Codex 桌面端弹窗或 `/hooks` 里点一次 **Trust（信任）** 后，以后完全不用再碰终端：
- **自动告警（三重通道）**：一旦检出高置信降级，Codex 界面 Hook 提示 + 系统桌面弹窗通知（macOS / Linux / Windows）+ 对话内一次性提醒会同步触发。
- **按需显式唤起（零上下文污染）**：内置 Skill 默认设为非常驻（同时写入 Codex 的 `allow_implicit_invocation: false` 与跨 Agent 的 `disable-model-invocation: true`），平时不进入模型上下文；需要时在聊天框里手动输入：
  - **`$codex-canary`**（查看纯离线 `report`，0 请求）
  - **`$codex-canary verify`**（发 1 次静音 WAV 音频探针实锤核验）

---

## 命令行快速上手

```bash
# 纯离线扫描最近 7 天本地记录（0 请求、不改任何配置）
npx -y codex-canary report

# 永久安装被动哨兵（Hook + 内置 Skill + 自动备份并开启 detailed summary）
npx -y codex-canary install

# 安装但不改动 ~/.codex/config.toml（仅使用无 summary 通用检测器）
npx -y codex-canary install --no-summary-config

# 手动 1 请求协议级实锤核验（平时绝不自动触发）
npx -y codex-canary verify

# 完整卸载
npx -y codex-canary uninstall
```

---

## 被动审计原理（基于 77 场真实会话实证）

| 信号维度（`gpt-6.3-astra`） | 真 `gpt-6.3-astra`（62 场） | 降级 `gpt-5.6-luna`（15 场） | 作用 |
|---|---|---|---|
| **低推理 token 却吐 `summary`**（`0 < rt < 200` 且非空） | **`0 / 3,289` 步（0.0%）**（正常最低门槛 `rt = 228`） | **`108 / 780` 步**（最低 `rt = 7` 就吐） | **Tier 1 单步快抓**（开启 `detailed` summary 时生效，未开时不扣分） |
| **推理占比 `R/O`** | 中位 `16.9%`（最高 `34.5%`） | 最低 `42.1%`，中位 `56.9%` | **Tier 2 全用户通用主判据** |
| **0-推理步跳过占比** | 中位 `22.7%`（最低 `6.4%`） | 中位 `2.2%`（常为 `0%`） | **Tier 2 全用户通用主判据** |
| **推理吐字速率（`tok/s`）** | 中位 `36.5 tok/s` | 集中在 `45.4～49.6 tok/s` | **物理速度侧信道 + 慢速旗舰误报否决**（`< 40.5 tok/s` 自动豁免真旗舰深度思考） |

- **开启 `model_reasoning_summary = "detailed"`**：77 场回测 **`0/62` 误报、`15/15` 全中**，最快第 1 步、中位第 5 步检出；
- **默认未开 summary**：77 场回测同样 **`0/62` 误报、`15/15` 全中**，中位第 10 步检出；
- **防毒化个人自基线**：按账号自动计算健康期历史基线，避免“降级后才装工具导致基线被污染”。

---

## 自定义告警与状态栏接入

配置文件位于 `~/.codex/codex-canary/config.json`：
- **底部状态栏集成**：Hook 每次运行都会原子写入 `~/.codex/cache/codex-canary-state.json`，任意自定义状态栏只读该文件即可展示告警状态。
- **自定义推送（微信 / 飞书 / Slack / ntfy 等）**：在配置里填写 `onAlertCommand`（或安装时传 `--on-alert "<命令>"`），告警时会自动通过 stdin 传入完整 JSON，并注入 `CODEX_CANARY_STATUS`、`CODEX_CANARY_ACCOUNT`、`CODEX_CANARY_MESSAGE` 环境变量。

## License

MIT
