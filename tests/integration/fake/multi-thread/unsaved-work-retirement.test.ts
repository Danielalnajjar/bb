import { eq } from "drizzle-orm";
import { environments } from "@bb/db";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { archiveThread, getEnvironment } from "../../helpers/api.js";
import { waitForPathRemoval } from "../../helpers/assertions.js";
import {
  createProjectFixture,
  createReadyHostThread,
} from "../../helpers/fixtures.js";
import { withHarness } from "../../helpers/harness.js";
import { runGit } from "../../helpers/seed.js";
import { scaleTimeoutMs } from "../../helpers/time.js";
import { DEFAULT_TIMEOUT_MS } from "./shared.js";

const TEARDOWN_TIMEOUT_MS = scaleTimeoutMs(30_000);
const TEST_TIMEOUT_MS = scaleTimeoutMs(120_000);

describe("fake provider retirement of a worktree with unsaved work", () => {
  it(
    "keeps an untracked file through automatic retirement until cleanup --recover",
    () =>
      withHarness(
        { builtinPlugins: ["environment-git-worktree"] },
        async (harness) => {
          const project = await createProjectFixture(harness, {
            name: "Unsaved Work Retirement",
          });
          const { environment, thread } = await createReadyHostThread(harness, {
            projectId: project.id,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            workspace: { type: "managed-worktree" },
          });
          const workspacePath = environment.path;
          const branchName = environment.branchName;
          if (!workspacePath || !branchName) {
            throw new Error("Managed worktree path or branch was not assigned");
          }
          const notesPath = path.join(workspacePath, "notes.md");
          await fs.writeFile(notesPath, "unsaved\n");

          await archiveThread(harness.api, thread.id);
          await expect
            .poll(
              async () =>
                (await getEnvironment(harness.api, environment.id)).lifecycle
                  .phase,
              { timeout: DEFAULT_TIMEOUT_MS },
            )
            .toBe("retiring");
          harness.db
            .update(environments)
            .set({ retireAt: Date.now() - 1 })
            .where(eq(environments.id, environment.id))
            .run();
          const failed = await vi.waitUntil(
            async () => {
              await harness.server.sweepEnvironments();
              const { lifecycle } = await getEnvironment(
                harness.api,
                environment.id,
              );
              if (lifecycle.teardown?.status === "removed") {
                throw new Error("Worktree with unsaved work was removed");
              }
              return lifecycle.teardown?.status === "failed"
                ? lifecycle.teardown
                : false;
            },
            { timeout: TEARDOWN_TIMEOUT_MS },
          );
          expect(failed.message).toContain("notes.md");
          await expect(fs.readFile(notesPath, "utf8")).resolves.toBe(
            "unsaved\n",
          );
          await expect(
            runGit({
              args: ["rev-parse", "--verify", `refs/heads/${branchName}`],
              cwd: harness.repoDir,
            }),
          ).resolves.toBeTruthy();

          const recovered = await harness.api.environments[":id"].cleanup.$post(
            {
              param: { id: environment.id },
              query: { recover: "true" },
            },
          );
          expect(recovered.status).toBe(200);
          await vi.waitUntil(
            async () =>
              (await getEnvironment(harness.api, environment.id)).lifecycle
                .teardown?.status === "removed",
            { timeout: TEARDOWN_TIMEOUT_MS },
          );
          await waitForPathRemoval(workspacePath, DEFAULT_TIMEOUT_MS);
        },
      ),
    TEST_TIMEOUT_MS,
  );

  it(
    "moves gitignored work out and removes the worktree on automatic retirement",
    () =>
      withHarness(
        { builtinPlugins: ["environment-git-worktree"] },
        async (harness) => {
          const project = await createProjectFixture(harness, {
            name: "Ignored Work Retirement",
          });
          const { environment, thread } = await createReadyHostThread(harness, {
            projectId: project.id,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            workspace: { type: "managed-worktree" },
          });
          const workspacePath = environment.path;
          if (!workspacePath) {
            throw new Error("Managed worktree path was not assigned");
          }
          await fs.appendFile(
            path.join(harness.repoDir, ".git", "info", "exclude"),
            ".context/\nnode_modules/\n",
          );
          await fs.mkdir(path.join(workspacePath, ".context"));
          await fs.writeFile(
            path.join(workspacePath, ".context", "comparison.md"),
            "evidence\n",
          );
          await fs.mkdir(path.join(workspacePath, "node_modules"));
          await fs.writeFile(
            path.join(workspacePath, "node_modules", "index.js"),
            "regenerable\n",
          );

          await archiveThread(harness.api, thread.id);
          await expect
            .poll(
              async () =>
                (await getEnvironment(harness.api, environment.id)).lifecycle
                  .phase,
              { timeout: DEFAULT_TIMEOUT_MS },
            )
            .toBe("retiring");
          harness.db
            .update(environments)
            .set({ retireAt: Date.now() - 1 })
            .where(eq(environments.id, environment.id))
            .run();
          await vi.waitUntil(
            async () => {
              await harness.server.sweepEnvironments();
              const { lifecycle } = await getEnvironment(
                harness.api,
                environment.id,
              );
              if (lifecycle.teardown?.status === "failed") {
                throw new Error(lifecycle.teardown.message ?? "failed");
              }
              return lifecycle.teardown?.status === "removed";
            },
            { timeout: TEARDOWN_TIMEOUT_MS },
          );
          await waitForPathRemoval(workspacePath, DEFAULT_TIMEOUT_MS);

          const worktreesRoot = path.dirname(path.dirname(workspacePath));
          const keptRoot = path.join(
            path.dirname(worktreesRoot),
            "kept-files",
            path.relative(worktreesRoot, workspacePath),
          );
          const [removedAt, ...others] = await fs.readdir(keptRoot);
          expect(others).toEqual([]);
          await expect(
            fs.readFile(
              path.join(keptRoot, removedAt!, ".context", "comparison.md"),
              "utf8",
            ),
          ).resolves.toBe("evidence\n");
          await expect(
            fs.access(path.join(keptRoot, removedAt!, "node_modules")),
          ).rejects.toThrow();
        },
      ),
    TEST_TIMEOUT_MS,
  );
});
