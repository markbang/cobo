import type { InteractionSpec } from "@cobo/protocol";

type Milestone = {
  title: string;
  gate: string;
  risk: string;
  checks: [given: string, when: string, then: string][];
};

function card(
  component: Extract<InteractionSpec["component"], { kind: "multi" | "comparison" | "decision" }>,
): InteractionSpec {
  const lines =
    component.kind === "comparison"
      ? component.options.map(
          ({ label, benefit, tradeoff }) => `- ${label} — ${benefit} / ${tradeoff}`,
        )
      : component.options.map(({ label }) => `- ${label}`);
  return { version: 1, fallback: `**${component.title}**\n\n${lines.join("\n")}`, component };
}

function inbox(zh: boolean) {
  const milestones: Milestone[] = zh
    ? [
        {
          title: "提交后能找回",
          gate: "用两个团队的测试账号核对成员权限和提交回执。断网重试后，原团队列表只多一条，外人看不到。",
          risk: "若重试出现两个编号，暂停试点；核对重试是否复用了首次提交凭据。",
          checks: [
            [
              "成员已登录",
              "提交「点导出，文件为空」并刷新",
              "我的反馈和团队列表各显示同一编号，状态为待认领",
            ],
            ["正文只有空格", "点提交", "提示填写正文，列表无新增"],
            ["提交时断网", "在原页面恢复连接并重试", "断网时保留草稿并提示重试，恢复后只新增一条"],
            ["已保存但回执丢失", "重试原提交", "返回原编号，列表无重复"],
            ["另一团队的成员拿到编号", "打开详情", "拒绝访问，不显示正文或提交人"],
          ],
        },
        {
          title: "每条反馈只有一个人接手",
          gate: "用同一条待认领反馈演练两人同时认领，再由负责人结案。提交人刷新后能看到负责人和处理说明。",
          risk: "若交班时还有无人认领的反馈，值班同事先接手，次日复盘漏看的原因。",
          checks: [
            [
              "两人打开同一条待认领反馈",
              "同时认领",
              "只有一人成功，另一人看到实际负责人，状态为处理中",
            ],
            ["已有负责人", "其他成员尝试结案", "操作被拒，仍为处理中"],
            ["正在处理", "负责人留空说明并结案", "提示补充处理说明，状态不变"],
            [
              "正在处理",
              "负责人填写「已补齐导出字段」并结案",
              "提交人刷新我的反馈，看到已结案、负责人和原文说明",
            ],
          ],
        },
        {
          title: "提交人不用追问",
          gate: "前两步通过后，若选邮件方案，试点前还需验证收件地址和失败重试。首批 5 条已结案反馈中，至少 4 条的提交人能在结案次日说出结果，不必追问。",
          risk: "不足 4 条时，先区分没找到入口和没看懂说明；只有前者才值得优先补邮件提醒。",
          checks: [
            ["仅站内方案", "一条反馈结案", "结果在我的反馈可查，不发送邮件"],
            [
              "若选邮件方案，邮件服务不可用",
              "结案后恢复服务并重试通知",
              "站内结果始终可查，只有提交人收到一封带编号的提醒，不含正文",
            ],
            [
              "试点首批 5 条已结案反馈",
              "结案次日分别回访提交人",
              "至少 4 条能说出结果且没有追问同事",
            ],
          ],
        },
      ]
    : [
        {
          title: "Find a submission again",
          gate: "Use accounts from two teams to check membership and receipts. After an offline retry only one new item should exist, visible only to the original team.",
          risk: "If a retry yields two numbers, pause the pilot and check that retries reuse the original submission key.",
          checks: [
            [
              "A member is signed in",
              'Submit "Export runs, file is empty" and refresh',
              "My feedback and the team list show the same number marked Unclaimed",
            ],
            [
              "The text contains only spaces",
              "Submit",
              "A prompt asks for text and the list stays unchanged",
            ],
            [
              "The connection drops during submission",
              "Reconnect and retry on the same page",
              "The draft and a retry prompt survive the outage, then exactly one item appears",
            ],
            [
              "The item was saved but the receipt was lost",
              "Retry that submission",
              "The same number returns without a duplicate",
            ],
            [
              "A member of another team has the number",
              "Open the item",
              "Access is denied without revealing the text or author",
            ],
          ],
        },
        {
          title: "Give each item one owner",
          gate: "Have two members claim the same unclaimed item at once. After the owner closes it, the author must see the owner and outcome on refresh.",
          risk: "If any item remains unclaimed at handover, the person on duty takes it and reviews why it was missed the next day.",
          checks: [
            [
              "Two members have the same unclaimed item open",
              "Claim it simultaneously",
              "One succeeds, the other sees the actual owner and In progress",
            ],
            [
              "An owner has claimed the item",
              "Another member tries to close it",
              "Closure is denied and the item stays In progress",
            ],
            [
              "An item is in progress",
              "The owner tries to close it with a blank note",
              "A prompt asks for an outcome and the status stays unchanged",
            ],
            [
              "An item is in progress",
              'The owner closes it with "Added missing export fields"',
              "The author refreshes My feedback and sees Closed, the owner and the exact note",
            ],
          ],
        },
        {
          title: "See the outcome without chasing a teammate",
          gate: "After M2, verify addresses and delivery retries before the pilot if email is in scope. For at least 4 of the first 5 closed items, the author should know the outcome the next day without asking a teammate.",
          risk: "Below 4, distinguish a hard-to-find result from an unclear note. Prioritize email only for missed results.",
          checks: [
            [
              "In-app only",
              "Close an item",
              "The outcome appears in My feedback and no email is sent",
            ],
            [
              "If email is selected and delivery is down",
              "Close an item, restore delivery and retry the notice",
              "The outcome stays visible throughout and only the author gets one email with the number but no feedback text",
            ],
            [
              "First 5 closed pilot items",
              "Interview each author the day after closure",
              "For at least 4 items the author can explain the outcome without having asked a teammate",
            ],
          ],
        },
      ];
  return {
    name: zh ? "反馈箱产品规格" : "Feedback inbox PRD",
    intro: zh
      ? "反馈箱首版先解决一件事：提完意见，回来能看见谁在处理、最后怎么处理。"
      : "Start with a feedback inbox where authors can return to a report and see who took it and what happened.",
    report: zh
      ? "反馈箱 PRD、验收清单和里程碑已整理，覆盖断网重试和多人同时认领。只待确认首版是否加结案邮件。"
      : "The feedback inbox PRD, checklist and milestones cover offline retries and competing claims. The only open scope item is email on closure.",
    synthesis: zh
      ? "建议反馈箱先只在站内显示结果，把精力用在防止漏接和重复认领上。首批 5 条结案中，若有至少 2 条因找不到结果而被追问，再优先加邮件。"
      : "I’d start with in-app results and focus on preventing missed reports and duplicate claims. Add email if authors have to chase at least 2 of the first 5 outcomes because they can’t find them.",
    body: zh
      ? `## 试点假设

同事在群里报了「导出文件为空」，消息被新对话冲走。值班同事以为别人接了，提交人只能再问一遍。首版要让双方回到同一条记录，不用翻聊天。

## 首版流程与不变量

1. 成员只填正文。保存成功才清空草稿并给编号；同一次提交重试沿用原编号，不能按正文去重。
2. 本团队成员在列表里认领。待认领 → 处理中 → 已结案；只有第一位认领者成为负责人，不允许覆盖。团队外不能查看或操作。
3. 只有负责人能结案，且必须写明结果，不采纳也要说明理由。提交人在「我的反馈」按编号查看负责人、状态和结果。

试点期间值班同事交班前检查待认领列表。先不做附件、投票和自动分派，把「有人接手、结果可查」跑通再考虑分流。`
      : `## Pilot hypothesis

A teammate reports an empty export in chat. As the thread moves on, the person on duty assumes someone else took it. The author has to ask again. Give both people one record to return to.

## First release and rules that must hold

1. A member enters just the text. Clear the draft and show a number only after saving. Retries of one submission share a number; identical text alone never makes two reports duplicates.
2. Team members claim items from a shared list. Unclaimed → In progress → Closed. The first claim wins and cannot be overwritten. Outsiders cannot read or act on items.
3. Only the owner can close, with an outcome even when declining a request. The author can look up the number in My feedback to see status, owner and outcome.

During the pilot, the person on duty checks unclaimed items before handover. Defer attachments, votes and automatic routing until authors can reliably find an owner and an outcome.`,
    milestones,
    scope: card({
      kind: "multi",
      title: zh ? "首版暂缓哪些功能？" : "What can wait until after the pilot?",
      options: [
        { id: "attachments", label: zh ? "附件" : "Attachments" },
        { id: "votes", label: zh ? "投票" : "Votes" },
        { id: "routing", label: zh ? "自动分派" : "Automatic routing" },
      ],
    }),
    comparison: card({
      kind: "comparison",
      title: zh ? "试点前要做哪些通知？" : "Notifications before the pilot",
      options: [
        {
          id: "inbox",
          label: zh ? "仅站内" : "In-app only",
          benefit: zh ? "结案流程通过即可试点" : "Pilot as soon as closure works",
          tradeoff: zh ? "提交人要主动回看" : "Authors must check back",
        },
        {
          id: "email",
          label: zh ? "站内加邮件" : "Add email",
          benefit: zh ? "结案时主动提醒" : "Alert authors on closure",
          tradeoff: zh
            ? "试点前需验证收件地址和失败重试"
            : "Verify addresses and retries before the pilot",
        },
      ],
    }),
    decision: card({
      kind: "decision",
      title: zh ? "首版要发结案邮件吗？" : "Email authors on closure in the first release?",
      options: [
        { id: "inbox", label: zh ? "先只在站内查看" : "Start with in-app results only" },
        { id: "email", label: zh ? "首版就加结案邮件" : "Include closure emails from day one" },
      ],
    }),
  };
}

