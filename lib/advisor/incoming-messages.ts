// What a chat request may put in front of the model. The browser sends the
// conversation back on each turn, so its messages are untrusted: only what the
// composer can produce is kept, and rebuilt field by field.
//
// The AI SDK downloads any file part that names a URL, and knows many more part
// types (tool results, reasoning, provider options) than the turn's token ceiling
// counts. None of those has a reason to come from a client.
import type { ModelMessage, UIMessage } from "ai";
import { isImageFilePart, isObj } from "./image-turn";

type TextPart = { type: "text"; text: string };
type ImagePart = { type: "file"; mediaType: string; url: string };

function textPart(part: unknown): TextPart | null {
  return isObj(part) && part.type === "text" && typeof part.text === "string"
    ? { type: "text", text: part.text }
    : null;
}

/** An attached picture: its bytes come along as a data URL, so nothing is fetched. */
function imagePart(part: unknown): ImagePart | null {
  if (!isObj(part) || !isImageFilePart(part)) return null;
  const { mediaType, url } = part as { mediaType: string; url?: unknown };
  return typeof url === "string" && url.startsWith("data:")
    ? { type: "file", mediaType, url }
    : null;
}

/**
 * The user's and the Advisor's messages with their text and attached pictures.
 * Everything else is left out. Text turns keep the plain `content` shape; a
 * conversation with any `parts` message uses that shape throughout, since the SDK
 * converts a list as a whole.
 */
export function acceptedMessages(raw: readonly unknown[]): UIMessage[] | ModelMessage[] {
  const messages = raw.filter(isObj).flatMap((m) => {
    const { role } = m;
    if (role !== "user" && role !== "assistant") return [];
    if (typeof m.content === "string" && !Array.isArray(m.parts)) {
      return [{ role, parts: [{ type: "text" as const, text: m.content }], plain: true }];
    }
    const list = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : null;
    if (!list) return [];
    const parts = list.flatMap((part) => textPart(part) ?? imagePart(part) ?? []);
    return [{ role, parts, plain: !Array.isArray(m.parts) }];
  });
  if (messages.every((m) => m.plain)) {
    return messages.map(({ role, parts }) => ({
      role,
      content: parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
    })) as ModelMessage[];
  }
  return messages.map(({ role, parts }) => ({ role, parts })) as UIMessage[];
}
