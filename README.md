# t3-reminder

在手机和电脑之间切换 T3 Code 会话时，容易漏看刚完成的回复，或忘记处理审批。t3-reminder 在运行 T3 的电脑上检查会话状态，把仍需你关注的事项发到 Slack。其他电脑和手机无需安装。

| 发生了什么        | 默认什么时候收到提醒                                                         |
| ----------------- | ---------------------------------------------------------------------------- |
| AI 完成一轮回复   | 5 分钟后，如果 T3 记录显示你还没看过这一轮，就提醒一次。任何设备上看过都算。 |
| T3 发来审批或提问 | 1 分钟后，如果这项请求还在等你处理，就提醒一次。只打开会话仍会收到提醒。     |

## 用 npm 安装

在**运行 T3 Code 的电脑**上准备 Node.js 24 和 npm。当前适配 T3 Code v0.1.13。

```sh
npm install -g @yoozo/t3-reminder
t3-reminder --help
```

## 第一次使用

1. 启动 T3 Code，准备一个指向目标 Slack 频道的 [Incoming Webhook](https://api.slack.com/messaging/webhooks)。
2. 运行 `t3-reminder configure`，按提示连接本机 T3、填入 Webhook，并设置两种等待时间。第一次可以直接接受默认时间。
3. 运行 `t3-reminder status` 检查 T3 连接，再运行 `t3-reminder test slack`。目标频道应收到一条测试消息。
4. 运行 `t3-reminder run` 开始监听。保持终端打开，按 `Ctrl+C` 即可停止。

**想验证第一条自动提醒？** 启动监听后，在 T3 发起一轮新任务，然后切到其他会话。等这轮回复完成，再等满配置的时间。如果一直没打开原会话，Slack 就会收到提醒。程序只跟踪本次运行期间的新事项，退出或重启会清空待发提醒。

## 在 macOS 后台运行

如果前台正在监听，先按 `Ctrl+C`，再运行：

```sh
t3-reminder service enable
t3-reminder service status
```

状态显示“运行中”后就可以关闭终端。以后登录这台 Mac 时会自动启动。要停止后台提醒并取消登录自启，运行 `t3-reminder service disable`。Linux 和 Windows 用户可以用 `run` 前台运行。

## 调整提醒

- **改频道或等待时间**：重新运行 `t3-reminder configure`。
- **改 Slack 消息内容**：首次启动监听会生成带注释的 `templates.yaml`。macOS 默认放在 `~/Library/Application Support/t3-code-notify/`。默认情况下，结果提醒会把该轮最后一条已完成的 AI 回复发到目标频道，频道成员都可以看到。如果只想收到提示，把模板中的 `result.showPreview` 设为 `false`。
- **让修改生效**：前台按 `Ctrl+C` 后重新运行 `run`；后台依次运行 `service disable` 和 `service enable`。

如果以前用旧命令启用过后台服务，升级前先运行 `t3-code-notify service disable`，再运行 `npm uninstall -g t3-code-notify`。安装新包后，用 `t3-reminder service enable` 恢复后台提醒。新版沿用原配置和通知模板。

## 授权到期或失效

自动签发的 T3 只读授权有效期为 30 天。任一授权到期，或 T3 拒绝授权时，程序暂停普通提醒，终端提示重新配置，并尝试向 Slack 发出一次告警。`status` 会显示暂停或授权错误；后台进程仍在不代表提醒可正常发送。

重新运行 `t3-reminder configure` 并签发新授权；如果提示沿用原授权，选择不沿用。然后重启前台 `run`，或依次运行 `service disable`、`service enable`。暂停期间的旧事项不会在重启后补发。

授权告警的去重记录跨进程保留。回执不明或发送中崩溃时不重发，以避免重复打扰；确定未发出或被限流时才重试。Slack 告警可能漏发，可用 `status` 主动检查授权。

## 卸载

先停止前台监听或关闭已启用的后台服务，再运行：

```sh
npm uninstall -g @yoozo/t3-reminder
```

本机配置会保留，方便以后重装。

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
