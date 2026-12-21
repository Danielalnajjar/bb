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
  expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(JSON.parse(String(init?.body))).toEqual({ kind: "unavailable" });
  fetchSpy.mockRestore();
});