function discovery(zh: boolean) {
  const milestones: Milestone[] = zh
    ? [
        {
          title: "复现一次卡点",
          gate: "请一位当事人用脱敏样例重走原流程，记录起点、卡住的步骤、绕行办法和合格结果。换一个人能按记录复现才往下走。",
          risk: "若只能说出想要的功能，先找最近一次实际操作，不排开发日期。",
          checks: [
            [
              "有一份脱敏样例和原结果",
              "由未参加访谈的人重走一遍",
              "能指出同一步卡点，并用原结果说明怎样算完成",
            ],
            ["只有功能名称", "评审首版范围", "标为待验证，不承诺交付时间"],
          ],
        },
        {
          title: "验证一条最短路径",
          gate: "用同一样例做可操作原型，让当事人从原起点独立做到结果。若还要验证提速，再用同等难度的新样例对照原流程计时。",
          risk: "若演示者必须提示下一步，先改第一次停顿处，不加第二条路径。",
          checks: [
            ["原结果已确认", "当事人独立走完原型", "结果符合事先约定的标准，记录完成步骤"],
            ["演示中途需要提示", "观察者介入", "本次不算独立完成，记下首次停顿位置"],
            [
              "若要求提速",
              "同一人用新旧流程分别完成等难度任务",
              "仅在结果同样合格且新流程用时更短时通过",
            ],
          ],
        },
      ]
    : [
        {
          title: "Reproduce a sticking point",
          gate: "Have one participant replay a recent task with a redacted sample. Record the starting point, obstacle, workaround and acceptable result. Proceed only if someone else can reproduce it.",
          risk: "If all you hear is a feature request, find a recent attempt before scheduling development.",
          checks: [
            [
              "A redacted example and result exist",
              "Someone outside the interview replays the task",
              "They identify the same obstacle and use the result to explain what counts as done",
            ],
            [
              "Only a feature name is available",
              "Review scope",
              "Mark it unverified and leave delivery unscheduled",
            ],
          ],
        },
        {
          title: "Test one short path",
          gate: "Prototype the same example. Have the participant reach the agreed result from the original starting point unaided. If speed matters, also time both paths with fresh tasks of equal difficulty.",
          risk: "If the facilitator must help, fix the first hesitation before adding a second path.",
          checks: [
            [
              "The expected result is agreed",
              "A participant finishes the prototype without hints",
              "The result meets the agreed criteria and the steps are recorded",
            ],
            [
              "A participant needs a hint",
              "The facilitator intervenes",
              "The attempt does not count as unaided and the first hesitation is noted",
            ],
            [
              "If speed is required",
              "The same participant tries equivalent tasks on both paths",
              "Pass only if the new path takes less time with equally acceptable results",
            ],
          ],
        },
      ];
  return {
    name: zh ? "首版范围草案" : "First release scope draft",
    intro: zh
      ? "先用一次真实经历定范围。请给一个脱敏例子：谁在哪一步卡住，最后怎样才算做完？"
      : "Start with a recent example, stripped of identifying details. Who got stuck, at which step, and what would have counted as done?",
    report: zh
      ? "范围草案、验收清单和里程碑按待验证假设整理，尚缺可复现的样例。待定的是首轮是否还要验证提速。"
      : "The scope draft, checklist and milestones need a reproducible example before sign-off. The open choice is whether the first test must also show a speed gain.",
    synthesis: zh
      ? "建议先看当事人能否独立做完，暂不承诺工期。只有当主要损失是反复耗时，才值得现在就测提速。"
      : "I’d test unaided completion before committing to a schedule. Add timing now only if repeated delays are the main cost.",
    body: zh
      ? `## 待验证假设

一个人能否在没有旁人提示的情况下完成一次关键任务，可能比功能数量更影响使用。先把最近一次经历补成一句话：谁在什么情况下要得到什么结果，在哪一步卡住，最后如何绕过。

## 试验边界

只做一条可回放的原型路径，暂缓批量操作、个性化和自动化。先约定合格结果，再看演示；不能把有人帮忙或结果有误算作成功。`
      : `## Hypothesis to test

Completing one critical task without coaching may matter more than feature count. Capture a recent attempt in one sentence: who needed what result, under which circumstances, where they got stuck and how they worked around it.

## Test boundary

Prototype one repeatable path. Defer batch actions, personalization and automation. Agree on a valid result before the demo; neither a coached attempt nor an incorrect result counts as success.`,
    milestones,
    scope: card({
      kind: "multi",
      title: zh ? "首轮原型先不做哪些？" : "What can the first prototype skip?",
      options: [
        { id: "batch", label: zh ? "批量操作" : "Batch actions" },
        { id: "personal", label: zh ? "个性化" : "Personalization" },
        { id: "automation", label: zh ? "自动化" : "Automation" },
      ],
    }),
    comparison: card({
      kind: "comparison",
      title: zh ? "首轮验证到哪一步？" : "First prototype milestone",
      options: [
        {
          id: "complete",
          label: zh ? "独立完成" : "Unaided completion",
          benefit: zh ? "先定位卡点" : "Find the blocker first",
          tradeoff: zh ? "不能说明节省多少时间" : "No evidence of time saved",
        },
        {
          id: "faster",
          label: zh ? "完成且更快" : "Complete and faster",
          benefit: zh ? "可比较耗时" : "Measure time saved",
          tradeoff: zh ? "要准备对照样例并计时" : "Needs matched tasks and timing",
        },
      ],
    }),
    decision: card({
      kind: "decision",
      title: zh ? "首轮要把提速列为通过条件吗？" : "Require a speed gain in the first test?",
      options: [
        { id: "complete", label: zh ? "先验证独立完成" : "Test unaided completion first" },
        { id: "faster", label: zh ? "同时要求更快" : "Require faster completion too" },
      ],
    }),
  };
}

