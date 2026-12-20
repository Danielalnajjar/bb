// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PromptSuggestionState } from "@bb/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PluginComposerHostProvider,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { mergePromptSuggestionState } from "../cache-owners/prompt-suggestion-cache-owner";
import { REALTIME_THREAD_CHANGE_REGISTRY } from "../cache-owners/realtime-cache-registry";
import { usePromptSuggestion } from "./prompt-suggestion";

const thread = vi.hoisted(() => ({
  current: { status: "idle", updatedAt: 1, queuedMessageCount: 0 },
}));

vi.mock("./thread-queries", () => ({
  useThread: () => ({ data: thread.current }),
}));

function state(
  overrides: Partial<PromptSuggestionState> = {},
): PromptSuggestionState {
  return {
    mode: "button",
    eligible: true,
    reason: null,
    sourceTurnId: "turn-1",
    status: "none",
    text: null,
    ...overrides,
  };
}

type Answer = PromptSuggestionState | Promise<PromptSuggestionState>;
let answers: Record<"GET" | "mode" | "sample", Array<() => Answer>>;
let calls: string[];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function deferred(): {
  promise: Promise<PromptSuggestionState>;
  resolve: (value: PromptSuggestionState) => void;
} {
  let resolve!: (value: PromptSuggestionState) => void;
  const promise = new Promise<PromptSuggestionState>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  thread.current = { status: "idle", updatedAt: 1, queuedMessageCount: 0 };
  answers = { GET: [], mode: [], sample: [] };
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const kind =
        init?.method === "POST"
          ? path.endsWith("/mode")
            ? "mode"
            : "sample"
          : "GET";
      calls.push(kind);
      const next =
        answers[kind].length > 1 ? answers[kind].shift()! : answers[kind][0];
      if (next === undefined) throw new Error(`no answer for ${kind}`);
      return json(await next());
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function wrapperFor(host: PluginComposerHost | null = null) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <PluginComposerHostProvider value={host}>
        {children}
      </PluginComposerHostProvider>
    </QueryClientProvider>
  );
  return { queryClient, wrapper };
}

function renderSuggestion(host: PluginComposerHost | null = null) {
  const { wrapper, queryClient } = wrapperFor(host);
  const view = renderHook(() => usePromptSuggestion({ threadId: "thr_1" }), {
    wrapper,
  });
  return { ...view, queryClient };
}

