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
  await fs.mkdir(path.join(dir, "storage", "thr_b", "work"), {
    recursive: true,
  });
  await fs.mkdir(path.join(dir, "projects"));
  return dir;
}
const realOf = async (target: string) =>
  (await resolveRealPath(target))?.real ?? null;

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

    expect(await realOf(path.join(dir, "projects", "alias"))).toBe(real);
    expect(
      await realOf(path.join(dir, "projects", "alias", "src", "x.ts")),
    ).toBe(path.join(real, "src", "x.ts"));
    expect(await realOf(path.join(dir, "projects", "dangling", "repo"))).toBe(
      path.join(dir, "storage", "thr_a", "later", "repo"),
    );
    expect(await realOf(path.join(dir, "projects", "absent", "repo"))).toBe(
      path.join(dir, "projects", "absent", "repo"),
    );
    expect(await realOf(path.join(dir, "projects", "a"))).toBeNull();
    await fs.symlink("../later", path.join(real, "relative"));
    expect(await realOf(path.join(dir, "projects", "alias", "relative"))).toBe(
      path.join(dir, "storage", "thr_a", "later"),
    );
    expect(await realOf(`${dir}/projects/alias/../missing/x`)).toBe(
      path.join(dir, "storage", "thr_a", "missing", "x"),
    );
    expect(await realOf("relative/path")).toBeNull();
  },
);

it.skipIf(process.platform === "win32")(
  "treats a backslash in a POSIX file name as part of the name and lists every link it passes through",
  async () => {
    const dir = await fixture();
    const target = path.join(dir, "storage", "thr_b", "work");
    await fs.symlink(target, path.join(dir, "storage", "thr_a", "link"));
    await fs.symlink(
      path.join(dir, "storage", "thr_a", "link"),
      path.join(dir, "projects", "a\\b"),
    );
    const resolved = await resolveRealPath(
      path.join(dir, "projects", "a\\b", "src"),
    );
    expect(resolved).toEqual({
      real: path.join(target, "src"),
      via: [
        path.join(dir, "projects", "a\\b"),
        path.join(dir, "storage", "thr_a", "link"),
      ],
    });
    expect(await realOf(path.join(dir, "projects", "a\\missing"))).toBe(
      path.join(dir, "projects", "a\\missing"),
    );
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
          via: [path.join(dir, "projects", "link")],
        },
        ...(process.getuid?.() === 0
          ? [
              {
                outcome: "resolved" as const,
                path: path.join(dir, "projects", "locked", "inside"),
                real: path.join(dir, "projects", "locked", "inside"),
                via: [],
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
