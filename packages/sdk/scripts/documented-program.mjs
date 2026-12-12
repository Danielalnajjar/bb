import { fileURLToPath } from "node:url";
import ts from "typescript";

const threadDocs = {
  "ThreadListArgs.limit": `Page size. A caller that needs every row pages with \`offset\` until a
page comes back shorter than its \`limit\`.`,
  "ThreadListArgs.offset":
    "Rows to skip, in the list's own order; defaults to 0.",
  "ThreadListArgs.threadIds": `Only threads with these IDs, at most 200 per call. The other filters still
apply, unknown and deleted IDs are left out, and an empty list matches no
threads.`,
  ThreadCountArgs: `Counting is a server-side \`SELECT count(*)\`: a caller that only needs "how
many threads are running on this host" must never page rows through
\`threads.list\`, which would both cost memory and miscount past its limit.

Every filter is genuinely absent by default. \`parentThreadId\` is
three-valued: omitted does not filter on parentage at all, the
\`THREAD_COUNT_ROOT_PARENT\` sentinel (\`"none"\`) counts root threads only, and
any other value counts that parent's children. Archived threads are counted
only with \`includeArchived\` and hidden threads only with \`includeHidden\`,
each a boolean or the string \`"true"\` / \`"false"\`; deleted threads never
are.`,
  ThreadRunningResult: `The threads occupying capacity right now — canonical status \`starting\` or
\`active\`, archived and deleted excluded, hidden included (a hidden thread
burns a real slot). Each row is just \`id\` and \`hostId\` — the machine whose
pool the thread occupies, from its environment or, before one is attached,
from the start intent it was admitted with; null only when neither names
one. Anything else a policy needs it fetches by id.

**Exact inside the \`message.dispatch\` hook, a snapshot everywhere else.**
Hook passes are serialized under one server-wide lock and a cleared first
attempt commits its \`pending -> starting\` flip before that lock releases, so
a handler reading this sees every admission granted ahead of it in the same
burst — which is what makes "five quick creates against a limit of two" hold
three of them instead of admitting all five. Read from a background service,
a timer or a \`turn.failed\` listener it is an ordinary query racing with every
concurrent dispatch, exactly like {@link ThreadsArea.count}.

One boundary: a warm follow-up admitted on an already-live \`idle\` thread
flips \`idle -> active\` inside the send transaction, just AFTER the lock
releases. First-dispatch admissions are exact; a burst of follow-ups to
distinct idle threads can momentarily under-report.`,
  "ThreadRetryArgs.turnRequestId": `The failed turn to re-submit. Omitted means the thread's most recent turn,
which is the one whose failure put it in \`error\`; naming one asserts which
failure you decided on and fails if the thread has moved on since.`,
  "ThreadRetryArgs.sendAt": `Epoch ms to retry at. Omitted attempts the retry now — it may still queue
behind a busy thread or a plugin wait, like any other dispatch.`,
  "ThreadRetryArgs.reason":
    "Why the turn is being retried, shown verbatim on the queued row.",
  ThreadQueueListArgs: `Both filters are genuinely absent by default: no filter lists every live
queued row in the workspace, which is what \`bb thread queue list\` with no
thread and a limiter plugin's own bookkeeping ask for.`,
  "ThreadQueueListArgs.waitHolder":
    "`plugin:<id>` — every row that plugin is holding the wait on.",
  "ThreadEventsListArgs.afterSeq": `Only events after this \`seq\`: the number an event carries, or the same
as a decimal string.`,
  "ThreadEventsListArgs.beforeSeq":
    "Only events before this `seq`, as a number or a decimal string.",
  "ThreadEventsListArgs.limit": `Page size, 1 to 100, as a number or a decimal string (\`50\` or \`"50"\`);
100 when left out. A larger value is refused, not cut down: read further
pages with \`afterSeq\` or \`beforeSeq\`.`,
  "ThreadTimelineArgs.beforeAnchorSeq": `With \`beforeAnchorId\`, the cursor of the page to read: the \`anchorSeq\`
of the \`timelinePage.olderCursor\` a page read before returned, as the
number it is or as a decimal string. The two are given together or not at
all, and neither is an event sequence to choose.`,
  "ThreadTimelineArgs.beforeAnchorId":
    "The `anchorId` of that same `timelinePage.olderCursor`, unchanged.",
  "ThreadEventsArea.list": `A page of the thread's stored events, oldest first unless \`order\` is
\`"desc"\`. A page holds at most 100 events: \`limit\` is a number or a
decimal string from 1 to 100 (the default), and a larger value is refused.
For more, call again with \`afterSeq\` set to the \`seq\` of the last event
read, or \`beforeSeq\` when reading \`"desc"\`. \`types\` keeps only those event
types.`,
  ThreadBackgroundTasksArea: `The thread's running background tasks: the commands and agents its provider
started in the background, which can outlive the turn that started them.`,
  "ThreadBackgroundTasksArea.list":
    "Running background tasks, with the timeline item id of each.",
  "ThreadBackgroundTasksArea.stop": `Stop one running background task without stopping the thread or its
other tasks. Only tasks listed with \`stoppable: true\` can be stopped; the
task settles as stopped once the provider reports it, which may follow
an \`in-progress\` result.`,
  ThreadEnvironmentsArea: `The environments a thread works in besides the one it runs in: the ones it
made and the ones attached to it. Many threads can link one environment. A
linked environment is listed in the thread's \`workEnvironmentIds\`, and
automatic cleanup leaves it alone while any thread that links it is neither
archived nor deleted.`,
  "ThreadEnvironmentsArea.list": `The thread's links, ready environments first and the newest first within
each, with \`origin\` \`"made"\` or \`"attached"\`. Destroyed environments and
the environment the thread runs in are left out.`,
  "ThreadEnvironmentsArea.attach": `Link an environment the thread did not make, such as a worktree another
thread runs in. Refused for a destroyed environment, one being removed
or still being prepared, one a plugin holds, the one the thread runs in,
and for an archived thread. Attaching twice changes nothing. Resolves to
the thread's links.`,
  "ThreadEnvironmentsArea.detach": `Remove the thread's link and nothing else: the environment stays, and is
cleaned up by the usual rules once nothing keeps it. Detaching an
environment the thread does not link changes nothing. Resolves to the
thread's links.`,
  ThreadQueueArea: `Queued rows across every thread.

The per-thread list, send-now, edit, reorder and delete all live on
\`queuedMessages\`, which is where a row's own operations belong. This area
exists for the one question a thread-scoped list cannot answer: "what is
queued right now, anywhere" — a workspace-wide pending view, or a plugin
recovering the rows it is holding after a restart.`,
  "ThreadsArea.experimental_backgroundTasks":
    "Experimental: see docs/api_to_audit.md.",
  "ThreadsArea.experimental_environments":
    "Experimental: see docs/api_to_audit.md.",
  "ThreadsArea.count": `How many threads match every filter given, counted in the database
without listing them; \`groupBy\` adds a count per host, provider or
project. Archived threads are counted only with \`includeArchived: true\`
and hidden threads only with \`includeHidden: true\`; deleted threads never
are. \`parentThreadId: "none"\` counts threads with no parent.`,
  "ThreadsArea.experimental_listPluginMetadata": `\`pluginId\`'s metadata for each of \`threadIds\` (1–200 per request) that
has any, as \`{ threadId, metadata }\` rows; archived and deleted threads
included.
Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_listAncestors": `Each of \`threadIds\` (1–200 per request) that exists, with \`ancestorIds\`
from its parent up to the root (empty for a root thread); archived and
deleted threads included, unknown ids omitted.
Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_listDescendants": `Each of \`threadIds\` (1–200 per request) that exists and is not deleted,
with \`descendantIds\` for every thread below it, children first (empty
for a leaf). Archived and hidden descendants are omitted unless
\`includeArchived\` / \`includeHidden\` is true; threads below them are still
returned. Deleted threads and unknown ids are always omitted.
Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_listCascade": `Each of \`threadIds\` (1–200 per request) that exists and is not deleted,
with \`cascadeThreadIds\`: the visible threads that archiving
(\`action: "archive"\`) or deleting (\`action: "delete"\`) it would also
affect, matching the cascade \`archiveAll\` and \`delete\` apply. Archive
omits threads already archived; delete includes them. Hidden threads,
deleted threads and unknown ids are omitted.
Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_regenerateTitle": `Generate a new title from the thread's first task message, its latest user
messages, and the agent's latest replies, in the task's language. The
current title is kept when it still fits, when no title service is
available, or when generation fails, and the call rejects with the reason
on failure. Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_export": `Download the thread as a thread file: zstd-compressed JSONL with a header
line, then the thread's rows, every event in sequence order and its
attachments. A deleted thread can still be exported until its purge
starts. Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.experimental_import": `Import a thread file: recreates a deleted thread in its project. A
recreated archived thread counts as archived now. Rejects a thread that
still exists or is still being deleted, and a file whose project is not on
this server.
Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.list": `A page of the threads that match every filter given; \`limit\`, the page
size, is required. \`threadIds\` reads up to 200 threads by ID in one call,
which is how to read the status of many threads at once.`,
  "ThreadsArea.restoreEnvironment": `Ask the environment provider to restore the destroyed environment of a
thread and attach it; the provider decides what restoring means, such as
checking the recorded branch out again. Sends fail until this runs. Starts
no turn: the thread settles back to \`idle\` once the environment is ready.
Refused unless the thread's \`canRestoreEnvironment\` is true.`,
  "ThreadsArea.retry": `Re-submit a failed turn. The retry is an ordinary dispatch attempt, so a
\`sendAt\` in the future queues it on the clock and a \`message.dispatch\` hook
can still hold it; the response says which of the two happened. Refused
unless the thread's \`failedTurn\` is set and its \`retryQueued\` is false.`,
  "ThreadsArea.spawn": `Start a thread with its first message. \`environment\` says where it
works. A provider that runs in the bb server (\`placement: "server"\`, such
as bb harness) has no environment, so for it \`environment\` is not made or
reused: anything but \`project-default\` is a hint the agent is told once,
with the first message, and \`project-default\` leaves the agent to decide.`,
  "ThreadsArea.stop": `Stop the thread's work and release its loaded runtime. An explicit stop
wins over running work: a turn the machine still runs while the thread
looks idle or failed, or a turn that starts while the stop is delivered,
is interrupted. The call waits for the interrupt attempt; if the machine
cannot confirm it, the thread remains stopping. Inspect its status before
treating the stop as confirmed.`,
  "ThreadsArea.experimental_headState": `The thread's head state: to-dos, provider slash commands, session options,
extension states, plan prompt mode, model fallback, and context usage, as
of its latest event. Read from the latest stored state events without
building a timeline window; the latest timeline page embeds the same
values. \`pendingTodos\` and \`activePromptMode\` are null unless the thread
is active. Experimental: see docs/api_to_audit.md.`,
  "ThreadsArea.timeline": `A page of the thread's timeline, the rows the app shows: the latest page
unless a cursor is given. \`beforeAnchorSeq\` and \`beforeAnchorId\` are that
cursor and go together: both come from \`timelinePage.olderCursor\` of the
page read before, unchanged (\`anchorSeq\` may also be a decimal string),
and there is no older page once \`olderCursor\` is null. They are not an
event sequence to choose: for the messages around one sequence use
\`threads.message\`, and for stored events \`threads.events.list\`. With
\`afterTag\`, the \`tag\` of an earlier read, the result can be the \`delta\`
since that read instead of a page.`,
};

