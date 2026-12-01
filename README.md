# t3-code-notify

在多台 PC 和 iPhone 之间切换 T3 会话时，只在漏看结果或仍有待办时收到 Slack 提醒。工具运行在 T3 Code v0.1.13 主机上，读取 T3 记录的查看进度和请求状态。手机锁屏、设备在线都不会触发提醒。客户机无需配置，也无需 T3 Connect。

## 安装与验证

在运行 T3 Code 的主机上准备 Node.js 24 和 npm。配置通知时还需要已启动的 T3 Code v0.1.13 和一个 Slack Incoming Webhook。普通用户无需安装 Volta。

**从本地源码安装（当前可验证）**。在包含本功能的 checkout 中运行：

```sh
npm ci
npm pack
npm install --global ./t3-code-notify-0.0.0.tgz
t3-code-notify --help
```

帮助应列出 `configure`、`status`、`test slack`、`run` 和 `service` 子命令。若终端找不到命令，在 macOS 或 Linux 上检查 `$(npm prefix -g)/bin` 是否在 PATH 中。开发者也可以用 `npm run build` 后的 `node dist/main.js` 调用这些命令。

**从 GitHub 安装（提交推送后可用）**。本功能尚未发布到 npm。待包含该功能的提交可在 GitHub 上访问后，可在一个空目录用 Git、Node.js 24 和 npm 打包该提交，再全局安装。把占位符换成该提交的完整 SHA，并使用 npm pack 输出的文件名：

```sh
npm pack 'git+https://github.com/yoozo/t3-code-notify.git#<完整提交SHA>'
npm install --global ./t3-code-notify-0.0.0.tgz
t3-code-notify --help
```

## 首次配置

```sh
t3-code-notify configure
t3-code-notify status
t3-code-notify test slack
t3-code-notify run
```

- **configure** 会提示输入本机 T3 地址、Slack Incoming Webhook 和两个等待时间，秘密输入已遮盖。默认从当前 T3 数据目录发现地址，并可选择调用本机 T3 CLI 签发两份 30 天的只读凭据，或导入各自通过官方 CLI 签发的完整 JSON 记录。通过签发记录核对身份和权限，使用时再次检查本机运行记录中的地址和进程。两者均应仅有 orchestration:read。修改主机地址、凭据失效或到期时重新配置；需要撤销旧会话时在 T3 授权管理里操作。
- **status** 分别验证普通只读接口和 MCP 的三种事件轮询能力。T3 离线、授权失败、缺少协议能力会返回非零退出码。空环境会提示尚无线程可供详情验证。状态查询不会创建队列或向 Slack 发消息。
- **test slack** 会向已保存的频道发送一次固定的测试消息。Slack 确认收件时退出码为 0，确定未发出或被明确拒收为 2，结果不明为 3。回执不明时请先查看频道。
- **run** 在前台监听事件，按 Ctrl+C 停止。默认等 5 分钟再检查该轮结果是否已读，等 1 分钟再按请求 ID 检查审批或提问是否仍待处理。每次启动都只跟踪本次运行期间完成的回合和新发出的请求。T3 暂时离线时，程序等待重连。
- 配置保存在当前用户的平台数据目录下，写入私有文件 `config.json`，保存成功后原子替换。凭据以明文保存，依靠用户目录权限保护。可用 T3_NOTIFY_DATA_DIR 指定私有数据目录。T3CODE_HOME 和 T3_CLI_PATH 可分别指定 T3 数据目录与本机 CLI 路径。
- 自动化配置使用 `configure --stdin` 读取一份 JSON，必填 origin、slackWebhook。可选 stateSession、eventsSession（成对提供普通及 MCP 只读签发 JSON，保留 sessionId、token、subject、scopes、expiresAt），以及 resultDelaySeconds、inputDelaySeconds（默认 300、60）。不要将凭据写进命令参数或共享文件。省略两份签发记录 即请求本机签发，要求地址与 T3CODE_HOME 的运行记录一致。

从 SQLite 版升级时，先停止旧版前台或后台进程，再安装新版并运行一次 `configure`。新版不读取或删除旧数据库，旧版排队的提醒不会迁移。

### Windows 首次配置

