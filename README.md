# t3-reminder

在手机和电脑之间切换 T3 Code 会话时，容易漏看刚完成的回复，或忘记处理审批。t3-reminder 在运行 T3 的电脑上检查会话状态，把仍需你关注的事项发到 Slack 或 Telegram。其他电脑和手机无需安装。

| 发生了什么        | 默认什么时候收到提醒                                                         |
| ----------------- | ---------------------------------------------------------------------------- |
| AI 完成一轮回复   | 5 分钟后，如果 T3 记录显示你还没看过这一轮，就提醒一次。任何设备上看过都算。 |
| T3 发来审批或提问 | 1 分钟后，如果这项请求还在等你处理，就提醒一次。只打开会话仍会收到提醒。     |

## 第一次使用

在**运行 T3 Code 的电脑**上完成以下步骤。需要 Node.js 24、npm、可在终端运行的 `t3` 命令，并准备下方任一通知渠道。当前适配 T3 Code v0.1.13。请先启动 T3 Code，并保持它运行。

**你需要自行生成和更新两份只读 Token。** 提醒程序不会替你签发、续期、撤销或跟踪到期时间。建议在生成时就记下更换日期。

### 1. 安装并检查命令

```sh
npm install -g @yoozo/t3-reminder
t3-reminder --help
t3-reminder --version
```

命令行默认英文。单次使用中文可运行 `t3-reminder --lang zh --help`，长期使用中文可设置环境变量 `T3_NOTIFY_LANG=zh`。命令行的 `--lang en` 或 `--lang zh` 优先。语言选择不改变提醒消息模板。

### 2. 自行生成两份 T3 Token

在运行 T3 的电脑上，使用你自己的 T3 CLI 生成凭据。下面的 `30d` 仅为示例，有效期由你决定。两条命令会在终端显示密钥，请避免录屏、共享终端或上传输出。

```sh
# State token（普通状态读取）
t3 auth session issue --scope orchestration:read --ttl 30d --label notify-state --token-only

# Events token（MCP 事件读取）
t3 auth session issue --scope orchestration:read --subject mcp-client --ttl 30d --label notify-events --token-only
```

第一条用于检查回复是否已读、请求是否仍待处理。第二条带有 `--subject mcp-client`，用于接收 T3 的事件。两份 Token 必须不同，都只授予 `orchestration:read`。

### 3. 准备一个通知渠道并填写配置

