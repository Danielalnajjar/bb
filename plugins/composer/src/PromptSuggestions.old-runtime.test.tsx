// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  internal_DO_NOT_USE_usePromptSuggestion: undefined,
}));

const { PromptSuggestionControls, useComposerPromptSuggestion } =
  await import("./PromptSuggestions");

function Fixture() {
  const composer = useComposer();
  const controller = useComposerPromptSuggestion({
    composer,
    blocked: false,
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
      <PromptSuggestionControls controller={controller} disabled={false} />
    </>
  );
}

afterEach(cleanup);

it("renders without suggestions when the host app predates them", () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 200 }));
  const slot = renderSlot(
    { component: Fixture },
    {},
    {
      composer: {
        scope: {
          kind: "thread",
          threadId: "thr_owner",
          projectId: "proj_1",
          environmentId: "env_1",
        },
      },
    },
  );
  const box = slot.getByRole("textbox", { name: "Draft" });
  fireEvent.keyDown(box, { key: "Tab" });
  fireEvent.change(box, { target: { value: "typed by hand" } });
  expect(slot.inspection.composer.text).toBe("typed by hand");
  expect(
    slot.queryByRole("button", { name: /Next-message suggestions/u }),
  ).toBeNull();
  slot.unmount();
  renderSlot(
    { component: Fixture },
    {},
    {
      composer: {
        scope: {
          kind: "thread",
          threadId: "thr_other",
          projectId: "proj_1",
          environmentId: "env_1",
        },
      },
    },
  );
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(url).toBe(
    "/api/v1/threads/thr_owner/experimental/prompt-suggestion/events",
  );
  expect(init).toMatchObject({
    method: "POST",
    credentials: "same-origin",
    headers: { "x-bb-app-surface": "web" },
  });
  expect(JSON.parse(String(init?.body))).toEqual({ kind: "unavailable" });
  fetchSpy.mockRestore();
});

it("reports again after a failed report", async () => {
  vi.resetModules();
  const fresh = await import("./PromptSuggestions");
  function FreshFixture() {
    const composer = useComposer();
    fresh.useComposerPromptSuggestion({
      composer,
      blocked: false,
      onInserted: () => undefined,
    });
    return null;
  }
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 200 }));
  const render = (threadId: string) =>
    renderSlot(
      { component: FreshFixture },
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
  render("thr_retry_a").unmount();
  await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  render("thr_retry_b").unmount();
  render("thr_retry_c");
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(String(fetchSpy.mock.calls[1]![0])).toContain("thr_retry_b");
  fetchSpy.mockRestore();
});
