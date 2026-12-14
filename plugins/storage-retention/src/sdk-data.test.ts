import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { expect, it } from "vitest";
import { readThreadsInEnvironments } from "./sdk-data.js";

function fakeApi(list: (environmentId: string) => Promise<unknown[]>) {
  return {
    sdk: {
      threads: {
        list: ({ environmentId }: { environmentId: string }) =>
          list(environmentId),
      },
    },
  } as unknown as BbPluginApi;
}

it("lists 247 environments with at most a few lists in flight and keeps the order", async () => {
  let inFlight = 0;
  let peak = 0;
  const api = fakeApi(async (environmentId) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    return [{ id: `thr_${environmentId}` }];
  });
  const ids = Array.from({ length: 247 }, (_, i) => `env_${i}`);
  const rows = await readThreadsInEnvironments(api, ids);
  expect(rows.map((row) => row.id)).toEqual(ids.map((id) => `thr_${id}`));
  expect(peak).toBeLessThanOrEqual(4);
});

it("fails the whole read and starts no more lists after the first failure", async () => {
  const started: string[] = [];
  const api = fakeApi(async (environmentId) => {
    started.push(environmentId);
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (environmentId === "env_2")
      throw new experimental_BbHttpError({
        status: 503,
        code: null,
        message: "DB read worker 0 already has 32 tasks waiting",
        body: null,
      });
    return [];
  });
  const ids = Array.from({ length: 247 }, (_, i) => `env_${i}`);
  await expect(readThreadsInEnvironments(api, ids)).rejects.toMatchObject({
    status: 503,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(started.length).toBeLessThan(10);
});
