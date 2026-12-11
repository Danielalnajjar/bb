import { describe, expect, it, vi } from "vitest";
import { isProcessGroupAlive, stopProcessGroup } from "./pending-server.js";

describe("pending-server process group guards", () => {
  it.each([0, 1, -5, Number.NaN, 1.5, Number.POSITIVE_INFINITY])(
    "rejects invalid pid %s without calling process.kill",
    async (invalidPid) => {
      const killSpy = vi.spyOn(process, "kill");
      try {
        expect(isProcessGroupAlive(invalidPid)).toBe(false);
        await stopProcessGroup({
          pid: invalidPid,
          timeoutMs: 100,
          now: () => 0,
          sleep: async () => undefined,
        });
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
      }
    },
  );
});
