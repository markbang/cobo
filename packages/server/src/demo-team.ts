import type { BotProfile, InteractionAction } from "@cobo/protocol";
import { executive, label } from "./demo-chief";
import { delegate, direct, isProject } from "./demo-project";
import { confirmReview } from "./demo-review";
import { defaultPersona } from "./personas";
import type { Workspace } from "./service";
import { cardFor } from "./thread";

function specialist(bot: BotProfile, text: string, zh: boolean) {
  const focus = `${bot.role} ${bot.instructions}`;
  const excluded = [/发布|publish/i, /付款|支付|pay\b/i, /预订|预定|book\b/i, /日程|calendar/i];
  if (excluded.some((pattern) => pattern.test(text) && pattern.test(bot.antiJobs)))
    return zh
      ? "这项操作超出我的职责。我可以先整理材料，由你确认后处理。"
      : "That action is outside my role. I can prepare the material for you to review instead.";
  if (/编辑|写作|文案|editor|copy|writ/i.test(focus))
    return zh
      ? "先把读者要做的事放在第一句，理由放第二句。发来原文和目标读者，我会标出能删掉的背景。"
      : "Lead with what the reader should do, then explain why. Send the draft and audience so I can flag what to cut.";
  if (/研究|调研|research|evidence/i.test(focus))
    return zh
      ? "先写下要验证的判断，再找一条能推翻它的证据。给我问题和已有来源，我会分开列出事实与假设。"
      : "State the claim first, then look for evidence that would disprove it. Send the question and sources so I can separate facts from assumptions.";
  if (/设计|design/i.test(focus))
    return zh
      ? "先选用户最想完成的一件事。给我当前画面和目标，我会依次检查入口、操作反馈和出错后的退路。"
      : "Choose one user goal. Send the current screen and I’ll review the entry point, feedback and recovery from errors.";
  return zh
    ? "先确定你希望得到的结果、手头的材料和不能突破的限制。哪一项最影响这次判断？"
    : "Let’s pin down the outcome, available evidence and hard constraints. Which one matters most for this decision?";
}

async function answer(
  ctx: Workspace,
  turnId: string,
  input: string | InteractionAction,
  text: string,
) {
  const state = ctx.feed.snapshot();
  const { locale } = state.viewer.preferences;
  const zh = locale === "zh-CN";
  const { botId } = ctx;
  if (typeof input !== "string") {
    const { component } = cardFor(ctx, input.messageId, input.blockId);
    const confirmed = await confirmReview(ctx, component, input, zh);
    if (confirmed) return [confirmed];
    if (botId === "cos" && /^(08:00|09:00)$/.test(text)) return executive(text, locale, state);
    if (botId === "pm" && input.type === "multi.submit")
      return [
        zh
          ? "已标为暂缓。没勾选的功能仍需评估，不默认纳入首版。"
          : "Marked for later. Unchecked features still need review before they enter scope.",
      ];
    if (botId === "pm" && "optionId" in input) {
      switch (input.optionId) {
        case "inbox":
          return [
            zh
              ? "先只做站内结果。试点时记录有多少人需要追问。"
              : "In-app only. Count how many authors need to chase an outcome in the pilot.",
          ];
        case "email":
          return [
            zh
              ? "结案邮件纳入首版。试点前先验证收件人和失败重试。"
              : "Include closure email. Verify recipients and failed-delivery retries before the pilot.",
          ];
        case "faster":
          return [
            zh
              ? "增加计时对照，结果同样合格且用时更短才算通过。"
              : "Time matched tasks. Require equally valid results in less time.",
          ];
        case "complete":
          return [
            zh
              ? "先看能否不靠提示独立完成，暂不比较耗时。"
              : "Test unaided completion first. Leave timing out for now.",
          ];
      }
    }
    return [zh ? "收到你的选择了。" : "Got your choice."];
  }
  const bot = state.bots!.find((item) => item.slug === botId)!;
  const identity = `${label(bot.name)} · ${label(bot.role)}\n\n`;
  if (botId !== "cos" && botId !== "pm") return [identity, specialist(bot, text, zh)];
  const defaults = defaultPersona(botId, locale);
  const parts =
    botId === "pm"
      ? await direct(ctx, turnId, text, locale)
      : isProject(text)
        ? await delegate(ctx, turnId, text, locale)
        : executive(text, locale, state);
  if (bot.role !== defaults.role || bot.name !== defaults.name) parts.unshift(identity);
  return parts;
}

export async function* demoReply(
  ctx: Workspace,
  turnId: string,
  input: string | InteractionAction,
  text: string,
): AsyncIterable<string> {
  for (const chunk of await answer(ctx, turnId, input, text)) {
    await Bun.sleep(90);
    yield chunk;
  }
}
