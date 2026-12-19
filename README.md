# t3-reminder

在手机和电脑之间切换 T3 Code 会话时，容易漏看刚完成的回复，或忘记处理审批。t3-reminder 在运行 T3 的电脑上检查会话状态，把仍需你关注的事项发到 Slack。其他电脑和手机无需安装。

| 发生了什么        | 默认什么时候收到提醒                                                         |
| ----------------- | ---------------------------------------------------------------------------- |
| AI 完成一轮回复   | 5 分钟后，如果 T3 记录显示你还没看过这一轮，就提醒一次。任何设备上看过都算。 |
| T3 发来审批或提问 | 1 分钟后，如果这项请求还在等你处理，就提醒一次。只打开会话仍会收到提醒。     |

## 第一次使用

在**运行 T3 Code 的电脑**上完成以下步骤。需要 Node.js 24、npm、可在终端运行的 `t3` 命令，以及目标 Slack 频道的 [Incoming Webhook](https://api.slack.com/messaging/webhooks)。当前适配 T3 Code v0.1.13。请先启动 T3 Code，并保持它运行。

**你需要自行生成和更新两份只读 Token。** 提醒程序不会替你签发、续期、撤销或跟踪到期时间。建议在生成时就记下更换日期。

### 1. 安装并检查命令

```sh
npm install -g @yoozo/t3-reminder
t3-reminder --help
t3-reminder --version
```

命令行默认英文。单次使用中文可运行 `t3-reminder --lang zh --help`，长期使用中文可设置环境变量 `T3_NOTIFY_LANG=zh`。命令行的 `--lang en` 或 `--lang zh` 优先。语言选择不改变 Slack 消息模板。

### 2. 自行生成两份 T3 Token

在运行 T3 的电脑上，使用你自己的 T3 CLI 生成凭据。下面的 `30d` 仅为示例，有效期由你决定。两条命令会在终端显示密钥，请避免录屏、共享终端或上传输出。

```sh
# State token（普通状态读取）
t3 auth session issue --scope orchestration:read --ttl 30d --label notify-state --token-only

# Events token（MCP 事件读取）
t3 auth session issue --scope orchestration:read --subject mcp-client --ttl 30d --label notify-events --token-only
```

第一条用于检查回复是否已读、请求是否仍待处理。第二条带有 `--subject mcp-client`，用于接收 T3 的事件。两份 Token 必须不同，都只授予 `orchestration:read`。

### 3. 按提示填写配置

```sh
t3-reminder configure
```

也可以运行 `t3-reminder --lang zh configure` 使用中文提示。下表按默认英文提示的出现顺序列出填写方法。

| 提示                             | 填写方法                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| Local T3 URL                     | 核对自动检测到的本机 T3 地址，正确就按回车。手动输入时只填协议、主机和端口，不带会话路径。 |
| Slack Webhook                    | 粘贴完整的 Incoming Webhook 地址。默认会把回复预览发到该频道，请选用合适的私密频道。       |
| Result delay in seconds          | 未读回复等待秒数，回车使用默认值 `300`。                                                   |
| Request delay in seconds         | 审批和提问等待秒数，回车使用默认值 `60`。                                                  |
| State token (cli-issued-session) | 粘贴第一条命令输出的 Token。                                                               |
| Events token (mcp-client)        | 粘贴第二条命令输出的 Token。                                                               |

只粘贴 Token 值，无需添加 `Bearer` 前缀或引号。Webhook 和 Token 输入时会被遮挡。重新配置时，若 T3 地址不变，可在任一标有「回车沿用」的 Token 提示处直接按回车保留原值，或粘贴新值替换。更换 T3 地址后需重新输入两份 Token。程序把它们和 Webhook 以明文保存在当前用户的私有配置文件中，供前台和登录后台读取。请保护数据目录及备份。

### 4. 检查连接并发送测试消息

```sh
t3-reminder status
t3-reminder test slack
```

`status` 中的 `Read access` 和 `MCP events` 都应显示 `Connected`。只有一项失败时，分别核对第一份和第二份 Token 的用途、权限和有效期。若无法验证本机地址，请检查 T3 是否已启动、端口是否正确，以及两边是否使用相同的 `T3CODE_HOME`。此时 macOS 上显示 `Service ● Not enabled` 属于正常情况。

`test slack` 会向目标频道实际发送一条测试消息。收到消息后，还需要启动监听才能自动提醒。

### 5. 启动监听

```sh
t3-reminder run
```

保持终端打开，按 `Ctrl+C` 停止。如果想关闭终端后继续接收提醒，可改用下方的 macOS 后台服务。同一数据目录只能运行一个提醒进程。

**验证第一条自动提醒**时，在 T3 发起一轮新任务，然后切到其他会话。等这轮回复完成，再等满配置的时间。如果一直没打开原会话，Slack 就会收到提醒。程序只跟踪本次运行期间的新事项，退出或重启会清空待发提醒。

## 在 macOS 后台运行

如果前台正在监听，先按 `Ctrl+C`，再运行：

```sh
t3-reminder service enable
t3-reminder service
```

状态显示 `Running`（运行中）后就可以关闭终端。以后登录这台 Mac 时会自动启动。`service` 等同于 `service status`，只检查本机进程和登录项。`status` 还会检查 T3 连接与授权。进程运行中不代表通知一定能送达。

`service enable` 和 `service restart` 会确认 macOS 已报告进程运行，未确认时返回错误。重启保留登录项并清空原有待发提醒，不会自行启用尚未安装的服务。运行 `t3-reminder service disable` 停止后台提醒并取消登录自启。Linux 和 Windows 用户可以用 `run` 前台运行。

## 在脚本中使用

`status`、`service` 及其子命令、`test slack` 支持在命令后加 `--json`。例如 `t3-reminder status --json` 的 `snapshot.ok` 和 `events.ok` 分别表示两项连接检查是否通过。`t3-reminder service --json` 的 `running` 表示后台进程是否在运行。JSON 使用固定英文字段，无终端颜色。普通终端可设置 `NO_COLOR=1` 关闭颜色。`test slack` 即使带有 `--json` 也会真实发送测试消息。

自动化配置可用 `t3-reminder configure --stdin` 通过受保护的管道传入以下结构的 JSON。请替换示例地址和占位值，不要把真实密钥写进命令行参数或提交到仓库。

```json
{
  "origin": "http://127.0.0.1:3773",
  "slackWebhook": "https://hooks.slack.com/services/TEAM/CHANNEL/SECRET",
  "stateToken": "STATE_TOKEN",
  "eventsToken": "EVENTS_TOKEN",
  "resultDelaySeconds": 300,
  "inputDelaySeconds": 60
}
```

最后两个等待时间可省略。旧版成对的 `stateSession` 和 `eventsSession` 仍可导入。

## 调整提醒

- **改频道或等待时间**：重新运行 `t3-reminder configure`。
- **改 Slack 消息内容**：首次启动监听会生成带注释的 `templates.yaml`。macOS 默认放在 `~/Library/Application Support/t3-code-notify/`。默认情况下，结果提醒会把该轮最后一条已完成的 AI 回复发到目标频道，频道成员都可以看到。如果只想收到提示，把模板中的 `result.showPreview` 设为 `false`。
- **让修改生效**：前台按 `Ctrl+C` 后重新运行 `run`；后台运行 `t3-reminder service restart`。

如果以前用旧命令启用过后台服务，升级前先运行 `t3-code-notify service disable`，再运行 `npm uninstall -g t3-code-notify`。安装新包后，用 `t3-reminder service enable` 恢复后台提醒。新版沿用原配置和通知模板。

## 暂时无法确认状态

同一次提问中，Gemini 等模型可能先汇报进度，再由后台任务唤起后续回合。到期检查时，如果 T3 显示仍在执行或有未完成的后台任务，程序会等待（长期监控任务除外）。如果后台任务已唤起新回合，程序会取消之前的进度提醒。审批和提问提醒照常处理。

如果 T3 暂时无法提供会话摘要、确认结果是否已读或确认请求是否仍待处理，程序会继续等待。连续失败时，重试间隔从 1 秒逐步增加到最多 30 秒。T3 事件流重连后，会立即复查已经到期的提醒。Slack 限流时仍按频道指定的时间等待。

在终端设置 `T3_NOTIFY_DEBUG=1` 后启动 `run`，可以查看每次补查的耗时、读取及失败的会话数量和待投递条数。默认关闭，统计不包含会话标识、消息内容或凭据。

## Slack 拒收提醒

如果 Slack 因消息格式错误拒收某条提醒，程序会跳过该条并继续发送后续提醒。如果 Webhook 失效或频道禁止发言，程序会暂停向该频道发送。修复配置或权限后，按上面的步骤重启提醒程序。

## 授权到期或失效

Token 的生成、有效期、更新和撤销由你负责。提醒程序不调用 T3 CLI，不根据本地日期判断是否过期，也不提供到期前通知。已有两份 Token 的配置可继续使用，旧到期字段会被忽略。运行期间收到 T3 的 401 或 403 拒绝后，程序暂停普通提醒，提示重新配置，并尝试向 Slack 发出一次告警。

如果旧配置只有 `stateToken`，还需要一份用于 MCP 事件的 `eventsToken`。按上面的步骤准备两份不同的只读 Token，运行 `t3-reminder configure`。原来的地址、Webhook 和等待时间可按回车沿用，两个 Token 都需要输入。无需删除 `config.json`。用 `t3-reminder status` 确认两项连接都正常，再用 `t3-reminder service` 查看 macOS 后台服务。未启用时运行 `t3-reminder service enable`，已启用时运行 `t3-reminder service restart`。

请自行生成新的只读 Token，运行 `t3-reminder configure` 输入凭据并用 `t3-reminder status` 检查。然后重启前台 `run` 或运行 `t3-reminder service restart`。暂停期间的旧事项不会在重启后补发。

授权告警的去重记录跨进程保留。回执不明或发送中崩溃时不重发，以避免重复打扰；确定未发出或被限流时才重试。Slack 告警可能漏发，可用 `status` 主动检查授权。

## 卸载

先停止前台监听或关闭已启用的后台服务，再运行：

```sh
npm uninstall -g @yoozo/t3-reminder
```

本机配置会保留，方便以后重装。卸载不会撤销 Token。如果不再使用，请自行在 T3 撤销这两份 Token，并妥善处理本机配置和备份。

## 发布到 npm

首次启用时，在 npm 的包设置里添加 GitHub Actions 为 Trusted Publisher。用户填 `yoozo`，仓库填 `t3-code-notify`，Workflow filename 填 `publish.yml`，并允许 `npm publish`。[npm 配置说明](https://docs.npmjs.com/trusted-publishers/)

在要发布的提交上打一个三段数字的版本 tag，例如 `0.1.1`，再把分支和 tag 一起推送。

```sh
git tag 0.1.1
git push origin HEAD 0.1.1
```

GitHub Actions 会先跑完现有检查，再以 tag 为版本号发布 `@yoozo/t3-reminder`。每次发布请递增版本号。

## 参与开发与许可证

从源码安装、调试和运行检查见[贡献指南](CONTRIBUTING.md)。[当前规格](docs/specs/reminders.md)说明功能边界，[平台验证](docs/validation.md)区分自动检查与真实环境验收。

项目采用 [MIT 许可证](LICENSE)。
