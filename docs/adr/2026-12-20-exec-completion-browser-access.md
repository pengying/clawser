# Browser access in host-started turns in the owner's own DM

Date: 2026-12-20. Status: accepted (1.1.4).

## Context

The trusted browser policy (`src/browser-policy.mjs`) allowed ordinary browser
tools only in turns with `requester.senderIsOwner === true`, a sender ID (or the
administrative webchat main shape), and complete session, run and tool-call IDs.
When a background `exec` finishes, OpenClaw starts a new turn in the same
session, and that turn has no sender ID. On 2026-12-21 at 01:35Z, a browser call
in such a turn, in Peng's Telegram DM thread
(`agent:main:telegram:direct:<owner>:thread:<owner>:<thread>`), was refused.

What OpenClaw 2026.12.1 puts in the trusted-tool-policy context
(`src/agents/agent-tools.before-tool-call.policy.ts` `buildToolContext`) is
`sessionKey`, `sessionId`, `runId`, `toolCallId`, `channelId`, `requester`,
`trigger` and `execRequestOwners`. It does not include `inputProvenance`, cron
job creators, heartbeat identity or session delivery records.

- `trigger` is `"event"` for a turn started by session events
  (`auto-reply/reply/reply-turn-kind.ts`). Scheduled automation is `"cron"`, and
  Gateway-dispatched turns such as subagent announces are `"user"`.
- For an event turn, `requester.senderIsOwner` is the host's own owner decision
  (`auto-reply/reply/session-event-context.ts`). It binds the owner's authority
  only from:
  - the starting turn's admin operator authority, when that turn owned the
    session (`ownerContinuation`);
  - a recorded cron requester;
  - the command owner, which needs the starting requester's sender ID in
    `commands.ownerAllowFrom`.

  Owner authority is re-checked while the turn runs. The binding sets a sender ID
  only on the command-owner path, and only when the delivery channel matches.
- The transcript's `senderIsOwner` for such a message is always `false`
  (`sessions/user-turn-transcript.metadata.ts`, which keeps it only for
  `external_user` provenance). It says nothing about the policy context.

## Decision

A browser call is also allowed when all of these hold:

- `trigger === "event"`;
- `requester.senderIsOwner === true`, `requester.channel` is set, and there is no
  `senderId` property at all (a malformed one never counts as absent);
- the session, run and tool-call IDs are present;
- the session key is a `direct`/`dm` session (and its threads) that passes the
  existing private-session check, and its `<channel>:<peer>` is listed exactly in
  the current config's `commands.ownerAllowFrom`.

Every refused browser call logs the shape of its host context: which fields are
present, `trigger`, and the session class. It logs no IDs, so the next refusal
shows which condition failed.

## Deliberately not done

- **A record of owner runs keyed on `execRequestOwners`.** This was the first
  version, never deployed. `exec` with `background: true` passes no request
  owners (`agents/bash-tools.exec-run.ts`), so its completion has no
  `execRequestOwners`, and that design missed the common case. The host's owner
  decision covers both kinds of exec.
- **The main session.** Under OpenClaw's default `dmScope: "main"`, every DM
  shares `agent:<id>:main`, and so does every group under `groupScope: "main"`.
  Event turns there stay refused, even though Peng's config uses per-peer DMs.
- **Subagent and ACP completions.** They arrive as `trigger: "user"` with no
  sender ID and stay refused.
- **Cron and heartbeats.** They run as `trigger: "cron"`, or in `:cron:` sessions,
  and stay refused. Nothing in the context says reliably who created a job.
- **`browser_handoff`.** It keeps its own owner check (`src/authorization.mjs`)
  and still needs a native owner sender.

## Remaining risk

- **Prompt injection.** An event turn's prompt includes what the event carries:
  command output, a tool handoff's result, and passive system notices queued for
  the session. If that text came from a web page or another person, it can steer
  the agent in a turn that may use the browser. The owner's own next turn would
  read the same text, but this turn runs unattended.
- **Unverified live shape.** Peng's refused turn was not observed directly in the
  policy context, so it is not proven that it carried
  `senderIsOwner === true`. If it carried `false` or nothing, the turn stays
  refused, and the new log line shows that.
