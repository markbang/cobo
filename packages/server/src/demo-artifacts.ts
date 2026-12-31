import { registerArtifact } from "./artifacts";
import { MemoryFiles } from "./cohub/fake";
import { filesChanged } from "./demo-loops";
import type { Workspace } from "./service";

const sunrise = Buffer.from(
  "UklGRs4CAABXRUJQVlA4TMECAAAvZ8EvAC9AJEDyk8MMsBltPlLUtg30LpXiKvhSODaJLMDkHtycAyiKROY//ptEURLzIUGSJEmO3GAF7psQ97V5AZcFvADNu+z//4U7mCmRWUciov+Q3LYRJMkyKp2unr3uGx5azpf/fPlPiOtyT68sGzk2emM7fXbHLrtrj23YxcWxvzptcMewgtrJcQBqJ8NxgRhLgGNyIXYSHFhF6yQ4sEbrLD8u6IakCrIEOaYWSmc0GW0YbEfpufYRHQNRrnGWWDsGsiwJHAPtGHiZW3nsB/j4OffD+qboxQU+pi+Pmjjrxjso4qsf/6CHqwEigxqeBoiF6csUjvuNEI0Wuy1kPiqx1xgJEQVhEpaKIEpO9AAFUw2QMB+lQAJ5CoEMEiMDuJgaXMDGfCT/P2fdJJLlZtUssgNm7k0jX/Dyr3lUeGAlsZgV1gwZAJkUCULAznytWCY0mTpB9eIJK27myrMLFa/h3iyYXUo9sDzeLCfPmxTLgKVmg2JR/Wj5eV5TbiXfrSbPd3T03a8afk0drzv3izN1vG5P5Qi59dsEcHhIPMw4UPI+saDkN+OBRqRMRBB5CE9k/BifUicQXxpZhiOlwr+lw5e/hcI5MeJd5OtfmHFCssBeDhtbUmiGV7hiRko4td6MloQUasZLSoq8mQAsf257yw3Z8Pp5S05e8lyXHr7hfk0Cso/eTYDkJFUDsqWZBPkJb2VgWpqpQKXpUBP3NSlYlmZKlMWx1YJEMz3qb72bHAya6VGb9VaRcs36ZbyJtmE/RscOjuidHTtoIlmKn1DaUSl0cilTNkV2fNE4G3Zwhn9HKn0bdhCHuswS77jlbcMO/nC2YYdG3uguqchWGbkqJFOlpKlaWConRwUlqthPMLTZ5VDOW2G1rbumPpS0gxRda2CZPrUxpH7V7fAxGkri1Of10Vtimzavjv+dZAAA",
  "base64",
);

export async function demoArtifacts(ctx: Workspace, locale: "zh-CN" | "en"): Promise<void> {
  const files = ctx.space.files;
  if (!(files instanceof MemoryFiles)) throw new Error("Demo files require an offline workspace");
  const zh = locale === "zh-CN";
  const title = zh ? "周三晨报" : "Wednesday briefing";
  const focus = zh ? "先定封面，再送印。" : "Pick the cover before the print deadline.";
  const agenda = [
    { time: "09:30", task: zh ? "和编辑看两版封面" : "Review both covers with the editor" },
    { time: "11:00", task: zh ? "把定稿发给印厂" : "Send final artwork to the printer" },
    { time: "15:00", task: zh ? "去书店核对首发书单" : "Check the launch list at the bookshop" },
  ];
  const markdown = `# ${title}\n\n${focus}\n\n${agenda.map(({ time, task }) => `- **${time}**　${task}`).join("\n")}\n`;
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{color-scheme:light dark;font:16px/1.6 system-ui;margin:clamp(1rem,6vw,3rem)}
main{max-width:32rem;margin:auto}h1{font:600 2rem/1.2 serif}
p{display:flex;gap:1.5rem}time{font-variant-numeric:tabular-nums;color:light-dark(#275f52,#93d4c2)}
</style></head><body><main><h1>${title}</h1><strong>${focus}</strong>
${agenda.map(({ time, task }) => `<p><time>${time}</time>${task}</p>`).join("\n")}
</main></body></html>`;
  const turnId = crypto.randomUUID();
  const paths: string[] = [];
  const commits: Array<() => void> = [];
  for (const [name, mime, content] of [
    [`${title}.md`, "text/markdown", markdown],
    [zh ? "今日日程.json" : "Agenda.json", "application/json", JSON.stringify(agenda, null, 2)],
    [zh ? "日出封面.webp" : "Sunrise cover.webp", "image/webp", sunrise],
    [`${title}.html`, "text/html", html],
  ] as const) {
    const path = `deliverables/${turnId}/${name}`;
    files.put(path, new Blob([content]));
    commits.push(await registerArtifact(ctx, turnId, path, mime));
    paths.push(path);
  }
  ctx.db.transaction(() => {
    for (const commit of commits) commit();
  });
  ctx.feed.publish();
  await filesChanged(ctx, paths);
}
