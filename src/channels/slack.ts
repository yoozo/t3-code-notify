import { request } from "node:https";

const rejected = new Set([
	"invalid_payload",
	"invalid_token",
	"action_prohibited",
	"channel_not_found",
	"channel_is_archived",
	"no_active_hooks",
	"no_service",
	"no_service_id",
	"no_team",
	"posting_to_general_channel_denied",
	"team_disabled",
	"user_not_found",
]);
export type Delivery = "confirmed" | "rejected" | "unknown";

export function testSlack(webhook: string): Promise<Delivery> {
	return sendSlack(webhook, "[测试] T3 延迟提醒连接成功");
}

export function sendSlack(webhook: string, text: string): Promise<Delivery> {
	return new Promise((resolve) => {
		let connected = false;
		const req = request(
			webhook,
			{
				method: "POST",
				agent: false,
				headers: { "Content-Type": "application/json" },
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const parts: Buffer[] = [];
				let size = 0;
				res.on("error", () => resolve("unknown"));
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > 4096) {
						resolve("unknown");
						res.destroy();
						return;
					}
					parts.push(chunk);
				});
				res.on("end", () => {
					const body = Buffer.concat(parts).toString().trim();
					if (status === 200 && body === "ok") resolve("confirmed");
					else if (
						status === 429 ||
						(status >= 400 && status < 500 && rejected.has(body))
					)
						resolve("rejected");
					else resolve("unknown");
				});
			},
		);
		const timer = setTimeout(() => req.destroy(new Error("deadline")), 8000);
		req.on("socket", (socket) =>
			socket.once("connect", () => {
				connected = true;
			}),
		);
		req.on("error", (err: NodeJS.ErrnoException) => {
			const beforeConnect =
				!connected &&
				[
					"ENOTFOUND",
					"EAI_AGAIN",
					"ECONNREFUSED",
					"ENETUNREACH",
					"EHOSTUNREACH",
				].includes(err.code ?? "");
			resolve(beforeConnect ? "rejected" : "unknown");
		});
		req.on("close", () => clearTimeout(timer));
		req.end(JSON.stringify({ text }));
	});
}
