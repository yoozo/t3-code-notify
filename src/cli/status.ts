import { serviceStatus } from "../autostart/launch-agent.js";
import type { Config } from "../config.js";
import { status } from "../t3/status.js";
import { authorizationPaused } from "../reminders/authorization.js";

export async function showStatus(config: Config) {
  console.log(
    "T3",
    config.origin,
    "· 等待秒数（结果/请求）",
    config.resultDelaySeconds,
    "/",
    config.inputDelaySeconds,
  );
  const exitCode = await status(config);
  const paused = authorizationPaused(config);
  if (paused)
    console.log(
      "提醒已暂停：请重新运行 configure 签发新授权，并重启提醒程序。",
    );
  console.log(serviceStatus());
  return paused ? 1 : exitCode;
}
