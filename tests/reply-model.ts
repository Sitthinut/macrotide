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

/** A promise and the call that settles it. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
