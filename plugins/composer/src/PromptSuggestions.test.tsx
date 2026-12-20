// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  InternalPromptSuggestionApi,
  InternalPromptSuggestionState,
} from "@get-bb/plugin-sdk/app";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";

const fake = vi.hoisted(() => {
  const states = new Map<string, InternalPromptSuggestionState>();
  const server = new Map<string, InternalPromptSuggestionState>();
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    states,
    server,
    submitOk: true,
    revalidateGate: null as Promise<void> | null,
    samples: [] as Array<{
      threadId: string;
      trigger: string;
      sourceTurnId: string;
    }>,
    events: [] as Array<{
      threadId: string;
      kind: string;
      [key: string]: unknown;
    }>,
    modes: [] as Array<{ threadId: string; mode: string }>,
    set(threadId: string, state: InternalPromptSuggestionState) {
      states.set(threadId, state);
      version += 1;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
    reset() {
      states.clear();
      server.clear();
      this.submitOk = true;
      this.revalidateGate = null;
      this.samples.length = 0;
      this.events.length = 0;
      this.modes.length = 0;
    },
  };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  function useFakePromptSuggestion({
    threadId,
  }: {
    threadId: string | null;
  }): InternalPromptSuggestionApi | null {
    useSyncExternalStore(fake.subscribe, fake.version);
    if (threadId === null) return null;
    return {
      state: fake.states.get(threadId) ?? null,
      setMode: async (mode) => {
        fake.modes.push({ threadId, mode });
      },
      sample: async (args) => {
        fake.samples.push({ threadId, ...args });
        return fake.states.get(threadId)!;
      },
      revalidate: async () => {
        if (fake.revalidateGate !== null) await fake.revalidateGate;
        return fake.server.get(threadId) ?? fake.states.get(threadId) ?? null;
      },
      recordEvent: (event) => {
        fake.events.push({ threadId, ...event });
      },
    };
  }
  return {
    ...actual,
    internal_DO_NOT_USE_usePromptSuggestion: useFakePromptSuggestion,
  };
});

const { PromptSuggestionControls, useComposerPromptSuggestion } =
  await import("./PromptSuggestions");

let blocked = false;

function Fixture() {
  const composer = useComposer();
  const controller = useComposerPromptSuggestion({
    composer,
    blocked,
    onInserted: () => undefined,
  });
  return (
    <>
      <textarea
        aria-label="Draft"
        value={composer.draft.text}
        onChange={(event) =>
          composer.replace({ text: event.target.value, mentions: [] })
        }
        onKeyDown={(event) => {
          controller.handleKey(event.nativeEvent);
        }}
      />
      {controller.ghost ? (
        <p data-testid="ghost">{controller.ghost.text}</p>
      ) : null}
      <button
        type="button"
        onClick={() =>
          void controller.submitWithAttribution(
            composer.draft.text,
            async () => fake.submitOk,
          )
        }
      >
        Send
      </button>
      <PromptSuggestionControls controller={controller} disabled={false} />
    </>
  );
}

function ready(
  text = "now add a test for it",
  overrides: Partial<InternalPromptSuggestionState> = {},
): InternalPromptSuggestionState {
  return {
    mode: "automatic",
    eligible: true,
    reason: null,
    sourceTurnId: "turn-1",
    status: "ready",
    text,
    ...overrides,
  };
}

function render(threadId = "thr_owner") {
  return renderSlot(
    { component: Fixture },
    {},
    {
      composer: {
        scope: {
          kind: "thread",
          threadId,
          projectId: "proj_1",
          environmentId: "env_1",
        },
      },
    },
  );
}

beforeEach(() => {
  fake.reset();
  blocked = false;
});
afterEach(cleanup);

it("Tab inserts the suggestion as an editable draft and never sends", async () => {
  fake.set("thr_owner", ready());
  const slot = render();
  expect(slot.getByTestId("ghost").textContent).toBe("now add a test for it");
  const box = slot.getByRole("textbox", { name: "Draft" });
  await act(async () => {
    fireEvent.keyDown(box, { key: "Tab" });
  });
  expect(slot.inspection.composer.text).toBe("now add a test for it");
  expect(slot.queryByTestId("ghost")).toBeNull();
  fireEvent.change(box, { target: { value: "now add a test for it first" } });
  expect(slot.inspection.composer.text).toBe("now add a test for it first");
  expect(slot.inspection.composer.submits).toEqual([]);
  expect(fake.events.map((event) => event.kind)).toEqual([
    "displayed",
    "inserted",
  ]);
});

it("the Insert chip inserts on tap", async () => {
  fake.set("thr_owner", ready());
  const slot = render();
  await act(async () => {
    fireEvent.click(
      slot.getByRole("button", {
        name: "Insert the suggested message as an editable draft",
      }),
    );
  });
  expect(slot.inspection.composer.text).toBe("now add a test for it");
  expect(slot.inspection.composer.submits).toEqual([]);
});