- **Slack** 用户准备目标频道的 [Incoming Webhook](https://api.slack.com/messaging/webhooks)。已有配置可直接继续使用。
- **Telegram** 用户在 [@BotFather](https://t.me/BotFather) 发送 `/newbot` 创建机器人，妥善保存 Bot Token。打开新机器人的私聊并点击 Start。群聊请先把机器人加入群组并允许发言。准备目标聊天的数字 Chat ID，保留负号。
- 如果不知道 Chat ID，可给新机器人发一条带有独特标记的消息（群聊可用发给机器人的命令），通过官方 [getUpdates](https://core.telegram.org/bots/api#getupdates) 在本机查找对应的 `message.chat.id`。仅用于没有其他接收程序或 Webhook 的机器人，避免干扰已有服务。不要把 Bot Token 提交给第三方查号网站。

默认会把 AI 回复预览发送给目标聊天的所有成员。建议使用私聊或受信任的私密频道。可以同时保存 Slack 和 Telegram 的设置，每次只启用一个渠道。Telegram 默认仅发送通知。私聊可选启用[单选按钮回复](#telegram-单选按钮回复)，审批仍需回到 T3 处理。

```sh
t3-reminder configure
```

也可以运行 `t3-reminder --lang zh configure` 使用中文提示。Webhook、Bot Token 和 Chat ID 均可直接填写或[引用环境变量](#按变量名读取渠道配置)。

| 提示                             | 填写方法                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| Local T3 URL                     | 核对自动检测到的本机 T3 地址，正确就按回车。手动输入时只填协议、主机和端口，不带会话路径。 |
| Notification channel             | 选择 Slack 或 Telegram。                                                                   |
| Slack webhook                    | 仅 Slack 需要，粘贴完整的 Incoming Webhook 地址。                                          |
| Telegram Bot Token               | 仅 Telegram 需要，粘贴机器人的 Token。                                                     |
| Telegram Chat ID                 | 仅 Telegram 需要，输入目标聊天的数字 ID。                                                  |
| Enable single-choice replies?    | 仅 Telegram 私聊显示，首次默认关闭。开启后需填写独立的 Reply Token。                       |
| Result delay in seconds          | 未读回复等待秒数，回车使用默认值 `300`。                                                   |
| Request delay in seconds         | 审批和提问等待秒数，回车使用默认值 `60`。                                                  |
| State token (cli-issued-session) | 粘贴第一条命令输出的 Token。                                                               |
| Events token (mcp-client)        | 粘贴第二条命令输出的 Token。                                                               |

只粘贴 Token 值，无需添加 `Bearer` 前缀或引号。Webhook 和 Token 输入时会被遮挡。重新配置时，若 T3 地址和环境均未变，可在任一标有「回车沿用」的 Token 提示处直接按回车保留原值，或粘贴新值替换。更换 T3 地址后需重新输入两份 Token。直接填写的值会以明文保存在当前用户的私有配置文件中，切走后仍会保留。请保护数据目录及备份。

### 4. 检查连接并发送测试消息

```sh
t3-reminder status
# 只执行所选渠道对应的命令
t3-reminder test telegram
# 或 t3-reminder test slack
```

`status` 中的 `Read access` 和 `MCP events` 都应显示 `Connected`。只有一项失败时，分别核对第一份和第二份 Token 的用途、权限和有效期。若无法验证本机地址，请检查 T3 是否已启动、端口是否正确，以及两边是否使用相同的 `T3CODE_HOME`。此时 macOS 上显示 `Service ● Not enabled` 属于正常情况。

渠道测试会向目标聊天实际发送一条测试消息。收到消息后，还需要启动监听才能自动提醒。

### 5. 启动监听

```sh
t3-reminder run
```

保持终端打开，按 `Ctrl+C` 停止。如果想关闭终端后继续接收提醒，可改用下方的 macOS 后台服务。同一数据目录只能运行一个提醒进程。

**验证第一条自动提醒**时，在 T3 发起一轮新任务，然后切到其他会话。等这轮回复完成，再等满配置的时间。如果一直没打开原会话，所选渠道就会收到提醒。程序只跟踪本次运行期间的新事项，退出或重启会清空待发提醒。

## 添加和切换推送渠道

已有单渠道配置可以直接使用。假设当前使用 Slack，先单独添加 Telegram，再按需切换。

```sh
t3-reminder configure --channel telegram
t3-reminder switch telegram
t3-reminder status
t3-reminder switch slack
```

- `configure --channel slack` 或 `configure --channel telegram` 只更新对应渠道，保留当前选择、另一个渠道、两份 T3 授权、等待时间和模板。首次使用先运行 `configure`。更新正在使用的渠道后需要重启。
- `switch` 检查目标配置和引用的变量，不发送消息。目标缺失或校验失败时保留原选择。要验证实际投递，可显式运行 `test slack` 或 `test telegram`，测试任一已配置渠道都不会改变当前选择。
- macOS 上，切换会自动重启正在运行的登录后台并确认加载结果。**重启会清空待发提醒，已发出的旧按钮会失效**，已经开始发送的消息仍可能到达原渠道。无法确认时程序尝试恢复原选择和后台，遇到并发修改不会覆盖新配置。恢复失败时请检查 `status` 和 `service`，核对配置后重新启用后台。
- 后台未运行时，选择在下次启动生效。前台运行的进程需要手动重启。重复选择同一渠道不会触发重启。
- `status --json` 和 `switch <渠道> --json` 的 `configuredChannels` 列出已配置渠道，`activeChannel` 是保存的选择，`loadedChannel` 是进程实际加载的渠道。`loadState` 可为 `loaded`（匹配当前配置版本）、`restart-required`（仍在使用旧配置）、`stopped`（未运行）或 `unknown`（无法确认）。仅编辑未启用渠道也会产生新配置版本。变量本身轮换不会改变这个版本号。

## 按变量名读取渠道配置

每项独立选择直接输入或变量引用。已经有 Slack 配置时，可以用下面的命令保存两个变量名。请先在当前环境中提供对应的值。

```sh
t3-reminder configure --channel telegram --stdin <<'JSON'
{
  "telegram": {
    "botToken": { "env": "MY_BOT_TOKEN" },
    "chatId": { "env": "MY_CHAT_ID" }
  }
}
JSON
```

Slack 可传入 `{"slackWebhook":{"env":"MY_SLACK_WEBHOOK"}}`。变量名由字母、数字和下划线组成，不能以数字开头。只读指定名称，不做字符串插值。配置只保存引用，运行时只读取所选渠道需要的变量，缺失、空白或格式错误会提示对应字段和变量名。两份 T3 只读 Token 和可选的回复 Token 仍须直接填写。

**macOS 登录后台不会自动加载终端的 `~/.zshrc`。** 默认从进程环境取值。如果只有终端能读到这些变量，可在配置时指定私有文件的绝对路径，例如 `"envFile": "/Users/me/.config/t3-reminder/notify.env"`。该项与 `telegram`、`slackWebhook` 同级。下面是文件内容示例。

```dotenv
MY_BOT_TOKEN=123456:REPLACE_ME
MY_CHAT_ID=123456789
MY_SLACK_WEBHOOK=https://hooks.slack.com/services/TEAM/CHANNEL/SECRET
```

- 指定文件后，所有引用只从该文件读取，前台和后台使用同一来源。程序用 Node 的 `util.parseEnv` 解析，不执行 Shell 命令。另一渠道也使用变量时，单独配置渠道不会更改共享来源。要更改共享路径，请使用完整的 `configure --stdin`。
- 文件由你维护，仍为明文，请勿提交。使用不超过 64 KiB 的普通文件，macOS 和 Linux 上须归当前用户所有，建议权限 `0600`，不要用符号链接。Windows 上请限制文件访问权限。更新值后重启前台或后台，无需重新配置。
- 修改变量可能改变提醒接收者，请先确认新目标可信。启用 Telegram 按钮回复后，如果引用指向不同的机器人或聊天，普通提醒仍会投递到新目标，按钮回复会暂停。核对目标后运行 `configure --channel telegram` 重新确认并重启。

## Telegram 单选按钮回复

在专属机器人的私聊中，你可以直接点击 T3 提供的选项（例如 Yes / No）。只有单个结构化单选题会出现按钮。多选、多个问题、自由输入、审批、普通对话和无法完整显示的题目仍需回到 T3 处理。群组仅支持通知。

1. 确认目标私聊的 Chat ID 属于你本人。机器人的消息接收必须由本程序独占。请勿与已有 Webhook 或其他长轮询程序共用机器人。
2. 保留原来两份只读 Token。在运行 T3 的电脑上为回复单独签发一份短期 MCP Token。例如下方命令签发 7 天的凭据，请自行管理到期和撤销。
3. 运行 `t3-reminder configure`，选择 Telegram 私聊，启用单选回复并粘贴 Reply Token。改用其他机器人、聊天或 T3 地址时需重新确认并输入凭据。关闭时重新配置并选择 No。
4. 运行 `t3-reminder status` 检查，再重新启动前台监听或运行 `t3-reminder service restart`。在 T3 发起一个无副作用的单选问题，等到提醒时间后点击选项，在 T3 核对答案。

```sh
t3 auth session issue --subject mcp-client --scope orchestration:operate --ttl 7d --label notify-reply --token-only
```

**注意权限和隐私。** 操作凭据可用于更多 T3 会话操作，程序仅用它检查工具和提交指定问题的答案。机器人私聊的接收者可以选择答案。即使关闭结果预览，开启交互后仍会将题目、选项和说明发到 Telegram。请保护本地配置、Telegram 账号和机器人凭据。需要立即停用时，请停止服务并撤销操作凭据。

- `status` 检查 MCP 凭据能否列出提问工具、机器人是否配置了 Webhook，不消费 Telegram 更新，也不提交答案。写权限和目标会话权限在实际提交时核验。发现占用冲突或回复授权被拒后，交互暂停并尝试告警，普通提醒继续。修复后重启生效。
- 按钮的关联只保存在内存中，有效期 24 小时，重启后旧按钮失效。在其他设备处理后，程序会在收到处理事件或补查确认时尝试更新原消息。如果点击后收到「提交未确认」提示，请在 T3 核对。程序不会自动重发答案。
- 使用 `configure --stdin` 时，将 `replyToken` 放在 `telegram` 对象内，与 `botToken` 和 `chatId` 同级。省略时保持单向通知。

## 在 macOS 后台运行

如果前台正在监听，先按 `Ctrl+C`，再运行：

```sh
t3-reminder service enable
t3-reminder service
```

状态显示 `Running`（运行中）后就可以关闭终端。以后登录这台 Mac 时会自动启动。`service` 等同于 `service status`，只检查本机进程和登录项。`status` 还会检查 T3 连接与授权。进程运行中不代表通知一定能送达。

`service enable` 和 `service restart` 会确认 macOS 已报告进程运行，未确认时返回错误。重启保留登录项并清空原有待发提醒，不会自行启用尚未安装的服务。运行 `t3-reminder service disable` 停止后台提醒并取消登录自启。Linux 和 Windows 用户可以用 `run` 前台运行。

## 在脚本中使用

`status`、`switch <渠道>`、`service` 及其子命令、`test slack` 和 `test telegram` 支持在命令后加 `--json`。例如 `t3-reminder status --json` 的 `snapshot.ok` 和 `events.ok` 分别表示两项连接检查是否通过。`t3-reminder service --json` 的 `running` 表示后台进程是否在运行。JSON 使用固定英文字段，无终端颜色。普通终端可设置 `NO_COLOR=1` 关闭颜色。渠道测试即使带有 `--json` 也会真实发送测试消息。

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

Telegram 单渠道的完整配置示例如下，直接填写 Chat ID 时要用字符串。

```json
{
  "origin": "http://127.0.0.1:3773",
  "telegram": { "botToken": "123456:REPLACE_ME", "chatId": "123456789" },
  "stateToken": "STATE_TOKEN",
  "eventsToken": "EVENTS_TOKEN"
}
```

**不带 `--channel` 的 `configure --stdin` 会覆盖整份配置**，遗漏的渠道将被移除。可以同时填写 `slackWebhook` 和 `telegram`，此时必须加上 `"activeChannel": "slack"` 或 `"activeChannel": "telegram"`。两个渠道都可省略等待时间，使用默认值。旧版成对的 `stateSession` 和 `eventsSession` 仍可导入。

## 调整提醒

- **改频道或等待时间**：重新运行 `t3-reminder configure`。
- **改消息内容**：首次启动监听会生成带注释的 `templates.yaml`。macOS 默认放在 `~/Library/Application Support/t3-code-notify/`。默认情况下，结果提醒会把该轮最后一条已完成的 AI 回复发到目标聊天。Telegram 超长预览会截断以适配单条消息的 4096 字符限制。如果只想收到提示，把模板中的 `result.showPreview` 设为 `false`。
- **让修改生效**：前台按 `Ctrl+C` 后重新运行 `run`；后台运行 `t3-reminder service restart`。

如果以前用旧命令启用过后台服务，升级前先运行 `t3-code-notify service disable`，再运行 `npm uninstall -g t3-code-notify`。安装新包后，用 `t3-reminder service enable` 恢复后台提醒。新版沿用原配置和通知模板。

## 暂时无法确认状态

同一次提问中，Gemini 等模型可能先汇报进度，再由后台任务唤起后续回合。到期检查时，如果 T3 显示仍在执行或有未完成的后台任务，程序会等待（长期监控任务除外）。如果后台任务已唤起新回合，程序会取消之前的进度提醒。审批和提问提醒照常处理。

如果 T3 暂时无法提供会话摘要、确认结果是否已读或确认请求是否仍待处理，程序会继续等待。连续失败时，重试间隔从 1 秒逐步增加到最多 30 秒。T3 事件流重连后，会立即复查已经到期的提醒。渠道限流时仍按服务端指定的时间等待。

在终端设置 `T3_NOTIFY_DEBUG=1` 后启动 `run`，可以查看每次补查的耗时、读取及失败的会话数量和待投递条数。默认关闭，统计不包含会话标识、消息内容或凭据。

## 渠道拒收提醒

如果渠道因消息格式错误拒收某条提醒，程序会跳过该条并继续发送后续提醒。如果 Webhook 或 Bot Token 失效、聊天不存在或机器人没有发言权限，程序会暂停向该频道发送。修复配置或权限后，按上面的步骤重启提醒程序。

## 授权到期或失效

Token 的生成、有效期、更新和撤销由你负责。提醒程序不调用 T3 CLI，不根据本地日期判断是否过期，也不提供到期前通知。已有两份 Token 的配置可继续使用，旧到期字段会被忽略。运行期间读取状态或事件收到 T3 的 401 或 403 拒绝后，程序暂停普通提醒，提示重新配置，并尝试向所选渠道 发出一次告警。

如果旧配置只有 `stateToken`，还需要一份用于 MCP 事件的 `eventsToken`。按上面的步骤准备两份不同的只读 Token，运行 `t3-reminder configure`。原来的地址、Webhook 和等待时间可按回车沿用，两个 Token 都需要输入。无需删除 `config.json`。用 `t3-reminder status` 确认两项连接都正常，再用 `t3-reminder service` 查看 macOS 后台服务。未启用时运行 `t3-reminder service enable`，已启用时运行 `t3-reminder service restart`。

请自行生成新的只读 Token，运行 `t3-reminder configure` 输入凭据并用 `t3-reminder status` 检查。然后重启前台 `run` 或运行 `t3-reminder service restart`。暂停期间的旧事项不会在重启后补发。

授权告警的去重记录跨进程保留。回执不明或发送中崩溃时不重发，以避免重复打扰；确定未发出或被限流时才重试。渠道告警可能漏发，可用 `status` 主动检查授权。

## 卸载

先停止前台监听或关闭已启用的后台服务，再运行：

```sh
npm uninstall -g @yoozo/t3-reminder
```

本机配置会保留，方便以后重装。卸载不会撤销 Token。如果不再使用，请自行在 T3 撤销两份只读 Token 和已签发的回复 Token，并妥善处理本机配置和备份。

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