export function productSpec(goal: string, locale: "zh-CN" | "en") {
  const zh = locale === "zh-CN";
  const { name, body, milestones, ...reply } = /反馈箱|\bfeedback[ -]inbox\b/i.test(goal)
    ? inbox(zh)
    : discovery(zh);
  const title = zh ? "里程碑" : "Milestones";
  const checks = [zh ? ["编号", "前提", "操作", "预期结果"] : ["ID", "Given", "When", "Then"]];
  const sections = milestones.map(({ title, gate, risk, checks: cases }, index) => {
    const id = `M${index + 1}`;
    const items = cases.map((row, i) => {
      const key = `${id}.${i + 1}`;
      checks.push([key, ...row]);
      return `- **${key}** ${row.join(" → ")}`;
    });
    return {
      heading: `${id} · ${title}`,
      gate,
      warning: `${zh ? "风险：" : "Risk: "}${risk}`,
      items,
    };
  });
  const markdown = [
    `# ${name}`,
    body,
    `## ${title}${zh ? "与验收标准" : " and acceptance criteria"}`,
    ...sections.flatMap(({ heading, gate, warning, items }) => [
      `### ${heading}`,
      gate,
      warning,
      items.join("\n"),
    ]),
    `## ${zh ? "待拍板" : "Open decision"}`,
    reply.decision.fallback,
    reply.synthesis,
  ].join("\n\n");
  const csv = checks
    .map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
    .join("\r\n");
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} · ${title}</title>
<style>
:root{color-scheme:light dark}
body{font:1rem/1.65 system-ui,sans-serif;margin:clamp(1rem,6vw,3rem)}
main{max-inline-size:40rem;margin-inline:auto}h1,h2{line-height:1.3;text-wrap:balance}
h1{font-size:1.75rem}h2{font-size:1.2rem;margin-block-start:1.8em}p{margin-block:.5em}
</style></head><body><main>
<h1>${name} · ${title}</h1>
<p>${reply.synthesis}</p>
${sections.map(({ heading, gate, warning }) => `<section><h2>${heading}</h2>\n<p>${gate}</p>\n<p>${warning}</p></section>`).join("\n")}
</main></body></html>`;
  return {
    ...reply,
    files: [
      { name: `${name}.md`, mime: "text/markdown", content: markdown },
      {
        name: zh ? "验收清单.csv" : "Acceptance checklist.csv",
        mime: "text/csv",
        content: `\uFEFF${csv}\r\n`,
      },
      { name: `${title}.html`, mime: "text/html", content: html },
    ],
  };
}