it("a result that lands after typing never replaces the typed draft", async () => {
  fake.set("thr_owner", ready("x", { status: "pending", text: null }));
  const slot = render();
  await slot.behavior.setComposerText("my own words");
  await act(async () => {
    fake.set("thr_owner", ready());
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
  const box = slot.getByRole("textbox", { name: "Draft" });
  const tab = new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
  });
  box.dispatchEvent(tab);
  expect(tab.defaultPrevented).toBe(false);
  expect(slot.inspection.composer.text).toBe("my own words");
});

it("a result that lands during voice input never replaces the transcript", async () => {
  blocked = true;
  fake.set("thr_owner", ready("x", { status: "pending", text: null }));
  const slot = render();
  await act(async () => {
    fake.set("thr_owner", ready());
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
  await slot.behavior.setComposerText("transcribed voice note");
  blocked = false;
  await act(async () => {
    fake.set("thr_owner", ready());
  });
  fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
    key: "Tab",
  });
  expect(slot.inspection.composer.text).toBe("transcribed voice note");
  expect(slot.queryByTestId("ghost")).toBeNull();
});

it("another thread's late result never shows in or fills a switched-to thread", async () => {
  fake.set(
    "thr_other",
    ready("x", { status: "none", text: null, sourceTurnId: "turn-9" }),
  );
  const slot = render("thr_other");
  await slot.behavior.setComposerText("");
  await act(async () => {
    fake.set("thr_owner", ready("meant for the first thread"));
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
  fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
    key: "Tab",
  });
  expect(slot.inspection.composer.text).toBe("");
});

it("a newer source turn hides the older suggestion", async () => {
  fake.set("thr_owner", ready());
  const slot = render();
  expect(slot.queryByTestId("ghost")).not.toBeNull();
  await act(async () => {
    fake.set(
      "thr_owner",
      ready("x", { sourceTurnId: "turn-2", status: "none", text: null }),
    );
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
});

it("Tab without a suggestion keeps its default behaviour", () => {
  fake.set(
    "thr_owner",
    ready("x", { status: "none", text: null, mode: "off" }),
  );
  const slot = render();
  const tab = new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
  });
  slot.getByRole("textbox", { name: "Draft" }).dispatchEvent(tab);
  expect(tab.defaultPrevented).toBe(false);
  expect(fake.samples).toEqual([]);
});

it("Escape dismisses the suggestion", async () => {
  fake.set("thr_owner", ready());
  const slot = render();
  await act(async () => {
    fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
      key: "Escape",
    });
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
  expect(slot.inspection.composer.text).toBe("");
  expect(fake.events.at(-1)).toMatchObject({ kind: "dismissed" });
});

it("Automatic asks once per source turn; Button waits for Suggest; Off never asks", async () => {
  fake.set("thr_auto", ready("x", { status: "none", text: null }));
  const auto = render("thr_auto");
  await act(async () => {
    fake.set("thr_auto", ready("x", { status: "none", text: null }));
  });
  expect(fake.samples).toEqual([
    { threadId: "thr_auto", trigger: "automatic", sourceTurnId: "turn-1" },
  ]);
  auto.unmount();

  fake.set(
    "thr_button",
    ready("x", { mode: "button", status: "none", text: null }),
  );
  const button = render("thr_button");
  expect(fake.samples).toHaveLength(1);
  await act(async () => {
    fireEvent.click(
      button.getByRole("button", { name: "Suggest a next message" }),
    );
  });
  expect(fake.samples.at(-1)).toEqual({
    threadId: "thr_button",
    trigger: "button",
    sourceTurnId: "turn-1",
  });
  button.unmount();

  fake.set("thr_off", ready("x", { mode: "off", status: "none", text: null }));
  const off = render("thr_off");
  expect(
    off.queryByRole("button", { name: "Suggest a next message" }),
  ).toBeNull();
  expect(fake.samples).toHaveLength(2);
});

it("records the edit distance of what was sent after an insert", async () => {
  fake.set("thr_owner", ready("ship it"));
  const slot = render();
  await act(async () => {
    fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
      key: "Tab",
    });
  });
  fireEvent.change(slot.getByRole("textbox", { name: "Draft" }), {
    target: { value: "ship it now" },
  });
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
  });
  expect(fake.events.at(-1)).toMatchObject({
    kind: "sent",
    insertedLength: 7,
    sentLength: 11,
    editDistance: 4,
  });
});

it("Tab re-reads the server and inserts nothing once the thread is no longer eligible", async () => {
  fake.set("thr_owner", ready());
  fake.server.set(
    "thr_owner",
    ready("now add a test for it", {
      eligible: false,
      reason: "queued",
      status: "none",
      text: null,
    }),
  );
  const slot = render();
  expect(slot.queryByTestId("ghost")).not.toBeNull();
  await act(async () => {
    fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
      key: "Tab",
    });
  });
  expect(slot.inspection.composer.text).toBe("");
  expect(fake.events.map((event) => event.kind)).toEqual(["displayed"]);
});

