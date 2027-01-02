import type { BotHandoff } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { ArrowRight, ChevronDown, Paperclip } from "lucide-react";
import { useContext, useId, useLayoutEffect, useState } from "react";
import { Artifact, PreviewResized } from "./artifact";
import { useCobo } from "./connection";
import { MemberAvatar } from "./member-avatar";
import { InlineText } from "./prose";
import { reportedFiles } from "./team-model";
import "./handoff.css";

export function Handoff({ job }: { job: BotHandoff }) {
  const { snapshot, botId, selectBot, team, t } = useCobo();
  const [open, setOpen] = useState(false);
  const resized = useContext(PreviewResized);
  const id = useId();
  const from = team.find((bot) => bot.slug === job.fromBotId);
  const to = team.find((bot) => bot.slug === job.toBotId);
  const other = botId === job.fromBotId ? to : from;
  const status = {
    running: t("协作中", "In progress"),
    completed: t("已回报", "Reported"),
    failed: t("未完成", "Interrupted"),
  }[job.status];
  useLayoutEffect(() => {
    if (open) resized();
  }, [open, resized]);
  if (!from || !to || !other) return null;
  const label = `${from.name} → ${to.name}`;
  const linkedGoal = open && job.goal.includes("/w/");
  return (
    <section className="handoff" aria-label={`${t("协作", "Handoff")} ${label}`}>
      <button
        type="button"
        aria-label={`${label} · ${status}`}
        aria-describedby={`${id}-goal`}
        aria-controls={id}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="handoff-path">
          <MemberAvatar bot={from} size={24} />
          <strong>{from.name}</strong>
          <ArrowRight size={15} />
          <MemberAvatar bot={to} size={24} />
          <strong>{to.name}</strong>
          <span className="handoff-state" data-state={job.status}>
            {!!job.artifactIds.length && <Paperclip size={14} />}
            {status}
          </span>
          <ChevronDown size={16} />
        </span>
        {!linkedGoal && (
          <span className="handoff-goal" id={`${id}-goal`}>
            {job.goal}
          </span>
        )}
      </button>
      <div id={id} hidden={!open}>
        {open && (
          <>
            {linkedGoal && (
              <p id={`${id}-goal`}>
                <InlineText text={job.goal} />
              </p>
            )}
            {job.report && (
              <p>{job.report.includes("/w/") ? <InlineText text={job.report} /> : job.report}</p>
            )}
            {reportedFiles(snapshot!, job).map((props) => (
              <Artifact key={props.file.id} {...props} />
            ))}
            <Button onClick={() => selectBot(other.slug)}>
              {t(`查看 ${other.name} 的对话`, `View chat with ${other.name}`)}
              <ArrowRight size={15} />
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
