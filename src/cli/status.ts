import { serviceStatus } from "../autostart/launch-agent.js";
import type { Config } from "../config.js";
import { status } from "../t3/status.js";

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
  console.log(serviceStatus());
  return exitCode;
}