it("Tab inserts nothing when the server's current source turn is newer than the offer", async () => {
  fake.set("thr_owner", ready("meant for turn one"));
  fake.server.set(
    "thr_owner",
    ready("meant for turn two", { sourceTurnId: "turn-2" }),
  );
  const slot = render();
  await act(async () => {
    fireEvent.click(
      slot.getByRole("button", {
        name: "Insert the suggested message as an editable draft",
      }),
    );
  });
  expect(slot.inspection.composer.text).toBe("");
});

it("records sent only after a submit succeeds and keeps the insert for a retry", async () => {
  fake.set("thr_owner", ready("ship it"));
  const slot = render();
  await act(async () => {
    fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
      key: "Tab",
    });
  });
  fake.submitOk = false;
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
  });
  expect(fake.events.map((event) => event.kind)).toEqual([
    "displayed",
    "inserted",
  ]);
  fake.submitOk = true;
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
  });
  expect(fake.events.filter((event) => event.kind === "sent")).toEqual([
    expect.objectContaining({
      kind: "sent",
      insertedLength: 7,
      sentLength: 7,
      editDistance: 0,
    }),
  ]);
});

it("Escape or voice during Tab's re-read cancels the insert", async () => {
  for (const interrupt of ["escape", "voice"] as const) {
    fake.reset();
    blocked = false;
    let release!: () => void;
    fake.revalidateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.set("thr_owner", ready());
    const slot = render();
    const box = slot.getByRole("textbox", { name: "Draft" });
    fireEvent.keyDown(box, { key: "Tab" });
    if (interrupt === "escape") {
      await act(async () => {
        fireEvent.keyDown(box, { key: "Escape" });
      });
    } else {
      blocked = true;
      await act(async () => {
        fake.set("thr_owner", ready());
      });
    }
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(slot.inspection.composer.text).toBe("");
    expect(fake.events.map((event) => event.kind)).not.toContain("inserted");
    slot.unmount();
  }
});

it("Button mode offers Suggest again after a failed sample, and says No suggestion when empty", () => {
  fake.set(
    "thr_failed",
    ready("x", { mode: "button", status: "failed", text: null }),
  );
  const failed = render("thr_failed");
  expect(
    failed.getByRole("button", { name: "Suggest a next message" }),
  ).not.toBeNull();
  expect(failed.queryByText("No suggestion")).toBeNull();
  failed.unmount();

  fake.set(
    "thr_empty",
    ready("x", { mode: "button", status: "empty", text: null }),
  );
  const empty = render("thr_empty");
  expect(
    empty.queryByRole("button", { name: "Suggest a next message" }),
  ).toBeNull();
  expect(empty.getByText("No suggestion")).not.toBeNull();
});

it("a Claude Code thread asks once, shows the native suggestion, inserts it on Tab without sending, and hides it after a newer turn", async () => {
  fake.set(
    "thr_claude",
    ready("x", { sourceTurnId: "claude-turn-a", status: "none", text: null }),
  );
  const slot = render("thr_claude");
  expect(fake.samples).toEqual([
    {
      threadId: "thr_claude",
      trigger: "automatic",
      sourceTurnId: "claude-turn-a",
    },
  ]);
  await act(async () => {
    fake.set(
      "thr_claude",
      ready("run the migration next", { sourceTurnId: "claude-turn-a" }),
    );
  });
  expect(slot.getByTestId("ghost").textContent).toBe("run the migration next");
  await act(async () => {
    fireEvent.keyDown(slot.getByRole("textbox", { name: "Draft" }), {
      key: "Tab",
    });
  });
  expect(slot.inspection.composer.text).toBe("run the migration next");
  expect(slot.inspection.composer.submits).toEqual([]);

  await slot.behavior.setComposerText("");
  await act(async () => {
    fake.set(
      "thr_claude",
      ready("x", {
        sourceTurnId: "claude-turn-b",
        status: "pending",
        text: null,
      }),
    );
  });
  await slot.behavior.setComposerText("my own next step");
  await act(async () => {
    fake.set(
      "thr_claude",
      ready("a late native suggestion", { sourceTurnId: "claude-turn-b" }),
    );
  });
  expect(slot.queryByTestId("ghost")).toBeNull();
  expect(slot.inspection.composer.text).toBe("my own next step");
  expect(slot.inspection.composer.submits).toEqual([]);
});

it("a thread on a provider without suggestions shows the control disabled with Codex and Claude Code named", () => {
  fake.set(
    "thr_other",
    ready("x", {
      eligible: false,
      reason: "provider",
      status: "none",
      text: null,
    }),
  );
  const slot = render("thr_other");
  const control = slot.getByRole("button", {
    name: "Next-message suggestions: Codex and Claude Code only",
  });
  expect((control as HTMLButtonElement).disabled).toBe(true);
  expect(fake.samples).toEqual([]);
});