如果 T3 提供的是 `t3.cmd`，可在 PowerShell 中手动签发两份凭据。下面使用默认 T3 数据目录；如果设置了 `T3CODE_HOME`，请使用同一个目录。

```powershell
$t3Dir = if ($env:T3CODE_HOME) { $env:T3CODE_HOME } else { Join-Path $HOME '.t3' }
t3.cmd auth session issue --base-dir $t3Dir --scope orchestration:read --ttl 30d --label notify-state --json
t3.cmd auth session issue --base-dir $t3Dir --scope orchestration:read --ttl 30d --label notify-events --subject mcp-client --json
```

在自己的终端运行 `t3-code-notify configure`，在自动签发提示处选择否。按顺序粘贴两份单行 JSON（普通只读、MCP 事件），然后运行 `t3-code-notify status` 检查连接。这两份输出包含凭据，请勿转发。

## macOS 登录后在后台运行

在运行 T3 的 Mac 上，用平时运行 T3 的用户登录桌面，完成上面的安装和配置。如果前台的 `run` 还在运行，先按 Ctrl+C。然后在同一用户的终端执行：

```sh
t3-code-notify service enable
t3-code-notify service status
```

看到“运行中”后即可关闭终端。当前用户下次登录桌面时，macOS 会再次启动同一个 `run`。T3 稍后启动时，提醒程序会继续重连。Linux 和 Windows 可用 `run` 前台运行。

每位用户有一个登录启动项。启用时会记录 Node、CLI 和本次配置数据目录的绝对路径；如果配置时指定了 `T3_NOTIFY_DATA_DIR` 或 `T3CODE_HOME`，启用时也要指定相同的目录。凭据保存在私有配置文件中。移动 CLI、更换 Node 或切换数据目录后，重新运行 `service enable`。重新配置凭据或等待时间后，依次运行 `service disable` 和 `service enable` 以载入新配置。

停止后台进程并取消下次登录启动：

```sh
t3-code-notify service disable
t3-code-notify service status
```

此时应显示“未启用”。配置保留，本次待发提醒随进程退出清空。

## 卸载

如果启用过后台服务，请先运行 `t3-code-notify service disable`。

```sh
npm uninstall --global t3-code-notify
```

使用自定义 prefix 安装时，卸载也要传入相同的 `--prefix`。卸载会移除命令，保留用户数据，方便重装。要彻底清理，可先在 T3 授权管理中撤销两份会话，按需在 Slack 撤销专用 webhook，再删除 `T3_NOTIFY_DATA_DIR` 指定的专用目录或默认用户数据目录中的 `t3-code-notify` 数据。macOS 默认目录为 `~/Library/Application Support/t3-code-notify`，Linux 为 `${XDG_DATA_HOME:-$HOME/.local/share}/t3-code-notify`。

## 本地验证

开发时在仓库根目录运行 `npm ci`。首次使用先运行 `npm run configure` 完成配置，然后运行 `npm run dev` 启动前台监听。两个开发命令通过 tsx 直接执行 TypeScript 源码，无需先运行 build。按 Ctrl+C 停止；修改源码后重新运行即可。

在开发仓库运行 `npm ci` 后，照常用 `git add` 选择要提交的改动。提交时，Lefthook 调用 Biome 整理暂存的源码、测试、JSON、Markdown 和 YAML，并将格式化结果放进本次提交。同一文件中尚未暂存的修改会保留在工作区。格式化失败时提交会停下，修正并重新暂存后即可再提交。如果 npm 跳过了安装脚本，在仓库根目录运行一次 `npm exec -- lefthook install`。

需要整理整个项目时运行 `npm run format`。CI 运行 `npm run format:check`，遇到格式差异就报错。npm 锁文件由 npm 生成，构建产物和本地任务笔记均跳过。

使用 VS Code 时，可以安装官方 Biome 扩展（`biomejs.biome`），将它设为 JavaScript、TypeScript 和 JSON 的默认格式化工具，再启用 Format On Save。其他支持 EditorConfig 的编辑器也会读取项目的缩进、换行和文件末尾规则。

