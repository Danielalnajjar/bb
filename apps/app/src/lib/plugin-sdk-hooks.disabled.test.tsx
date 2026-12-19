// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginContext } from "@/components/plugin/plugin-context";
import { pluginShellSummaryQueryKey } from "@/hooks/queries/query-keys";
import { makePluginShellSummary } from "@/test/fixtures/plugins";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { experimental_useRpcKeyedQuery } from "./plugin-sdk-hooks";
import type { ReactNode } from "react";

const testContract = defineRpcContract({
  pullRequests: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.object({ outcome: z.literal("absent") })),
  },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("experimental_useRpcKeyedQuery cross-plugin disabled guard", () => {
  it("does not POST when the target plugin is disabled in pluginShellSummary", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { queryClient, wrapper: BaseWrapper } =
      createQueryClientTestHarness();
    queryClient.setQueryData(pluginShellSummaryQueryKey(), [
      makePluginShellSummary({
        id: "bb--github-pr-status",
        enabled: false,
        status: "disabled",
      }),
    ]);

    const wrapper = ({ children }: { children: ReactNode }) => (
      <BaseWrapper>
        <PluginContext.Provider value="t3-code-sidebar-v2">
          {children}
        </PluginContext.Provider>
      </BaseWrapper>
    );

    const { result } = renderHook(
      () =>
        experimental_useRpcKeyedQuery({
          contract: testContract,
          pluginId: "bb--github-pr-status",
          method: "pullRequests",
          keys: ["env_1"],
          enabled: true,
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(result.current.error?.code).toBe("plugin_not_running"),
    );
    expect(result.current.isLoading).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await result.current.refetch();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
