import { InteractionSpec, type MessagePart, type Preferences } from "./contracts";

const open = "<interaction-json>";
const close = "</interaction-json>";
const limit = 64 * 1024;
const fallbackOnly = InteractionSpec.pick({ fallback: true }).strip();

function decode(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One instance per assistant message. Pass only incremental text, then finish even on interruption. */
export class InteractionParser {
  private readonly unavailable: string;
  private ordinal = 0;
  private pending = "";
  private inside = false;
  private malformedTag = false;
  private body = "";
  private quoted = false;
  private escaped = false;
  private finished = false;

  constructor(locale: Preferences["locale"]) {
    this.unavailable = locale === "zh-CN" ? "此卡片暂不可用。" : "This card is unavailable.";
  }

  push(chunk: string): MessagePart[] {
    if (this.finished) throw new Error("Message already finished");
    const parts: MessagePart[] = [];
    let markdown = "";
    for (const char of chunk) {
      if (this.inside && this.quoted) {
        this.consume(char);
        continue;
      }
      const marker = this.inside ? close : open;
      if (this.pending.length === marker.length - 1 && char !== ">") {
        if (/\s/.test(char)) continue;
        this.malformedTag = true;
        continue;
      }
      this.pending += char;
      if (marker.startsWith(this.pending.toLowerCase())) {
        if (this.pending.length === marker.length) {
          this.pending = "";
          if (this.inside) {
            parts.push(this.card(true));
          } else {
            if (markdown) parts.push({ type: "markdown", text: markdown });
            markdown = "";
            this.ordinal++;
          }
          this.inside = !this.inside;
        }
        continue;
      }
      // A mismatching '<' may itself start a delimiter in the next chunk.
      const carry = char === "<" ? "<" : "";
      const text = this.pending.slice(0, this.pending.length - carry.length);
      if (this.inside) this.consume(text);
      else markdown += text;
      this.pending = carry;
    }
    if (markdown) parts.push({ type: "markdown", text: markdown });
    return parts;
  }

  finish(): MessagePart[] {
    if (this.finished) return [];
    this.finished = true;
    if (this.inside) return [this.card(false)];
    return this.pending === "<" ? [{ type: "markdown", text: "<" }] : [];
  }

  private consume(text: string) {
    if (this.body.length <= limit) this.body += text;
    if (this.escaped) this.escaped = false;
    else if (this.quoted && text === "\\") this.escaped = true;
    else if (text.endsWith('"')) this.quoted = !this.quoted;
  }

  private card(closed: boolean): MessagePart {
    const body = this.body;
    this.body = "";
    const json = body.length <= limit ? decode(body) : undefined;
    const spec = InteractionSpec.safeParse(json);
    const actionable = closed && !this.malformedTag;
    this.malformedTag = false;
    // Only verified deliveries can create work cards, never streamed text.
    if (actionable && spec.success && spec.data.component.kind !== "work") {
      return { type: "interaction", blockId: `b${this.ordinal}`, spec: spec.data };
    }
    // A cut-off component may still have a complete, independently valid fallback prefix.
    const prefix = body.search(/,\s*"component"\s*:/);
    const partial = prefix < 0 ? undefined : decode(`${body.slice(0, prefix)}}`);
    const fallback = fallbackOnly.safeParse(json ?? partial);
    return { type: "markdown", text: fallback.success ? fallback.data.fallback : this.unavailable };
  }
}