运行 `npm run typecheck`、`npm run lint`、`npm run format:check` 和 `npm test`。集成测试使用隔离的数据目录、模拟 T3 和本地 Slack 接收端。开发者在 macOS 或 Linux 可运行 `npm run test:install`，分别用本地 Git 的已提交 HEAD 和当前源码生成的 tarball 安装到两个空 prefix，在仓库外调用命令并卸载。

## 什么时候提醒

| 事项         | 默认等待              | 到期时怎么判断                                                                     |
| ------------ | --------------------- | ---------------------------------------------------------------------------------- |
| 一轮运行结束 | 从该轮结束起等 5 分钟 | 任何设备的会话查看时间达到该轮结束时间，就取消提醒。确认仍未读时，该轮提醒一次。   |
| 审批或提问   | 从请求发出起等 1 分钟 | 按请求 ID 复查。已处理或失效就取消。即使用户打开过会话，只要仍待处理，就提醒一次。 |

两个等待时间可通过 configure 分别调整。每轮独立计时，包括同一线程连续运行的情况。例如，用户正在看 B 时，A 到期仍未读，应照常提醒。判断只需查看进度和请求状态，无需收集设备空闲、锁屏状态或回复长度。

### 自定义 Slack 提醒模板

默认有三种卡片：💬 回复结束（`result`）、✋ 等待审批（`approval`）、❓ 等待回答（`question`）。每张卡片先显示标题，再列出项目名、可点击的会话标题和事件发生的北京时间，最后用引用样式显示提醒原因。项目名缺失时省略该行。会话入口使用 T3 的 t3code:// 深链接，需要设备支持打开对应环境；缺少环境标识时显示普通文字。缺少标题时显示「查看会话」。回复结束提醒默认在引用区显示本轮最后一条已完成的 AI 回复，最多取前 120 个字符。频道成员可以看到会话标题和这段原文。找不到对应回复时使用模板说明。需要关闭正文预览时，在 templates.json 中设置 `{"result":{"showPreview":false}}`。审批和提问使用各自的模板说明。

要改文案，在 `config.json` 旁边新建 `templates.json`。macOS 默认位置是 `~/Library/Application Support/t3-code-notify/templates.json`。例如，只改审批提醒：

```json
{
  "approval": {
    "title": "✋ 有一项审批等你确认",
    "detail": "回到 T3 会话，就能查看并处理这项审批。"
  }
}
```

只填写想改的类别和字段即可。标题限单行、最多 150 个字符，说明最多 500 个字符。文案会原样发到 Slack，请只填写适合频道成员看到的内容。下次启动时生效。前台可按 Ctrl+C 后重新运行 `t3-code-notify run`，后台可依次执行 `t3-code-notify service disable` 和 `t3-code-notify service enable`。

### 扩展与目录组织

- 新增通知渠道时，应能沿用同一套计时、已读判断、请求复查和去重规则。例如，增加第二个渠道只需要接入消息投递。
- 延迟提醒 CLI 使用 TypeScript 开发，运行环境为 Node.js 24，仅开发环境使用 Volta 固定 Node.js 版本。普通用户安装和运行 CLI 无需 Volta。
- 优先复用项目已有能力和维护良好的开源依赖。选型时同时考虑协议兼容性、安装步骤和后续维护成本。
- 首版采用单包 CLI，按提醒规则、T3 接入、内存队列、投递和自启动划分模块。开发前先查可复用的 Node.js 能力与 npm 包。见[目录设计与选包约定](docs/architecture.md)。

### 什么时候会清空提醒

- **T3 暂时断开，提醒程序仍在运行。** 队列保留原截止时间；重连后复查到期事项，尽可能从 T3 当前可见或已知线程的快照找回本次运行期间的事件。状态查不清时继续等。
- **提醒程序退出、重启或电脑重启。** 队列、游标、去重、限流和暂停记录全部清空。再次启动只监听新事项，不补发上次或停机期间的提醒。比如 10:00 发起的审批到 10:02 仍待处理，10:01 重启程序后，这条旧审批会跳过。
- 同一运行期间，Slack 回执不明的事项停止重发。明确未发出的网络故障和限流会在复查后重试。Slack 明确拒收会暂停该渠道，前台会提示修复后重启。
- 每个数据目录允许一个运行实例。强制终止留下的临时锁约 10 秒后可重新获取。配置保存在磁盘，正常重启无需再次配置。