describe("usePromptSuggestion", () => {
  it("keeps a late sample answer for an older turn out of the current turn's state", async () => {
    answers.GET = [() => state()];
    const view = renderSuggestion();
    await waitFor(() =>
      expect(view.result.current?.state?.sourceTurnId).toBe("turn-1"),
    );

    const late = deferred();
    answers.sample = [() => late.promise];
    let sampled!: Promise<unknown>;
    act(() => {
      sampled = view.result.current!.sample({
        trigger: "button",
        sourceTurnId: "turn-1",
      });
    });
    await waitFor(() => expect(calls).toContain("sample"));

    answers.GET = [() => state({ sourceTurnId: "turn-2" })];
    thread.current = { status: "idle", updatedAt: 2, queuedMessageCount: 0 };
    view.rerender();
    await waitFor(() =>
      expect(view.result.current?.state?.sourceTurnId).toBe("turn-2"),
    );

    await act(async () => {
      late.resolve(state({ status: "ready", text: "meant for turn one" }));
      await sampled;
    });
    expect(view.result.current?.state).toMatchObject({
      sourceTurnId: "turn-2",
      status: "none",
      text: null,
    });
    const current = view.queryClient.getQueryData<PromptSuggestionState>([
      "thread",
      "thr_1",
      "prompt-suggestion",
      "idle",
      2,
      0,
    ]);
    expect(current).toMatchObject({ sourceTurnId: "turn-2", status: "none" });
  });

  it("drops an earlier mode answer that arrives after a later one", async () => {
    answers.GET = [() => state()];
    const view = renderSuggestion();
    await waitFor(() => expect(view.result.current?.state).not.toBeNull());
    const first = deferred();
    const second = deferred();
    answers.mode = [() => first.promise, () => second.promise];
    let a!: Promise<void>;
    let b!: Promise<void>;
    act(() => {
      a = view.result.current!.setMode("automatic");
      b = view.result.current!.setMode("off");
    });
    await act(async () => {
      second.resolve(state({ mode: "off" }));
      await b;
      first.resolve(state({ mode: "automatic" }));
      await a;
    });
    await waitFor(() => expect(view.result.current?.state?.mode).toBe("off"));
    expect(
      view.queryClient
        .getQueriesData<PromptSuggestionState>({
          queryKey: ["thread", "thr_1", "prompt-suggestion"],
        })
        .map(([, data]) => data?.mode),
    ).toEqual(["off"]);
  });

  it("polls a pending sample until it settles", async () => {
    answers.GET = [
      () => state({ status: "pending" }),
      () => state({ status: "ready", text: "next" }),
    ];
    const view = renderSuggestion();
    await waitFor(() =>
      expect(view.result.current?.state?.status).toBe("pending"),
    );
    await waitFor(
      () => expect(view.result.current?.state?.status).toBe("ready"),
      {
        timeout: 4_000,
      },
    );
    expect(
      calls.filter((call) => call === "GET").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("never lets a pending read overwrite a finished result for the same turn", async () => {
    answers.GET = [() => state()];
    const view = renderSuggestion();
    await waitFor(() => expect(view.result.current?.state).not.toBeNull());
    answers.sample = [() => state({ status: "ready", text: "next" })];
    await act(async () => {
      await view.result.current!.sample({
        trigger: "button",
        sourceTurnId: "turn-1",
      });
    });
    answers.GET = [() => state({ status: "pending" })];
    await act(async () => {
      await view.queryClient.refetchQueries({
        queryKey: ["thread", "thr_1", "prompt-suggestion"],
      });
    });
    await waitFor(() =>
      expect(view.result.current?.state).toMatchObject({
        status: "ready",
        text: "next",
      }),
    );
    expect(
      view.queryClient.getQueryData<PromptSuggestionState>([
        "thread",
        "thr_1",
        "prompt-suggestion",
        "idle",
        1,
        0,
      ]),
    ).toMatchObject({ status: "ready", text: "next" });
  });

  it("keeps a sample answer stored while an earlier read was still in flight", async () => {
    answers.GET = [() => state()];
    const view = renderSuggestion();
    await waitFor(() => expect(view.result.current?.state).not.toBeNull());
    const slowRead = deferred();
    answers.GET = [() => slowRead.promise];
    const readsBefore = calls.filter((call) => call === "GET").length;
    let refetched!: Promise<unknown>;
    act(() => {
      refetched = view.queryClient.refetchQueries({
        queryKey: ["thread", "thr_1", "prompt-suggestion"],
      });
    });
    await waitFor(() =>
      expect(calls.filter((call) => call === "GET").length).toBeGreaterThan(
        readsBefore,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    answers.sample = [() => state({ status: "ready", text: "next" })];
    await act(async () => {
      await view.result.current!.sample({
        trigger: "button",
        sourceTurnId: "turn-1",
      });
    });
    await act(async () => {
      slowRead.resolve(state({ status: "none" }));
      await refetched;
    });
    await waitFor(() =>
      expect(view.result.current?.state).toMatchObject({
        status: "ready",
        text: "next",
      }),
    );
  });

  it("keeps the owner's later mode when an earlier sample answers last", async () => {
    answers.GET = [() => state({ mode: "automatic" })];
    const view = renderSuggestion();
    await waitFor(() => expect(view.result.current?.state).not.toBeNull());
    const late = deferred();
    answers.sample = [() => late.promise];
    answers.mode = [() => state({ mode: "off" })];
    answers.GET = [() => state({ mode: "off" })];
    let sampled!: Promise<unknown>;
    act(() => {
      sampled = view.result.current!.sample({
        trigger: "automatic",
        sourceTurnId: "turn-1",
      });
    });
    await waitFor(() => expect(calls).toContain("sample"));
    await act(async () => {
      await view.result.current!.setMode("off");
    });
    await act(async () => {
      late.resolve(
        state({ mode: "automatic", status: "ready", text: "too late" }),
      );
      await sampled;
    });
    await waitFor(() =>
      expect(view.result.current?.state).toMatchObject({
        mode: "off",
        text: null,
      }),
    );
  });

  it("keeps a retried sample's result when an older failed read answers last", async () => {
    answers.GET = [() => state({ status: "failed" })];
    const view = renderSuggestion();
    await waitFor(() =>
      expect(view.result.current?.state?.status).toBe("failed"),
    );
    const slowRead = deferred();
    answers.GET = [() => slowRead.promise];
    const readsBefore = calls.filter((call) => call === "GET").length;
    let refetched!: Promise<unknown>;
    act(() => {
      refetched = view.queryClient.refetchQueries({
        queryKey: ["thread", "thr_1", "prompt-suggestion"],
      });
    });
    await waitFor(() =>
      expect(calls.filter((call) => call === "GET").length).toBeGreaterThan(
        readsBefore,
      ),
    );
    answers.sample = [() => state({ status: "ready", text: "next" })];
    await act(async () => {
      await view.result.current!.sample({
        trigger: "button",
        sourceTurnId: "turn-1",
      });
    });
    await act(async () => {
      slowRead.resolve(state({ status: "failed" }));
      await refetched;
    });
    await waitFor(() =>
      expect(view.result.current?.state).toMatchObject({
        status: "ready",
        text: "next",
      }),
    );
  });

  it("keeps the owner's new mode when a read that began during the mode write answers last", async () => {
    answers.GET = [
      () => state({ mode: "automatic", status: "ready", text: "next" }),
    ];
    const view = renderSuggestion();
    await waitFor(() =>
      expect(view.result.current?.state?.status).toBe("ready"),
    );
    const modeWrite = deferred();
    answers.mode = [() => modeWrite.promise];
    let wrote!: Promise<void>;
    act(() => {
      wrote = view.result.current!.setMode("off");
    });
    await waitFor(() => expect(calls).toContain("mode"));
    const slowRead = deferred();
    answers.GET = [() => slowRead.promise];
    const readsBefore = calls.filter((call) => call === "GET").length;
    let refetched!: Promise<unknown>;
    act(() => {
      refetched = view.queryClient.refetchQueries({
        queryKey: ["thread", "thr_1", "prompt-suggestion"],
      });
    });
    await waitFor(() =>
      expect(calls.filter((call) => call === "GET").length).toBeGreaterThan(
        readsBefore,
      ),
    );
    await act(async () => {
      modeWrite.resolve(state({ mode: "off" }));
      await wrote;
    });
    await act(async () => {
      slowRead.resolve(
        state({ mode: "automatic", status: "ready", text: "next" }),
      );
      await refetched;
    });
    await waitFor(() =>
      expect(view.result.current?.state).toMatchObject({
        mode: "off",
        text: null,
      }),
    );
  });

  it("lets a retried sample's pending state replace a failure", () => {
    expect(
      mergePromptSuggestionState(
        state({ status: "failed" }),
        state({ status: "pending" }),
      ),
    ).toMatchObject({ status: "pending" });
    expect(
      mergePromptSuggestionState(
        state({ status: "ready", text: "next" }),
        state({ status: "none" }),
      ),
    ).toMatchObject({ status: "none" });
    expect(
      mergePromptSuggestionState(
        state({ status: "ready", text: "next" }),
        state({ status: "none", mode: "off" }),
      ),
    ).toMatchObject({ status: "none", mode: "off" });
  });

  it("offers nothing inside a sent-message or queued-message editor", async () => {
    answers.GET = [() => state({ status: "ready", text: "next" })];
    for (const textEffectKey of [
      "sent-message:thr_1:op_1",
      "queued-message:thr_1:q_1:s_1",
    ]) {
      const view = renderSuggestion({ textEffectKey } as PluginComposerHost);
      expect(view.result.current).toBeNull();
      view.unmount();
    }
    expect(calls).toEqual([]);
  });

  it("refreshes on the thread's queue and interaction changes", () => {
    const queryClient = new QueryClient();
    for (const event of ["queue-changed", "interactions-changed"] as const) {
      const keys: unknown[] = REALTIME_THREAD_CHANGE_REGISTRY[
        event
      ].dirty.flatMap(
        (dirty) =>
          dirty({ queryClient, threadId: "thr_1" } as Parameters<
            typeof dirty
          >[0]) ?? [],
      );
      expect(keys).toContainEqual(["thread", "thr_1", "prompt-suggestion"]);
    }
  });
});
