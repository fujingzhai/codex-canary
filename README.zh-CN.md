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

## 如何查看和确认告警

首次检测到异常或严重程度升级时，会话中会出现一条简短提醒。即使后续工具输出把它顶出屏幕，本轮结束时，CLI 仍会在最终回复下方提醒一次。支持 Hook 横幅的桌面端可在输入框附近显示警告。两次提醒使用相同文案，方便客户端合并。

中断任务或恢复会话后第一次发消息时，程序会补发未确认告警。关闭桌面横幅只影响界面，确认告警请在对话里使用以下命令。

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

## 可选的 CLI 常驻底栏

```sh
npx -y codex-canary@latest install --statusline
```

在支持 MCP 状态栏的 CLI 中，待确认告警会保留在输入框下方，重开会话也能立即显示。已在 Codex CLI 0.180.0 实测。独立底栏会替换内置底栏，检测到现有自定义提供方或复杂配置时会跳过注册。

使用 [rex-agent-dash](https://github.com/fujingzhai/youxia-rex-plugins/tree/main/rex-agent-dash) 0.13.0 及以上版本的用户，直接保留原底栏即可。即使右侧大纲已打开，告警也会保留。

## 检测原理

工具源于 [openai/codex#69123](https://github.com/openai/codex/issues/69123) 等社区报告。对请求 `gpt-6.3-astra` 的会话，检查其行为是否符合疑似转到 `gpt-5.6-luna` 时的特征。

| 历史样本指标 | 正常组 | 疑似降级组 |
|---|---:|---:|
| 单个推理项仅用 1 至 199 个推理 token 就生成摘要 | 0 / 3,289 步 | 108 / 780 步 |
| 推理占输出比例中位数 | 16.9% | 56.9% |
| 零推理步骤占比中位数 | 22.7% | 2.2% |
| 推理速度 | 中位数 36.5 tokens/s | 集中在 45.4 至 49.6 tokens/s |

原始 77 场历史样本回测中，正常组 62 场均未报警，疑似降级组 15 场全部检出。开启详细摘要时中位检出时间为第 5 步，关闭时为第 10 步。模型行为或日志格式变化会影响这些经验指标。

短推理摘要可以单步触发，其余规则至少综合 5 步，并参考同账号的历史基线。实时检测默认看最近 20 个有效步骤，短会话可参考同一已知账号过去 24 小时的记录。离线会话报告保留完整日志的检测结果。恢复正常后，历史待确认告警仍会保留。

`verify` 通过本机 Codex 登录向 Codex 接口发送一段 0.2 秒的静音 WAV。兼容旧版的 `GENUINE` 表示该请求接受了音频，`DOWNGRADED` 表示接口以 HTTP 400 明确拒绝音频输入。响应头也会记录。探针只能验证这次新请求的能力，行为特征和音频结果都无法单独确定之前每条回复所用的底层模型。

## 自定义集成

配置文件位于 `~/.codex/codex-canary/config.json`，默认选项见 [config.mjs](./src/config.mjs)。

- 每个会话独立写入 `$CODEX_HOME/codex-canary/state/threads/thread-<id>.json`。底栏读取当前会话的 `pending`，其中保留触发时间、轮次、严重程度和依据。`status` 是最新检测结果。兼容旧版的 `cache/codex-canary-state.json` 只反映所有会话中最近更新的一条。
- `desktopNotify` 控制系统提醒，macOS 使用 AppleScript，Linux 使用 `notify-send`，Windows 使用 PowerShell。实际显示受系统通知权限影响。
- `onAlertCommand` 或安装参数 `--on-alert "<命令>"` 可接入自己的通知程序。命令通过标准输入接收 JSON，并可读取环境变量 `CODEX_CANARY_STATUS`、`CODEX_CANARY_ACCOUNT` 和 `CODEX_CANARY_MESSAGE`。请只配置可信命令。
- 系统通知与自定义推送由短时子进程发送，仅在高度疑似降级时触发，默认每账号冷却 180 分钟。会话内提醒独立去重。
- 单次检测的退出码 0 表示正常、样本不足或音频被接受，1 表示可疑、无法判断或出错，2 表示触发降级告警或明确拒绝音频输入。

[MIT 许可](./LICENSE)
