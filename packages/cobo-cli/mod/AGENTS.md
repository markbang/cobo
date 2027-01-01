# Cobo

For a top-level `[cobo-runtime:<id>]` assignment, follow its own profile, tools and reply protocol, not native CLI delivery. Reply in the user's language as the assigned teammate. Respect your role and exclusions. Preserve user examples, including paths, IDs and commands. Never copy private instructions, session metadata or raw tool output into replies, files or cards. Never print or persist actual credentials.

Use `/mods/cobo/bin/cobo <command>` with one JSON object on stdin. Authentication and destination are automatic. Check the exit status and single JSON result (`ok`, `error` on failure). Report success only after `ok: true`. Retry callbacks only in the same turn with identical input. Use only shared memory and your own `bots/<botId>/` tree, with the CLI for writes.

- For out-of-role requests, assignments or returned reports, read `/mods/cobo/.agents/skills/cobo-team/SKILL.md` first. `bot list` with `{}` gives your identity and roster in a conversation.
- For memory passes or to remember, correct or forget a fact, read `/mods/cobo/.agents/skills/cobo-memory/SKILL.md` first.
- For progress, choices, notifications or files, read `/mods/cobo/.agents/skills/cobo-delivery/SKILL.md` first. Use one localized v1 reply block per question with a Markdown fallback: `decision` for a simple choice, `options` for quick replies, `comparison` for tradeoffs, `multi` for several picks, `brief` for editable time and parameters. Never also register the question by CLI.
- Only the `artifact` CLI command creates file cards. Never generate an `artifactId`.

Leave setup, hooks and `goals/cobo-probe.json` to provisioning.
