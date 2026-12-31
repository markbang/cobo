import type { MessagePart } from "@cobo/protocol";

// Recognize affirmative receipts, not requests, file discussions or memory updates.
const file = /(?:文件|附件|文档|\.(?:md|csv|txt|html|json)\b|\b(?:file|attachment|document)\b)/i;
const action =
  /^(?:我?已(?:经)?(?:为你|帮你)?(?:交付|写入|保存|导出|生成|创建|附上|上传)(?:了|完成|成功)?|(?:i(?:['’]ve| have)? )?(?:saved|wrote|written|delivered|attached|created|generated|exported)\b)/i;
const confirmation =
  /^(?:文件|附件|文档)\s*(?:已(?:经)?(?:生成|写入|保存|创建|交付|上传|就绪)|(?:生成|写入|创建|保存)(?:成功|完成))|^(?:the |your )?(?:file|attachment|document) (?:is |has been )?(?:ready|saved|created|attached|generated|delivered|written)\b/i;

function receiptAt(text: string, partial = false) {
  for (const match of text.matchAll(/[^。！？!?；;\n]+/g)) {
    const sentence = match[0].trim().replace(/[*`]/g, "");
    if (
      /[?？]/.test(text[match.index + match[0].length] ?? "") ||
      /(?:什么意思|指的是|了吗)/.test(sentence)
    )
      continue;
    if (confirmation.test(sentence)) return match.index;
    const verb = sentence.match(action)?.[0];
    if (!verb) continue;
    const target = sentence.slice(verb.length).trim();
    if (file.test(target.split(/[，,。]/, 1)[0].slice(0, 48))) return match.index;
    if (/(?:交付|写入|saved|delivered|attached)$/i.test(verb) && /^(?:[，,:：.]|$)/.test(target))
      return match.index;
    if (partial && /^(?:文|附)?$/.test(target)) return match.index;
  }
  return text.length;
}

export function agentText(text: string, partial: boolean) {
  const reply = text.replace(/^\s*\[answer\]\s*/i, "");
  if (!partial) return reply;
  // Structured blocks are decoded only after the authoritative turn is read back.
  const prefix = reply.split(/[[{<]/, 1)[0];
  return prefix.slice(0, receiptAt(prefix, true));
}

export function assertInlineReply(parts: MessagePart[]) {
  if (!parts.length || parts.every((part) => part.type === "markdown" && !part.text.trim()))
    throw new Error("Empty agent reply");
  for (const part of parts) {
    if (part.type === "interaction" && part.spec.component.kind === "artifact")
      throw new Error("Unverified file card");
    const text = part.type === "markdown" ? part.text : part.spec.fallback;
    if (/\[(?:file|answer)\]/i.test(text) || receiptAt(text) < text.length)
      throw new Error("Unverified file receipt");
  }
}
