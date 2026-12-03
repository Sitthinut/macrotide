import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";

type Streamed = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"];
type Part = Streamed extends ReadableStream<infer P> ? P : never;

export const REPLY_TEXT = "Your fees are low.";

const REPLY: Part[] = [
  { type: "text-start", id: "1" },
  { type: "text-delta", id: "1", delta: REPLY_TEXT },
  { type: "text-end", id: "1" },
  {
    type: "finish",
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 700, noCache: 700, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 300, text: 300, reasoning: 0 },
    },
  },
];

/** A model that waits for `gate`, then answers for 1000 tokens (or fails, if `gate` does). */
export const replyAfter = (gate: Promise<void> = Promise.resolve()): MockLanguageModelV3 =>
  new MockLanguageModelV3({
    doStream: async () => {
      await gate;
      return { stream: convertArrayToReadableStream(REPLY) };
    },
  });

/**
 * A model that reads the plan first, for 1000 tokens, and then never answers. It
 * stops when told to, as a real provider does, unless it is `deaf`.
 */
export const stuckModel = (deaf = false): MockLanguageModelV3 => {
  let calls = 0;
  return new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      calls += 1;
      if (calls > 1) {
        return new Promise((_, reject) => {
          if (!deaf) abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
        });
      }
      const finish = REPLY[REPLY.length - 1];
      return {
        stream: convertArrayToReadableStream<Part>([
          { type: "tool-call", toolCallId: "1", toolName: "read_plan", input: "{}" },
          finish.type === "finish"
            ? { ...finish, finishReason: { unified: "tool-calls", raw: "tool_calls" } }
            : finish,
        ]),
      };
    },
  });
};

/** A promise and the call that settles it. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
