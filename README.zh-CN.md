# codex-canary

[English](./README.md) · [npm](https://www.npmjs.com/package/codex-canary)

在 Codex CLI 和桌面端检测疑似模型降级。日常检测只读取本地会话日志，**不额外请求模型**。需要 Node.js 18 或更新版本，无第三方运行依赖。

## 安装或升级

```sh
npx -y codex-canary@latest install
```

也可以直接请 Codex 执行这条命令。安装后在 CLI 输入 `/hooks`，或到桌面端的「设置 → Hooks」审阅新钩子，然后开启新会话。从 0.1 升级时还需审阅新增的 SessionStart 和 Interrupt。

程序默认安装到 `~/.codex/codex-canary/runtime`，支持自定义 `CODEX_HOME`。安装器在 `hooks.json` 注册四个钩子，安装仅在点名时使用的 `$codex-canary` 技能，并在备份后将 `config.toml` 顶层的 `model_reasoning_summary` 设为 `"detailed"`。重新安装保留已配置的通知方式。

- `--no-summary-config` 保持原有摘要设置。
- `--no-skill` 跳过技能安装。
- `--no-desktop-notify` 关闭系统通知。
- `--node <路径>` 指定运行钩子的 Node.js，后续安装沿用，`--node auto` 恢复自动选择。

钩子、技能和底栏都以绝对路径调用 Node.js。使用 Homebrew 时，安装器记录 `/opt/homebrew/bin/node` 这类固定链接，执行 `brew upgrade node` 后仍可运行。nvm、fnm 等版本管理器把各版本放在独立目录，建议用 `--node` 指定一个不会随版本删除的路径。所记录的程序不存在时，`status` 和 `report` 会给出警告，重新安装即可修复。

## 可选的后台复核

```sh
npx -y codex-canary@latest install --auto-verify
```

全新安装默认离线，升级保留已有选择。执行 `install --no-auto-verify` 可切回离线模式。后台复核适用于 `gpt-6.3-astra`，要求本机 `$CODEX_HOME/auth.json` 中的 ChatGPT 登录账号与会话相符，按账号额度计费。

本地发现异常后，短时后台进程向 Codex Responses 接口发送 0.2 秒静音 WAV 和一句 “Reply with OK only.”。请求不带对话、文件、工具或会话指令。两次实测均为 28 个输入 token 和 5 个输出 token。实际用量以接口返回为准，记录在本地状态中。

| 证据 | 开启复核后的处理 |
|---|---|
| 发现本地异常 | `CHECKING`，静默复核 |
| HTTP 200 且收到完整完成事件 | `OK`，清除当前告警。接受音频的结果缓存 15 分钟，出现更强信号可提前复核 |
| HTTP 400 明确拒绝音频输入 | `DEGRADED`，提示音频能力异常、可能发生降级 |
| 网络故障、限流、登录问题、响应中断、条件不足 | `INCONCLUSIVE`，不新增告警。用 `status --json` 看原因 |

同一账号的多个会话分别出现异常时，可以共用正在进行的复核。默认每账号滚动 24 小时最多自动尝试 12 次，最后两次留给强信号。复核失败后持续异常可在一分钟后再试。手动探针单独计算。没有定时轮询。

## 提示与关闭

同一事件在对话中提醒一次，若在工具调用后首次出现，当前轮结束时用相同文案再提醒一次。后台结果可立即更新底栏和触发外部通知。若本轮已经结束，对话内提示要等下次 Hook，有未展示的告警时恢复会话也能补发。

支持原生横幅的桌面版可点 **Dismiss hook warning** 关闭，后续轮次不会反复弹出同一事件。要同时清除本地待确认状态，在原对话输入 `$codex-canary ack`。恢复后自动撤下提示，上一条记录保留在 `lastAlert`，再次异常可立即提醒。升级并开启自动复核时，旧版未验证的告警会转为历史记录。

| 对话命令 | 用途 |
|---|---|
| `$codex-canary status` | 查看当前会话的检测依据和待确认告警 |
| `$codex-canary ack` | 确认本次告警，保留检测结果。异常升级或恢复后再次异常时重新提醒 |
| `$codex-canary verify` | 手动发送一次音频能力探针 |

在终端中可以执行以下命令。完全离线使用时，换用安装好的 `node ~/.codex/codex-canary/runtime/bin/codex-canary.mjs` 代替 `npx -y codex-canary@latest`。

```sh
npx -y codex-canary@latest status
npx -y codex-canary@latest status --pending
npx -y codex-canary@latest status --session <会话ID> --json
npx -y codex-canary@latest ack --session <会话ID>
npx -y codex-canary@latest report --days 7
npx -y codex-canary@latest report --session <会话日志路径>
npx -y codex-canary@latest verify
npx -y codex-canary@latest uninstall
```

在 Codex 内，`status` 默认读取 `CODEX_THREAD_ID` 指定的会话。外部终端默认显示全局最近一次检测，亦可用 `--latest` 指定。没有会话 ID 时，只有一条待确认记录才会自动选中，存在多条时先用 `status --pending` 查看。卸载移除程序、技能、钩子、托管的底栏配置及状态文件，保留摘要偏好和备份。

实时钩子分块读取会话日志，从上次读完的位置继续。进度保存在 `$CODEX_HOME/codex-canary/state/rollouts/`，只记录解析状态、响应 ID 和近期检测数据，不保存对话或工具输出正文。末行尚未写完时，下次再读。

日志缺失、无法读取、格式损坏或尚未读完时，`status` 显示 **UNAVAILABLE**（退出码 1），不再把上次结果当作当前结论。`status --json` 分列本次失败时间 `failedAt` 和上次成功检测 `lastSuccessfulCheck`（时间、结果、响应序号；没有则为 `null`），未确认告警仍可查看。离线报告始终从头读取，`skippedFiles` 统计读取或解析失败的文件数。报告不完整时退出码为 1，若同时触发降级告警则为 2。

## 可选的 CLI 常驻底栏

```sh
npx -y codex-canary@latest install --statusline
```

在支持 MCP 状态栏的 CLI 中，待确认告警会保留在输入框下方，重开会话也能立即显示。已在 Codex CLI 0.180.0 实测。独立底栏会替换内置底栏，检测到现有自定义提供方或复杂配置时会跳过注册。

使用 [rex-agent-dash](https://github.com/fujingzhai/youxia-rex-plugins/tree/main/rex-agent-dash) 0.13.0 及以上版本的用户，直接保留原底栏即可。即使右侧大纲已打开，告警也会保留。

## 检测原理

工具源于 [openai/codex#69123](https://github.com/openai/codex/issues/69123) 等社区报告。对请求 `gpt-6.3-astra` 的会话，检查其行为是否符合疑似转到 `gpt-5.6-luna` 时的特征。

实时判断限于当前会话中同一模型的连续记录。程序对响应 ID 和重复用量快照去重，过滤异常测速。最近 20 步与最多 60 步相互核对，另看最近 5 步是否有短时变化。单个推理项仅 1 至 199 个推理 token 就生成摘要，仍可单步触发。单靠推理占比升高只能触发复核。

离线模式下，强信号直接提示疑似降级，弱信号仅供查阅。离线报告的账号行描述最近活跃会话，会话行统计整场，可能与实时窗口不同。报告不会启动探针。

`verify` 手动发送一次音频请求。兼容旧版的 `GENUINE` 和 `DOWNGRADED` 分别指这次请求接受音频或明确拒绝音频。新请求无法确定先前某条回复实际使用的模型。模型能力变化、日志缺项和过短的对话都会影响检出，建议开启详细摘要。

## 自定义集成

配置文件位于 `~/.codex/codex-canary/config.json`，默认选项见 [config.mjs](./src/config.mjs)。`autoVerify` 开关控制后台复核，`probeIntervalMinutes` 控制缓存时长，`maxProbesPerDay` 控制每天的自动复核上限。

- 每个会话独立写入 `$CODEX_HOME/codex-canary/state/threads/thread-<id>.json`。底栏读取当前会话的 `pending`，其中保留触发时间、轮次、严重程度和依据。`status` 是最新检测结果。兼容旧版的 `cache/codex-canary-state.json` 只反映所有会话中最近更新的一条。
- `desktopNotify` 控制系统提醒，macOS 使用 AppleScript，Linux 使用 `notify-send`，Windows 使用 PowerShell。实际显示受系统通知权限影响。
- `onAlertCommand` 或安装参数 `--on-alert "<命令>"` 可接入自己的通知程序。命令通过标准输入接收 JSON，并可读取环境变量 `CODEX_CANARY_STATUS`、`CODEX_CANARY_ACCOUNT` 和 `CODEX_CANARY_MESSAGE`。请只配置可信命令。
- 系统通知与自定义推送由短时子进程发送，仅在高度疑似降级时触发，分渠道记录成功状态。外部命令超时为 30 秒。失败渠道 15 秒后自动重试，仍失败则一分钟后在后续 Hook 重试，合计最多三次。下游可用 JSON 中的 `incidentId` 去重。
- `cooldownMinutes` 只控制同一会话内同一未解决事件的重复外部提醒。全新安装默认 0，每个渠道成功一次即停止。升级保留原值。新事件、其他会话和失败渠道互不阻塞。
- 单次检测的退出码 0 表示正常、样本不足或音频被接受，1 表示可疑、无法判断或出错，2 表示触发降级告警或明确拒绝音频输入。

[MIT 许可](./LICENSE)
