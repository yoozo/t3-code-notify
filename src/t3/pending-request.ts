import { z } from "zod";
import type { RequestRef } from "../channels/channel.js";
import { AuthorizationError, type Config } from "../config.js";
import { rpc } from "./client.js";

const tool = "t3_pending_request";
const option = z.strictObject({
  label: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[^\r\n]+$/),
  description: z.string(),
  value: z.string().min(1).optional(),
  preview: z.string().optional(),
});
const question = z.strictObject({
  id: z.string().min(1),
  header: z.string(),
  question: z.string().min(1),
  options: z.array(option).min(2).max(100),
  multiSelect: z.literal(false).optional(),
  minSelections: z.int().min(0).max(1).optional(),
  allowCustomAnswer: z.boolean().optional(),
  initialAnswer: z.string().optional(),
  required: z.boolean().optional(),
});
export type Question = z.infer<typeof question>;
export function answerValue(o: Question["options"][number]) {
  return o.value ?? o.label;
}

export async function checkReplyTool(config: Config, credential: string) {
  // A listing checks authentication and availability, not permission on a particular thread.
  const result = await rpc(config, "tools/list", {}, credential);
  return (
    Array.isArray(result.tools) && result.tools.some((t) => t?.name === tool)
  );
}

function content(result: Record<string, unknown>) {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const block =
    Array.isArray(result.content) &&
    result.content.length === 1 &&
    result.content[0];
  if (block?.type === "text" && typeof block.text === "string") {
    try {
      return JSON.parse(block.text);
    } catch {
      return;
    }
  }
}

export async function readQuestion(
  config: Config,
  ref: RequestRef,
): Promise<Question | undefined> {
  const result = await rpc(config, "tools/call", {
    name: tool,
    arguments: { action: "read", ...ref },
  });
  if (result.isError) return;
  const parsed = z
    .object({
      requestId: z.literal(ref.requestId),
      questions: z.tuple([question]),
    })
    .safeParse(content(result));
  if (!parsed.success) return;
  const q = parsed.data.questions[0];
  const labels = q.options.map((o) => o.label.trim());
  if (
    labels.includes("") ||
    new Set(labels).size !== labels.length ||
    new Set(q.options.map(answerValue)).size !== labels.length
  )
    return;
  return q;
}

export async function submitAnswer(
  config: Config,
  credential: string,
  ref: RequestRef,
  questionId: string,
  value: string,
) {
  const result = await rpc(
    config,
    "tools/call",
    {
      name: tool,
      arguments: {
        action: "respond",
        ...ref,
        answers: { [questionId]: value },
      },
    },
    credential,
  );
  const data = content(result);
  if (result.isError) {
    if (data?.code === "capability_denied")
      throw new AuthorizationError("Reply access denied");
    return "rejected";
  }
  return z.object({ sequence: z.int().nonnegative() }).safeParse(data).success
    ? "confirmed"
    : "unknown";
}
