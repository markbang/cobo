import type { MessagePart } from "@cobo/protocol";

// Recognize affirmative receipts, not requests, file discussions or memory updates.
const file =
  /(?:文件|附件|文档|\[private\]|\.(?:md|csv|txt|html|json)\b|\b(?:file|attachment|document)\b)/i;
const memoryRequest =
  /^(?:请?(?:帮我)?(?:记住|(?:保存|更新|记录)?(?:我的?)?偏好)|(?:please\s+)?(?:remember\b|save my preferences?\b))/i;
const action =
  /^(?:我?已(?:经)?(?:为你|帮你)?(?:交付|写入|保存|导出|生成|创建|附上|上传)(?:了|完成|成功)?|(?:i(?:['’]ve| have)? )?(?:saved|wrote|written|delivered|attached|created|generated|exported)\b)/i;
const confirmation =
  /^(?:文件|附件|文档)\s*(?:已(?:经)?(?:生成|写入|保存|创建|交付|上传|就绪)|(?:生成|写入|创建|保存)(?:成功|完成))|^(?:the |your )?(?:file|attachment|document) (?:is |has been )?(?:ready|saved|created|attached|generated|delivered|written)\b/i;
const historical =
  /^(?:[在于](?:上(?:一?次|周|月)|昨天|前天)(?:的?交付(?:物)?[里中]?)?|(?:yesterday|in the (?:last|previous) delivery)\.?)$/i;
const webLink =
  /^\[(?!(?:file|answer|private)\]|cobo-)([\p{L}\p{N} _-]{1,80})\]\(https?:\/\/[^\s[\](){}<>]+\)/iu;

function receiptAt(text: string, partial = false) {
  for (const match of text.matchAll(/[^。！？!?；;\n]+/g)) {
    const end = text[match.index + match[0].length] ?? "";
    const line = match[0].trim().replace(/^[-+*] \[[ x]\]\s+/i, "");
    const link = line.match(webLink);
    if (link && receiptAt(link[1]) < link[1].length) return match.index;
    const sentence = line.slice(link?.[0].length).trimStart().replace(/[*`]/g, "");
    if (/[?？]/.test(end) || /(?:什么意思|指的是|了吗)/.test(sentence)) continue;
    const status = sentence.match(confirmation)?.[0];
    if (status) {
      if (historical.test(sentence.slice(status.length).trim())) continue;
      return match.index;
    }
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

function prosePrefix(text: string) {
  for (const marker of text.matchAll(/(^[ \t]*[-+*] \[[ x]\](?=[ \t]))|[[{<]/gim)) {
    if (marker[1] || webLink.test(text.slice(marker.index))) continue;
    return text.slice(0, marker.index);
  }
  return text;
}

export function agentText(text: string, partial: boolean) {
  const reply = text.replace(/^\s*\[answer\]\s*/i, "");
  if (!partial) return reply;
  // Structured blocks are decoded only after the authoritative turn is read back.
  const prefix = prosePrefix(reply);
  return prefix.slice(0, receiptAt(prefix, true));
}

function memoryAcknowledgment(task: string, text: string) {
  const verb = text.trim().replace(/[。.!！]+$/, "");
  return (
    memoryRequest.test(task.trim()) &&
    !file.test(task) &&
    /(?:写入|saved)$/i.test(verb) &&
    verb.match(action)?.[0] === verb
  );
}

export function assertInlineReply(parts: MessagePart[], task = "") {
  if (!parts.length || parts.every((part) => part.type === "markdown" && !part.text.trim()))
    throw new Error("Empty agent reply");
  if (
    parts.length === 1 &&
    parts[0].type === "markdown" &&
    memoryAcknowledgment(task, parts[0].text)
  )
    return;
  for (const part of parts) {
    if (part.type === "interaction" && part.spec.component.kind === "artifact")
      throw new Error("Unverified file card");
    const text = part.type === "markdown" ? part.text : part.spec.fallback;
    if (/\[(?:file|answer)\]/i.test(text) || receiptAt(text) < text.length)
      throw new Error("Unverified file receipt");
  }
}
