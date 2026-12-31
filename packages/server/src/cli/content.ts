import type { outputFilter } from "../cohub/output";

const internals =
  /<\/?interaction-json|\bMod\b|\bcobo\s+(?:say|tell|report|steer|spawn|wake|notify|card|inbox|loop|worker|preferences)\b|\/api\/internal\/|\b(?:toolCallId|toolResult|tool_use|tool_result|stdout|stderr)\b\s*["':=]|(?:^|[^a-z0-9])(?:space|session|turn)[_-]?id(?:$|[^a-z0-9])/iu;
const privateData =
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{6,}|\b(?:akia|asia)[a-z0-9]{16}\b|:\/\/[^\s/]+:[^\s/]+@|(?:password|passwd|passphrase|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|cookie|密码|密钥|口令|令牌|验证码)["']?\s*[:=：]\s*\S|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;

export function publicContent(text: string, clean: ReturnType<typeof outputFilter>) {
  const value = text.normalize("NFKC");
  return (
    text.isWellFormed() &&
    !text.includes("\0") &&
    !internals.test(value) &&
    !privateData.test(value) &&
    clean(text) === text &&
    (value === text || clean(value) === value)
  );
}
