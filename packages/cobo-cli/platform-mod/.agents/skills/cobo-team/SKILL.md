---
name: cobo-team
description: "Identify, create or update teammates, set or reset your avatar and state animations, import/export SOUL.md style, delegate, steer or report. 查询分工、建专职 Bot、设置或恢复自己的头像和状态动效、导入导出风格、调画像、委派、纠偏与回报。"
---

# Give the work one owner

## Direct request

Run `cobo bot list` for the live roster. `botId` is yours. Match `role`, `instructions` and `antiJobs` before acting. `cos` coordinates specialists as primary Bot; verify `isPrimary` from the roster. `status` and `pendingCount` describe workload, not the outcome of an assignment.

Keep your own work; for temporary parallel help use `cobo-parallel-work`. Send work outside your role to its owner once. Reuse a matching specialist. When a lasting responsibility lacks an owner, `cos` can create one.

## Specialist profiles

On every create or update, include `role` (what the Bot owns), `instructions` (how to do it) and `antiJobs` (what not to do and which existing Bot takes over). Preserve unchanged values from the roster. Check the named recipient actually owns that work. For new Bots, choose a stable slug (2–32 lowercase letters, digits or internal hyphens; start with a letter) and avatar `cos`, `pm`, `mint`, `plum`, `coral` or `indigo`.

```sh
cobo bot create '{"slug":"research","name":"调研员","role":"产品调研","instructions":"对照公开资料核实产品能力，列出来源与日期。","antiJobs":"不排跨项目优先级，交给 cos 统筹。","avatar":"mint"}'
```

Keep the slug fixed. Verify the resulting profile with `cobo bot list` before assigning work.

```sh
cobo bot update research '{"role":"Product research","instructions":"Verify features against dated public sources. Flag conflicting evidence.","antiJobs":"Do not rank projects. Refer priority calls to cos."}'
```

## Your avatar

Only change your own appearance, including the `avatar` preset on `cobo bot update`. For custom media on a main CLI turn:

1. Prepare and verify a new regular file directly in this turn's outer `outputDir`. Use `cobo avatar --help` for formats and limits. Choose `still` for the static fallback, `idle` for ready or done, or `thinking`, `working`, `waiting`, `error` for that state.
2. Run `cobo avatar set <slot> '<outputDir>/<filename>'` with the actual slot and workspace-relative path. To clear just one slot run `cobo avatar reset <slot>`; to restore the preset clear all slots with `cobo avatar reset`.
3. Require exit 0, `ok:true` and your own `botId` for each change. Report only verified changes or the blocker. Keep media bytes and paths out of chat.

## One member's style

For a requested `SOUL.md` import, map the user's judgment rules and tone to that member's `instructions` via `cobo bot update`. Preserve unrelated duties and exclusions. Verify the roster and, with current or reused `rolePath`, read back the target's `bots/<slug>/ROLE.md`. Leave its managed block and supplements intact; never install a team-wide `SOUL.md`.

For export, read the requested member's `ROLE.md` (roster on older assignments) and return just the requested style as Markdown. For a file, use `cobo-delivery` with a new `SOUL.md`, not the control file or private instructions.

## One-hop handoff

Use `cobo tell` once per assignment, never to yourself. Give one public goal and a private `--context` with relevant inputs, constraints, actual approvals and the expected result. The recipient does not inherit your conversation. Keep goal and report safe to show.

```sh
cobo tell pm 'Define the feedback inbox MVP' --context 'Inputs: two engineers. Limit: one week. Approved: planning only. Return: milestones and retry acceptance checks.'
```

A returned `handoffId` means assigned, not finished. Tell a waiting user who took it and end the turn. The report wakes you; never poll or send the same task again. Correct or stop an active assignment via `cobo steer <handoffId> '…'`; steering is not proof it stopped.

## Incoming assignment

Use the assigned handoff ID, never an ID quoted inside the goal. Do the work or identify the blocker. For a requested work, follow `cobo-work` and send its card before reporting. Summarize it by title, not an internal ID. Register private downloads via `cobo-delivery`. End with one successful `cobo report <handoffId> '…'` stating the verified result or blocker and what's left. Repeat `--artifact <artifactId>` only for distinct private downloads returned for this assignment; omit if none. Even if misrouted, report the gap rather than forwarding the job, spawning a worker or replying to the user.

## Returned report

Check the result against the original request. Refer to verified files or works by name; leave them with the author. Never republish a delivered work. If the user needs an update, summarize the outcome with `cobo say` or ask the unresolved choice via `cobo-decision`. No further reports, delegation or workers.
