import type { InteractionSpec } from "@cobo/protocol";

function chunks(fallback: string, component: InteractionSpec["component"]) {
  const json = JSON.stringify({ version: 1, fallback, component });
  return ["<interac", "tion-json>", json.slice(0, 24), json.slice(24), "</interaction-", "json>"];
}

export function demoCards(text: string, locale: "zh-CN" | "en"): string[] | undefined {
  const zh = locale === "zh-CN";
  const input = text.trim();
  if (/^(方案对比|compare (plans|options)|plan comparison)$/i.test(input)) {
    return chunks(zh ? "晨报要快速浏览，还是深入阅读？" : "A quick scan or an in-depth briefing?", {
      kind: "comparison",
      title: zh ? "晨报方案" : "Briefing format",
      options: [
        {
          id: "short",
          label: zh ? "快速浏览" : "Quick scan",
          benefit: zh ? "一分钟读完" : "Read in one minute",
          tradeoff: zh ? "只列重点" : "Highlights only",
        },
        {
          id: "full",
          label: zh ? "深入阅读" : "In depth",
          benefit: zh ? "附背景和建议" : "Context and recommendations",
          tradeoff: zh ? "约需五分钟" : "About five minutes to read",
        },
      ],
    });
  }
  if (/^(多选|multi[- ]?select|multiple choice)$/i.test(input)) {
    return chunks(
      zh ? "晨报可选日程、待办和天气。" : "Choose calendar, tasks or weather for your briefing.",
      {
        kind: "multi",
        title: zh ? "晨报栏目" : "Briefing sections",
        options: [
          { id: "calendar", label: zh ? "日程" : "Calendar" },
          { id: "tasks", label: zh ? "待办" : "Tasks" },
          { id: "weather", label: zh ? "天气" : "Weather" },
        ],
      },
    );
  }
  if (/^(确认简报|confirm (brief|briefing))$/i.test(input)) {
    return chunks(zh ? "确认工作日 08:30 的简报？" : "Confirm the weekday briefing at 08:30?", {
      kind: "brief",
      title: zh ? "我的简报" : "My briefing",
      time: "08:30",
      parameters: [
        {
          id: "frequency",
          label: zh ? "频率" : "Frequency",
          options: [
            { id: "weekdays", label: zh ? "工作日" : "Weekdays" },
            { id: "daily", label: zh ? "每天" : "Daily" },
          ],
          optionId: "weekdays",
        },
      ],
    });
  }
  if (/^(晨报方案|晨报栏目|我的简报|Briefing format|Briefing sections|My briefing): /.test(input))
    return [zh ? "收到你的选择了。" : "Got your choice."];
}
