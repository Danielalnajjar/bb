// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadConversationOutlineReadResponse } from "@bb/server-contract";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";

const conversationOutlineMock = vi.hoisted(() =>
  vi.fn<
    (args: {
      threadId: string;
      role?: "user" | "assistant";
      afterTag?: string;
    }) => Promise<ThreadConversationOutlineReadResponse>
  >(),
);

vi.mock("@/lib/sdk", () => ({
  sdk: {
    threads: {
      conversationOutline: conversationOutlineMock,
    },
  },
}));

vi.mock("@/hooks/useRealtimeSubscription", () => ({
  useThreadDetailRealtimeSubscription: () => {},
}));

import { useThreadConversationOutline } from "./thread-panel-queries";

afterEach(() => {
  cleanup();
  conversationOutlineMock.mockReset();
});

describe("useThreadConversationOutline", () => {
  it("sends afterTag on remount and reuses cached items on unchanged response", async () => {
    const initialItems = [
      {
        id: "u1",
        messageSeq: 1,
        role: "user" as const,
        preview: "First prompt",
        attachmentSummary: null,
      },
    ];
    conversationOutlineMock
      .mockResolvedValueOnce({
        items: initialItems,
        maxSeq: 10,
        tag: "tag-v1",
      })
      .mockResolvedValueOnce({
        unchanged: true,
        maxSeq: 15,
        tag: "tag-v1",
      });

    const { wrapper } = createQueryClientTestHarness();
    const first = renderHook(
      () => useThreadConversationOutline("thr_1", "user", { staleTime: 0 }),
      { wrapper },
    );
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(first.result.current.data).toEqual({
      items: initialItems,
      maxSeq: 10,
      tag: "tag-v1",
    });
    expect(conversationOutlineMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ threadId: "thr_1", role: "user" }),
    );
    expect(
      conversationOutlineMock.mock.calls[0]?.[0]?.afterTag,
    ).toBeUndefined();
    first.unmount();

    const second = renderHook(
      () => useThreadConversationOutline("thr_1", "user", { staleTime: 0 }),
      { wrapper },
    );
    await waitFor(() => expect(second.result.current.data?.maxSeq).toBe(15));
    expect(second.result.current.data?.items).toEqual(initialItems);
    expect(conversationOutlineMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        threadId: "thr_1",
        role: "user",
        afterTag: "tag-v1",
      }),
    );
  });
});