const contractDocs = {
  sendMessageResponseSchema: `A discriminated union rather than a flat record with nullable extras: a
\`sent\` message has no queued row and no wait, and modelling those as "null
for now" would invite every caller to check fields that cannot exist.`,
  retryTurnResponseSchema: `What a retry did, mirroring \`sendMessageResponseSchema\`: a retry is a
dispatch of a turn that already exists, so it is delivered or queued on
exactly the same terms as a send. The two retry-specific facts ride along,
because a caller that let the server pick the turn has no other way to learn
which one it picked.`,
  threadListQuerySchema: `Reads the \`threadIds\` list filter. The empty string is the empty set, so a
caller with no IDs gets no threads instead of every thread.`,
  threadCountGroupBySchema: `Grouping for \`GET /threads/count\`. Omitted, the route answers one total.
\`host\` groups by the host the thread's environment lives on; a thread with
no environment yet counts under the \`null\` key.`,
  threadCountResponseSchema: `\`total\` is always the count of every matching thread. \`groups\` is present
exactly when \`groupBy\` was requested — an ungrouped count has no group list,
rather than one anonymous group.`,
};

const documentation = new Map([
  [
    fileURLToPath(
      new URL("../src/areas/threads.ts", import.meta.url),
    ).replaceAll("\\", "/"),
    threadDocs,
  ],
  [
    fileURLToPath(
      new URL("../../server-contract/src/api/threads.ts", import.meta.url),
    ).replaceAll("\\", "/"),
    contractDocs,
  ],
]);

