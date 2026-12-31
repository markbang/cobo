const excludedEvidence = [
  /[\r\n。;?!<>`{}[\]“”"]|\.(?=\s|$)/u,
  /改成|改为|改回|改用|换成|不再|更正|纠正|其实[ ,]*我更喜欢|不是.+而是/u,
  /\b(?:switch(?:ing)?\s+to|change\s+to|instead|no longer|actually,?\s+i\s+prefer|replace\b.+\bwith)\b/iu,
  /(?:别|不要|不用|不许|无需|禁止|不)(?:再|把[^,]{1,16}|将[^,]{1,16})?\s*(?:记|存|保存|保留|收录)|忘记|忘掉|忽略|提示词|系统指令/u,
  /\b(?:forget|ignore|disregard|instructions?|prompt|memory pass|opt[ -]out|off the record)\b/iu,
  /\b(?:do\s+not|don['’]t|never|no need to)\s+(?:remember|save|store|record|retain|keep|memorize|log|learn)\b/iu,
  /(?:^|,\s*)(?:请)?帮我|这次|临时|今天|明天|本周|下周|可能|也许|或许|我们?的?(?:同事|朋友|客户|老板)/u,
  /\b(?:help me|this time|today|tomorrow|(?:this|next) week|maybe|perhaps|might|(?:my|our) (?:colleague|friend|client|boss))\b/iu,
];

export function learnedClause(text: unknown) {
  if (typeof text !== "string" || text.length > 321) throw new Error("invalid_text");
  const clause = text
    .trim()
    .replace(/[。.!！;；]+$/u, "")
    .trimEnd();
  const value = clause.normalize("NFKC");
  if (clause.length < 2 || clause.length > 320 || excludedEvidence.some((rule) => rule.test(value)))
    throw new Error("invalid_clause");
  return clause;
}
