export function publicContent(text: string): boolean {
  return text.isWellFormed() && !text.includes("\0") && !/<\/?interaction-json/iu.test(text);
}