function documentDeclarations(file, text, docs) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const positions = new Map();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      const [declaration] = statement.declarationList.declarations;
      positions.set(
        declaration.name.getText(source),
        statement.getStart(source),
      );
    }
    if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      positions.set(statement.name.text, statement.getStart(source));
    }
    if (ts.isInterfaceDeclaration(statement)) {
      for (const member of statement.members) {
        if (!member.name) continue;
        const key = statement.name.text + "." + member.name.getText(source);
        if (!positions.has(key)) positions.set(key, member.getStart(source));
      }
    }
  }
  const comments = Object.entries(docs).map(([key, doc]) => {
    const start = positions.get(key);
    if (start === undefined || doc.includes("*/")) {
      throw new Error("Invalid SDK documentation for " + key);
    }
    const comment = doc.includes("\n")
      ? [
          "/**",
          ...doc.split("\n").map((line) => (line ? " * " + line : " *")),
          " */",
        ].join("\n")
      : "/** " + doc + " */";
    return { start, comment };
  });
  for (const { start, comment } of comments.sort((a, b) => b.start - a.start)) {
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const indent = text.slice(lineStart, start).match(/^[ \t]*/u)[0];
    text =
      text.slice(0, start) +
      comment.replaceAll("\n", "\n" + indent) +
      "\n" +
      indent +
      text.slice(start);
  }
  return text;
}

export function documentPublicSdk(declarations) {
  return documentDeclarations("index.d.ts", declarations, {
    ...contractDocs,
    ...threadDocs,
  });
}

export function createDocumentedProgram(files, options, previous) {
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (file) => {
    const text = read(file);
    const docs = documentation.get(file.replaceAll("\\", "/"));
    return docs && text !== undefined
      ? documentDeclarations(file, text, docs)
      : text;
  };
  return ts.createProgram(files, options, host, previous);
}
