# Thread dispatch and read invariants

The [thread lifecycle](lifecycle-diagrams.md#thread) describes status changes.
The queue records what should happen next, independently of the current run.
The [messaging guide](../packages/templates/src/templates/bb-guide-thread-messaging.md)
describes the CLI and the [SDK reference](../plugins/bb-harness/skills/bb-sdk/references/threads.md)
describes individual calls.

## Admission

- [Dispatch](../apps/server/src/services/threads/dispatch-attempt.ts) decides once per attempt, whether a send starts a turn, joins a running turn, returns from the queue or retries a failure. Manual compaction and resending an edited message operate on an existing conversation. They do not run another admission pass.
- [Hook evaluation](../apps/server/src/services/threads/dispatch-hooks.ts) follows the [loaded plugin map](../apps/server/src/services/plugins/plugin-runtime.ts). Startup loads plugins in ID order. Disabling and re-enabling a plugin moves it to the end. One plugin can register only one handler for each hook. Without handlers there is no evaluation lock.
- A rejection stops the pass. Wait votes accumulate on one row. The plugin holding the first queued message has priority. If there is no such holder, the submitting plugin has priority. If the preferred plugin does not vote to wait, the first waiter in hook order owns the row.
- For a host-placed first dispatch with handlers, the lock covers both the decision and the `pending` to `starting` commit. Otherwise a second handler could count running threads before admission became visible and allocate the same slot twice. Server-placed sends and warm follow-ups on idle threads commit after unlocking, so concurrent attempts can briefly undercount. Outside the hook, `listRunning` is a snapshot.
- Capacity includes hidden threads in `starting` or `active`, not archived or deleted threads. Before an environment attaches, the start intent supplies the host. Reusing a worktree does not change project execution defaults.
- A scheduled first message leaves the thread `pending` with no turn or provisioned environment. This is why the drain includes pending threads and uses a left join on environments. A server-placed provider needs no environment: a non-default workspace choice is a hint for the first message, not a provisioning request.
- Send now overrides plugin policy and the sender's schedule, not core waits such as an unanswered interaction. A stop still permits queue edits. The manual-stop pause holds back ordinary work waiting on the previous turn, not messages queued on `stopping` after the stop was requested.
- Plugin events for a thread created by that plugin wait until its spawn or fork call returns. A plugin's routes, event handlers and RPC identity belong to one load, not to every future installation with the same ID.

## Queue ownership

- [Wait transitions](../apps/server/src/services/threads/queue-waits.ts) insert a row and its reason together. A separate update would let a drain claim the row between writes. The database derives the indexed `wait_holder` from `waiting_on` on the same write. Clearing a plugin wait preserves a future sender deadline. Rechecking schedules work; it does not promise delivery.
- [Queue queries](../packages/db/src/data/queued-thread-messages.ts) form groups from all live rows with matching envelopes **before** testing eligibility. Filtering first could detach a tail from a waiting head or join unrelated rows across a gap. A claim has one winner. The dispatch transaction consumes the claimed group when recording the request. A blocked drain returns the same rows, not new ones, and cannot recreate a deleted or reclaimed row.
- A drain failure and a wait are separate facts. Only the booked automatic retry can claim a failed row automatically. Exhausting the retry delays leaves it for explicit recovery. Archival cleanup rechecks the archive time after the undo grace period and preserves drafts, so undoing or repeating an archive cannot lose newer work.
- The response, not the flags sent, tells clients whether a request was sent or queued. A sent `messageSequence` can be compared with the timeline's `maxSeq`; it is null when no message was recorded. Queued work appears in the queue, not the timeline. A queue failure takes precedence over waiting in the list indicator.

## Retry and provenance

[Retry](../apps/server/src/services/threads/turn-retry.ts) targets the thread's failed turn. An explicit turn ID is an assertion about that failure, not a choice of historical turns. The in-process guard covers the interval before the row exists; the database check includes claimed rows. A retry waits rather than steering a newer turn.

`turnRequestId` defaults to the latest failed turn; if the thread has moved on, an explicit stale ID fails. `sendAt` is epoch milliseconds. Omitting it requests an immediate attempt, not guaranteed delivery. The queue displays the supplied `reason` verbatim.

If the provider never accepted the input, retry sends it again. Otherwise it requests a continuation so the provider does not receive the same question twice. The retry carries the original request ID and attempt number together (the first retry is attempt 2). It uses the failed attempt's execution settings without changing sticky preferences or counting a new user message. Event projection strips the envelope, rather than copying a fixed list of fields that could silently omit new provenance.

## Reads and invalidation

- Thread list filters distinguish an omitted ID set from an empty one. A count without a parent filter includes all matching generations; `parentThreadId=none` selects roots. Grouping by host can produce a null bucket before placement. A thread linked to a work environment need not run there; removing the link is not a request to destroy the environment.
- [Read workers](../apps/server/src/thread-read-pool.ts) keep list and search off timeline workers. A worker that never started can fall back to inline reads during backoff. Losing a previously ready worker instead reports a retryable failure. The timeline reads the thread row and events in the same snapshot. A push built for an older subscription tag cannot replace a newer window.
- A reader's own SQLite `data_version` changes on every writer commit. [Rewrite generations](../packages/db/src/data/event-rewrite-generation.ts) therefore come from the writer. A rewrite between task creation and opening the snapshot makes the old cache key unsafe. Per-thread caches track that thread; caches spanning other threads also need the global rewrite count.
- The latest-state scan advances to the **thread tip**, even when new events do not match the requested kind. Both the provider-switch boundary and the state probe start strictly above that thread's previous watermark. A completed provider switch invalidates earlier goals, not a newer goal in the same batch. A timeline page cursor is the returned anchor sequence **and** anchor ID, not a caller-chosen event sequence.
