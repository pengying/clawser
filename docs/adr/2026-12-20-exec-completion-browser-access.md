# Browser access in turns started by the owner's own background exec

Date: 2026-12-20. Status: accepted (1.1.4).

## Context

The trusted browser policy (`src/browser-policy.mjs`) allowed ordinary browser
tools only in turns with `requester.senderIsOwner === true`, a sender ID (or the
administrative webchat main shape), and complete session, run and tool-call IDs.
When a background `exec` the owner started finishes, OpenClaw starts a new turn
in the same session with no sender ID, so browser work in that turn was refused.

What OpenClaw 2026.12.1 puts in the trusted-tool-policy context
(`src/agents/agent-tools.before-tool-call.policy.ts` `buildToolContext`):
`sessionKey`, `sessionId`, `runId`, `toolCallId`, `channelId`, `requester`,
`trigger` and `execRequestOwners`. `inputProvenance`, cron job creators,
heartbeat identity and session delivery records are not in it.

- `trigger` is `"event"` for a turn started by session events
  (`auto-reply/reply/reply-turn-kind.ts`). Plugins, channels, hooks and cron
  can start event turns too, so `trigger` alone proves nothing.
- `execRequestOwners` (`infra/exec-request-context.ts`) lists the runs that
  started the commands the current run continues. It comes from process-local
  AsyncContext state, never from JSON, tool params or message text, and is set
  only for continuations (exec completion, tool handoff).
- The policy has no matcher, so it sees every tool call, including the owner's
  `exec` call.

## Decision

The policy remembers, in memory per policy generation (at most 1024), each run
that passes the full owner check in a private session (`agent:<id>:main` or a
`direct`/`dm` session, never a group or channel). A browser call without a
sender is allowed only when all of these hold:

- `trigger === "event"`;
- session key, session ID, run ID and tool-call ID are present, and the session
  is private;
- the requester does not name a non-owner (`senderIsOwner === false`, or a
  sender ID without `senderIsOwner === true`);
- `execRequestOwners` is a non-empty array and every entry names a remembered
  run other than the current one, with the same session key and session ID as
  the current turn and as when it was remembered.

Such a continuation run is remembered too. OpenClaw already passes the original
owners on to commands a continuation starts, so this changes nothing in practice.

## Deliberately not done

- **Subagent and ACP completions.** They arrive as `trigger: "user"` turns
  without `execRequestOwners`. Nothing in the context separates them from a
  user turn, so they stay refused.
- **Cron, heartbeats and automations.** The context has no trustworthy creator
  field, and hook-carried content shares `trigger: "cron"`/`"event"`. They stay
  refused.
- **Surviving a restart.** The remembered runs are in memory only. A completion
  of a command started before a Gateway restart or plugin reload is refused,
  which fails closed. OpenClaw's own exec owners are process-local as well.
- **`browser_handoff`.** It keeps its own owner check (`src/authorization.mjs`)
  and still needs a native owner sender.
- **Tying the DM peer to `commands.ownerAllowFrom`.** The remembered run already
  passed `senderIsOwner` with a sender ID in that exact session key.

## Remaining risk

The completion turn's prompt includes the command's output. If that output
carries text from a web page or another person, it can steer the agent in a turn
that may use the browser. This is the same exposure the owner's own turn had
when it read that output.
