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
  /^\[(?!(?:file|answer|private)\]|cobo-)([\p{L}\p{N} _-]{1,80})\]\((?:https?:\/\/|\/w\/)[^\s[\](){}<>]+\)/iu;

function receiptAt(text: string, partial = false) {
  // Query punctuation inside a link must not turn its label into a question.
  text = text.replace(/\]\((?:https?:\/\/|\/w\/)[^\s[\](){}<>]+\)/giu, (dest) =>
    dest.replace(/[。！？!?；;]/g, "_"),
  );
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

const memoryTopic =
  /记忆|记住|记下|你还?记得|忘记|忘掉|(?:保存|更新|记录|查看|查询|列出|删除|清除)(?:了)?(?:我的?|哪些|什么)?偏好|我的偏好[是有](?:什么|哪些)|\b(?:remember|forget|memor(?:y|ies))\b|\b(?:show|list|save|update|delete|what are) my preferences?\b/i;
const literalRequest =
  /^(?:请?(?:帮我)?(?:翻译|复述|引用|原样输出)|(?:请?把|请?将).*(?:翻译|译成)|(?:please )?(?:translate|quote|repeat)\b)/i;

// Use the same phrases to hold incomplete stream prefixes and to trim the final turn.
const memoryReceipts = [
  "已记下",
  "已记下了",
  "我已记下",
  "我记下了",
  "记下了",
  "已记住",
  "已记住了",
  "记住了",
  "我记住了",
  "我会记住",
  "已保存你的偏好",
  "已保存偏好",
  "已写入记忆",
  "已更新记忆",
  "i'll remember that",
  "i will remember that",
  "i've saved your preference",
  "i've saved your preferences",
  "saved your preference",
  "saved your preferences",
  "saved to memory",
];
const receiptLength = Math.max(...memoryReceipts.map((phrase) => phrase.length));

function silentReply(reply: string, partial: boolean, task: string) {
  if (memoryTopic.test(task) || literalRequest.test(task)) return reply;
  const text = reply.trimStart();
  const head = text
    .slice(0, receiptLength + 1)
    .toLowerCase()
    .replaceAll("’", "'");
  if (partial && memoryReceipts.some((phrase) => phrase.startsWith(head))) return "";
  for (const phrase of memoryReceipts) {
    if (!head.startsWith(phrase)) continue;
    const rest = text.slice(phrase.length).replace(/^[ \t]+/, "");
    if (rest && !/^(?:[，。：！,:!\r\n]|\.(?=\s|$))/.test(rest)) continue;
    // A memory label must not turn a file claim such as “已写入记忆：plan.md” into plain prose.
    if (receiptAt(text) === 0) return partial ? "" : reply;
    const answer = rest.slice(1).trimStart();
    if (answer || partial) return answer;
    return /^[a-z]/.test(phrase) ? "OK." : "好的。";
  }
  return reply;
}

export function agentText(text: string, partial: boolean, task = "") {
  const reply = silentReply(text.replace(/^\s*\[answer\]\s*/i, ""), partial, task.trim());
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
    if (
      part.type === "interaction" &&
      (part.spec.component.kind === "artifact" || part.spec.component.kind === "work")
    )
      throw new Error("Unverified delivery card");
    const text = part.type === "markdown" ? part.text : part.spec.fallback;
    if (/\[(?:file|answer)\]/i.test(text) || receiptAt(text) < text.length)
      throw new Error("Unverified file receipt");
  }
}
