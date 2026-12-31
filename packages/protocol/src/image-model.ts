function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function supportsPrompt(data: unknown, model: string, prompt: string) {
  if (
    !record(data) ||
    data.schema !== "neta.generation.model.v1" ||
    data.model !== model ||
    data.category !== "image" ||
    !record(data.content) ||
    !Array.isArray(data.content.input)
  )
    return false;
  const inputs: unknown[] = data.content.input;
  const text = inputs.filter((input) => record(input) && input.type === "text");
  if (text.length !== 1 || !record(text[0])) return false;
  const [spec] = text;
  return (
    !spec.roleRequired &&
    (spec.min === undefined || (typeof spec.min === "number" && spec.min <= 1)) &&
    (spec.max === undefined || (typeof spec.max === "number" && spec.max >= 1)) &&
    (spec.maxChars === undefined ||
      (typeof spec.maxChars === "number" && spec.maxChars >= prompt.length)) &&
    inputs.every((input) => input === spec || (record(input) && input.required === false))
  );
}
