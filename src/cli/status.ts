import { serviceStatus } from "../autostart/launch-agent.js";
import type { Config } from "../config.js";
import { replyStatus } from "../reminders/replies.js";
import { status } from "../t3/status.js";
import { authorizationPaused } from "../reminders/authorization.js";
import { json, t } from "../language.js";
import { heading, indicator, row, version } from "./output.js";

type ServiceState = ReturnType<typeof serviceStatus>;

function serviceRows(state: ServiceState) {
  const failed = !state.running && !!state.lastExitCode;
  const activity = state.running
    ? indicator("ok", t("Running", "运行中"))
    : failed
      ? indicator("error", t("Failed", "运行异常"))
      : indicator(
          "warning",
          state.loaded
            ? t("Loaded, waiting to run", "已加载，等待运行")
            : state.installed
              ? t("Installed but not loaded", "已安装但未加载")
              : t("Not enabled", "未启用"),
        );
  row(t("Service", "后台服务"), activity);
  row(
    t("Start at login", "登录自启"),
    state.installed ? t("Enabled", "已启用") : t("Disabled", "未启用"),
  );
  if (state.pid) row(t("Process ID", "进程 PID"), state.pid);
  if (state.lastExitCode !== null)
    row(t("Last exit code", "上次退出码"), state.lastExitCode);
}

export function showService(state: ServiceState, feedback?: string) {
  if (json) {
    console.log(JSON.stringify({ version, ...state }));
    return;
  }
  heading();
  if (feedback) console.log(feedback);
  serviceRows(state);
  if (feedback) return;
  if (!state.installed || !state.loaded)
    console.log(
      t(
        "To enable, run t3-reminder service enable.",
        "运行 t3-reminder service enable 启用后台提醒。",
      ),
    );
  else if (!state.running)
    console.log(
      t(
        "Check t3-reminder status, then run t3-reminder service restart.",
        "运行 t3-reminder status 检查后，用 t3-reminder service restart 重启。",
      ),
    );
}

export async function showStatus(config: Config) {
  const [{ snapshot, events }, replies] = await Promise.all([
    status(config),
    replyStatus(config),
  ]);
  const paused = authorizationPaused(config);
  const service = process.platform === "darwin" ? serviceStatus() : null;
  const ok = snapshot.ok && events.ok && !paused && (replies?.ok ?? true);
  if (json) {
    console.log(
      JSON.stringify({
        version,
        ok,
        platform: process.platform,
        origin: config.origin,
        resultDelaySeconds: config.resultDelaySeconds,
        inputDelaySeconds: config.inputDelaySeconds,
        replies,
        snapshot,
        events,
        paused,
        service,
      }),
    );
    return ok ? 0 : 1;
  }
  heading();
  row("T3", config.origin);
  row(
    t("Result delay", "结果等待"),
    t(`${config.resultDelaySeconds}s`, `${config.resultDelaySeconds} 秒`),
  );
  row(
    t("Request delay", "请求等待"),
    t(`${config.inputDelaySeconds}s`, `${config.inputDelaySeconds} 秒`),
  );
  for (const [label, probe] of [
    [t("Read access", "普通只读"), snapshot],
    [t("MCP events", "MCP 事件"), events],
  ] as const) {
    row(label, indicator(probe.ok ? "ok" : "error", probe.message));
  }
  if (config.telegram)
    row(
      t("Button replies", "按钮回复"),
      replies
        ? indicator(replies.ok ? "ok" : "error", replies.message)
        : t("Disabled", "未启用"),
    );
  if (paused)
    console.log(
      indicator(
        "error",
        t(
          "Reminders paused. Supply new tokens with t3-reminder configure, then restart.",
          "提醒已暂停，请运行 t3-reminder configure 输入新 Token 并重启。",
        ),
      ),
    );
  if (service) serviceRows(service);
  else
    row(
      t("Service", "后台服务"),
      t(
        "macOS only. Use t3-reminder run.",
        "仅支持 macOS。可用 t3-reminder run 在前台运行。",
      ),
    );
  return ok ? 0 : 1;
}
