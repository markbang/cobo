import { normalizedContent, type outputFilter, privateData } from "../cohub/output";
import type { ContentReason } from "../errors";

const internals =
  /\bMod\b|\b(?:toolCallId|toolResult|tool_use|tool_result|stdout|stderr)\b\s*["':=]|(?:^|[^a-z0-9])(?:space|session|turn|worker|handoff)[_-]?id(?:$|[^a-z0-9])/iu;

export function contentRejection(
  text: string,
  clean: ReturnType<typeof outputFilter>,
): ContentReason | undefined {
  if (!text.isWellFormed() || text.includes("\0")) return "unsafe_content";
  const value = normalizedContent(text);
  if (/<\/?interaction-json/iu.test(value)) return "unsafe_content";
  if (privateData.test(value) || privateData.test(text)) return "credential";
  if (internals.test(value)) return "infrastructure";
  return clean.reason(text);
}

export function publicContent(text: string, clean: ReturnType<typeof outputFilter>) {
  return !contentRejection(text, clean);
}
