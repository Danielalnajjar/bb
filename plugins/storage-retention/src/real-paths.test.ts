import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, expect, it } from "vitest";
import hostEntry from "./host.js";
import { resolveRealPath } from "./real-paths.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});
async function fixture() {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "bb-real-paths-")),
  );
  directories.push(dir);
  await fs.mkdir(path.join(dir, "storage", "thr_a", "work"), {
    recursive: true,
  });
  await fs.mkdir(path.join(dir, "projects"));
  return dir;
}

it.skipIf(process.platform === "win32")(
  "resolves folders through links, including links to places that do not exist yet",
  async () => {
    const dir = await fixture();
    const real = path.join(dir, "storage", "thr_a", "work");
    await fs.symlink(real, path.join(dir, "projects", "alias"));
    await fs.symlink(
      path.join(dir, "storage", "thr_a", "later"),
      path.join(dir, "projects", "dangling"),
    );
    await fs.symlink(
      path.join(dir, "projects", "b"),
      path.join(dir, "projects", "a"),
    );
    await fs.symlink(
      path.join(dir, "projects", "a"),
      path.join(dir, "projects", "b"),
    );

    expect(await resolveRealPath(path.join(dir, "projects", "alias"))).toBe(
      real,
    );
    expect(
      await resolveRealPath(path.join(dir, "projects", "alias", "src", "x.ts")),
    ).toBe(path.join(real, "src", "x.ts"));
    expect(
      await resolveRealPath(path.join(dir, "projects", "dangling", "repo")),
    ).toBe(path.join(dir, "storage", "thr_a", "later", "repo"));
    expect(
      await resolveRealPath(path.join(dir, "projects", "absent", "repo")),
    ).toBe(path.join(dir, "projects", "absent", "repo"));
    expect(await resolveRealPath(path.join(dir, "projects", "a"))).toBeNull();
    await fs.mkdir(path.join(dir, "storage", "thr_a", "work", "deep"), {
      recursive: true,
    });
    await fs.symlink("../later", path.join(real, "deep", "relative"));
    expect(
      await resolveRealPath(
        path.join(dir, "projects", "alias", "deep", "relative"),
      ),
    ).toBe(path.join(real, "later"));
    expect(await resolveRealPath(`${dir}/projects/alias/../missing/x`)).toBe(
      path.join(dir, "storage", "thr_a", "missing", "x"),
    );
    expect(await resolveRealPath("relative/path")).toBeNull();
  },
);

it.skipIf(process.platform === "win32")(
  "reports a folder it cannot read as unknown instead of leaving it out",
  async () => {
    const dir = await fixture();
    await fs.symlink(
      path.join(dir, "storage"),
      path.join(dir, "projects", "link"),
    );
    await fs.mkdir(path.join(dir, "projects", "locked"));
    await fs.chmod(path.join(dir, "projects", "locked"), 0o000);
    try {
      const worker = experimental_createHostEntryHarness(hostEntry);
      const result = await worker.experimental_call("resolvePaths", {
        rootPath: path.join(dir, "projects", "link"),
        paths: [
          path.join(dir, "projects", "link", "thr_a"),
          path.join(dir, "projects", "locked", "inside"),
          "relative",
        ],
      });
      expect(result.root).toBe(path.join(dir, "storage"));
      expect(result.paths).toEqual([
        {
          outcome: "resolved",
          path: path.join(dir, "projects", "link", "thr_a"),
          real: path.join(dir, "storage", "thr_a"),
        },
        ...(process.getuid?.() === 0
          ? [
              {
                outcome: "resolved" as const,
                path: path.join(dir, "projects", "locked", "inside"),
                real: path.join(dir, "projects", "locked", "inside"),
              },
            ]
          : [
              {
                outcome: "unknown" as const,
                path: path.join(dir, "projects", "locked", "inside"),
              },
            ]),
        { outcome: "unknown", path: "relative" },
      ]);
    } finally {
      await fs.chmod(path.join(dir, "projects", "locked"), 0o700);
    }
  },
);
