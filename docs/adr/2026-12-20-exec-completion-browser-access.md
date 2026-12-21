# Browser access in turns that continue the owner's own command

Date: 2026-12-20. Status: accepted (1.1.4).

## Context

The trusted browser policy (`src/browser-policy.mjs`) allowed ordinary browser
tools only in turns with `requester.senderIsOwner === true`, a sender ID (or the
administrative webchat main shape), and complete session, run and tool-call IDs.
A command that keeps running after its turn ends starts a new turn in the same
session when it finishes, and that turn has no sender ID. On 2026-12-21 at
01:35Z, a browser call in such a turn was refused in Peng's Telegram DM thread
(`agent:main:telegram:direct:<owner>:thread:<owner>:<thread>`).

What OpenClaw 2026.12.1 puts in the trusted-tool-policy context
(`src/agents/agent-tools.before-tool-call.policy.ts` `buildToolContext`) is
`sessionKey`, `sessionId`, `runId`, `toolCallId`, `channelId`, `requester`,
`trigger` and `execRequestOwners`. It does not include `inputProvenance` or the
event's `source`.

- `trigger` is `"event"` for every session-event turn: exec completions, tool
  handoffs, webhook wakes, device notifications, plugin events, cron notices
  and failure repairs, and restart resumes (`auto-reply/reply/reply-turn-kind.ts`).
- On those turns OpenClaw often sets `requester.senderIsOwner: true` with no
  sender ID, including for webhooks, device notifications (whose text comes from
  other people), cron notices and restart resumes. The paths are
  `sessionPrincipalTurn` in `session-event-handoff.ts`, and the operator,
  requester and cron owner bindings in `session-event-context.ts`.
- `execRequestOwners` (`infra/exec-request-context.ts`) lists the runs that
  started the commands a turn continues. It comes from process-local
  AsyncContext state, never from JSON, tool params, message text or plugins.
  Only exec completions and tool handoffs carry it. An `exec` with
  `background: true` passes no request owners (`agents/bash-tools.exec-run.ts`),
  so its completion has none. A command started in a continuation turn inherits
  the original owners.
- The transcript stores `senderIsOwner` for such a message as `false`
  whatever the policy context held (`sessions/user-turn-transcript.metadata.ts`).
- The policy has no matcher, so it sees every tool call, including the owner's
  `exec` call.

## Decision

The policy remembers, in memory per policy generation, the session key and run
ID of every tool call that passes the full owner check in a `direct`/`dm` session
(or its thread). It keeps at most 1024, dropping the least recently used first.
A browser call without a sender is allowed only when all of these hold:

- `trigger === "event"`;
- the session, run and tool-call IDs are present, and the session is a
  `direct`/`dm` session;
- the requester is absent, or names no `senderId` and is not
  `senderIsOwner: false`;
- `execRequestOwners` is a non-empty dense array. Every entry names a remembered
  run in this session other than the current one, with this session key and this
  turn's session ID. After compaction, OpenClaw moves the owner to the new
  incarnation; after `/new`, it does not.

Every refused browser call logs the shape of its host context: which fields are
present, `trigger`, the session class, and how many owner runs it names and how
many of those the policy remembers. It logs no IDs.

## Deliberately not done

- **Keying on `requester.senderIsOwner` without a sender ID.** This version was
  built and reviewed, but never deployed. OpenClaw sets that shape on webhook
  wakes, device notifications, cron notices and restart resumes too, and the
  context cannot tell them from an exec completion.
- **`exec` with `background: true`.** Its completion names no owner run, so
  nothing trustworthy ties it to the owner. It stays refused. The proper fix is
  upstream: give the tool-policy context the event source or provenance, or let
  background execs keep their request owners.
- **The main session.** Under OpenClaw's default `dmScope: "main"`, every DM
  shares it.
- **Subagent and ACP completions, cron and heartbeats.** They carry no
  `execRequestOwners`.
- **Surviving a restart.** Remembered runs are in memory only, as OpenClaw's
  exec owners are, so this fails closed.
- **`browser_handoff`.** It keeps its own owner check (`src/authorization.mjs`).

## Remaining risk

- **Untrusted text in the prompt.** A continuation turn's prompt contains the
  command's output, or a tool handoff's result. A tool handoff also drains the
  passive system notices queued for the session. If any of that text came from a
  web page or another person, it can steer the agent while browser access is
  open. The owner's own next turn would read the same text, but this turn runs
  unattended.
- **Unverified live shape.** It is not proven that Peng's refused turn carried
  `execRequestOwners`. If it came from a `background: true` exec, it is still
  refused, and the log line shows `execRequestOwners: 0`.
