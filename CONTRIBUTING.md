# 参与开发

开发环境使用 Node.js 24 和 npm。安装了 Volta 的开发者会自动使用包声明的版本；使用其他版本管理器也可以。

```sh
git clone https://github.com/yoozo/t3-code-notify.git
cd t3-code-notify
npm ci
npm run check
npm run test:install
```

`check` 与 CI 使用相同的类型、静态、格式和测试检查。`test:install` 另外验证实际 tarball 的安装、命令入口和卸载，以及已提交 HEAD 的 Git 安装。它会临时安装依赖，需要网络，所有安装均使用临时目录，不修改全局安装。

## 找到要改的位置

先读[目录与模块设计](docs/architecture.md)、[当前功能规格](docs/specs/reminders.md)和[术语表](GLOSSARY.md)。命令交互放在 `src/cli`；计时、复查和恢复编排放在 `src/reminders`；T3 协议读取与转换放在 `src/t3`；Slack、Telegram 投递和消息格式放在 `src/channels`。

单模块测试与源码放在一起，使用 `.test.mjs` 后缀。跨模块、进程和本地 HTTP 服务场景放在 `tests/integration`。测试读取编译后的代码，以下入口会先构建：

```sh
npm run test:unit
npm run test:integration
```

测试使用本地 T3、Slack、Telegram 和 launchctl 替身、临时用户目录，不需要真实凭据，也不会注册真实登录项。运行集成测试的环境需要允许监听 `127.0.0.1`；端口权限错误应与断言失败分开排查。平台测试默认使用真实平台，只有 macOS 服务测试显式模拟 macOS。

## 本地调试

`npm run configure` 配置源码版本，`npm run dev` 启动源码版本；后者没有自动重载，修改代码后需要重启。这些命令会使用本机 T3 和已配置的通知渠道。为避免覆盖日常配置，先使用单独的数据目录。

macOS/Linux：

```sh
export T3_NOTIFY_DATA_DIR="$PWD/.local-dev"
npm run configure
npm run dev
```

Windows PowerShell：

```powershell
$env:T3_NOTIFY_DATA_DIR = Join-Path $PWD '.local-dev'
npm run configure
npm run dev
```

同一数据目录只允许一个提醒进程。调试结束后可删除 `.local-dev`，其中包含私有配置，已从 Git 排除。测试和常规提醒使用不同的目录，不应混用。

## 提交修改

1. 在 issue 或 PR 中说明用户遇到的问题、预期行为和验证方法。公开讨论使用匿名示例，凭据及私人会话内容留在本机。
2. 改变公开行为时同步更新规格和 README；新增规则沿用术语表。稳定需求和验收清单应提交到仓库，历史临时研究笔记无需整份公开。
3. 运行 `npm run format`，再运行 `npm run check`。修改构建、包声明或发布流程时，再运行 `npm run test:install`。
4. PR 写明影响的平台和未完成的真实环境验收。跨设备查看同步和 macOS 登录自启按[验证清单](docs/validation.md)检查。

包发布由维护者按 README 的版本 tag 流程操作。贡献代码按项目的 MIT 许可证提供。
