# 5. Yay/Nay answers go straight to the agent's T3 thread

Date: 2026-11-26. Status: accepted.

## Context

Agents generate things (pitches, storyboards, clips, pages) faster than the owner can review them,
and what they need most is steering: a quick yes or no on a direction, not a full review. The
answers are only useful if they reach the agent that asked, while it still holds its context.
Agents run as T3 Code threads on the same machine as the server.

## Decision

- A card is one steering question (at most 140 characters) with a little to look at: 1-4 images,
  one video of at most 60 seconds (checked from the MP4/MOV header on upload), a link, or options.
  Cards come in batches; a batch gets one notification, never one per card.
- Each answer is saved as it is given. One Markdown summary per batch and thread is sent with
  `t3 thread send <thread> - --json`, which wakes an idle thread and queues for a busy one.
  It goes when the batch is finished (after a short grace for an undo or a reason),
  or after 20 seconds without a new answer, so a long batch steers the agent while the owner is
  still answering. "Send now" only sends sooner: nothing waits on a button, and the deck and app show
  a status line with where the answers are (on their way, delivered, or not delivered and why). A failed send is retried, with backoff, until it
  goes through. Answers the agent already read with `slipway yaynay wait` are not sent again.
- Persistent Astra can stay in a running turn waiting for native input. When T3 queues a summary,
  Slipway records the run ID with the answers, then checks the active run. For Astra with
  `reasoningEffort=persistent` it asks T3 to promote only that queued run into the active turn.
  The `unattended` flag prevents restarts, tool interruptions and bypassing a held queue.
  A failed promotion retries from the saved ID, including after a server restart. If the message
  has already left the queue, Slipway leaves it alone.
- T3 doesn't give agents their thread id, so the agent passes it (`--thread`, or per card).
  Without one, `slipway yaynay wait <batch>` returns the answers to the agent, on the same rule:
  finished, or paused for 20 seconds with answers it hasn't read.
- Slipway owns no policy about what to generate or how much: harnesses that do decide use it only
  as their steering surface, reading answers and `slipway yaynay stats` like rates.

## Consequences

- Answers reach a thread only when T3 runs on the server's machine as the server's user. A
  self-hosted server elsewhere falls back to `wait`.
- The web deck (`/yaynay`) acts with the viewer's tailnet identity, which any page in the
  owner's browser could borrow (apps share the site). Changes there need a JSON content type and,
  when the browser sends them, a same-origin `Origin` and `Sec-Fetch-Site`.
