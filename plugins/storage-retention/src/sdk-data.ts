import type { BbPluginApi } from "@get-bb/plugin-sdk";
export async function readThreads(bb: BbPluginApi, signal?: AbortSignal) {
  const rows: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
  for (let offset = 0; ; offset += 500) {
    signal?.throwIfAborted();
    const page = await bb.sdk.threads.list({
      includeHidden: true,
      limit: 500,
      offset,
      signal,
    });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
export async function readThreadsById(
  bb: BbPluginApi,
  threadIds: readonly string[],
  signal?: AbortSignal,
) {
  const rows: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
  for (let offset = 0; offset < threadIds.length; offset += 200) {
    signal?.throwIfAborted();
    rows.push(
      ...(await bb.sdk.threads.list({
        includeHidden: true,
        limit: 200,
        threadIds: threadIds.slice(offset, offset + 200),
        signal,
      })),
    );
  }
  return new Map(rows.map((thread) => [thread.id, thread]));
}
export async function readThreadsPointingAt(
  bb: BbPluginApi,
  threadId: string,
  signal?: AbortSignal,
) {
  const [children, forks] = await Promise.all([
    bb.sdk.threads.list({
      includeHidden: true,
      limit: 200,
      parentThreadId: threadId,
      signal,
    }),
    bb.sdk.threads.list({
      includeHidden: true,
      limit: 200,
      sourceThreadId: threadId,
      signal,
    }),
  ]);
  return [...children, ...forks];
}
const ENVIRONMENT_LIST_CONCURRENCY = 4;
export async function readThreadsInEnvironments(
  bb: BbPluginApi,
  environmentIds: readonly string[],
  signal?: AbortSignal,
) {
  const failed = new AbortController();
  const lanesSignal = signal
    ? AbortSignal.any([signal, failed.signal])
    : failed.signal;
  const results: Awaited<ReturnType<typeof bb.sdk.threads.list>>[] = [];
  let next = 0;
  async function lane() {
    while (next < environmentIds.length) {
      const index = next++;
      const rows: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
      for (let offset = 0; ; offset += 500) {
        lanesSignal.throwIfAborted();
        const page = await bb.sdk.threads.list({
          environmentId: environmentIds[index]!,
          includeHidden: true,
          limit: 500,
          offset,
          signal: lanesSignal,
        });
        rows.push(...page);
        if (page.length < 500) break;
      }
      results[index] = rows;
    }
  }
  try {
    await Promise.all(
      Array.from(
        {
          length: Math.min(ENVIRONMENT_LIST_CONCURRENCY, environmentIds.length),
        },
        lane,
      ),
    );
  } catch (error) {
    failed.abort();
    throw error;
  }
  return results.flat();
}
