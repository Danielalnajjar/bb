import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIRECTORY = "shared/plugins/antigravity-provider";
const CARRY_MARKER = "Listen to it by calling your read_file tool";

const { values } = parseArgs({
  options: {
    skills: { type: "string" },
    out: { type: "string" },
    rev: { type: "string", default: "HEAD" },
    bb: { type: "string", default: "bb" },
    "allow-dirty": { type: "boolean", default: false },
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!values.skills || !values.out) {
  fail(
    "usage: node scripts/build-antigravity-carry.mjs --skills <skills git checkout> --out <new directory> [--rev <skills rev>] [--bb <bb command>] [--allow-dirty]",
  );
}

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const skills = resolve(values.skills);
const out = resolve(values.out);
if (existsSync(out) && readdirSync(out).length > 0) {
  fail(`${out} is not empty; choose a new directory.`);
}
if (
  !values["allow-dirty"] &&
  run(
    "git",
    ["status", "--porcelain", "--", "packages", "apps", "scripts"],
    REPO_ROOT,
  ) !== ""
) {
  fail(
    "The bb checkout has uncommitted changes; commit them or pass --allow-dirty (the manifest then records dirty=true).",
  );
}

const skillsCommit = run("git", ["rev-parse", values.rev], skills);
const pluginTree = run(
  "git",
  ["rev-parse", `${skillsCommit}:${PLUGIN_DIRECTORY}`],
  skills,
);
const bbCommit = run("git", ["rev-parse", "HEAD"], REPO_ROOT);

const pluginDir = join(out, "plugin");
const vendorDir = join(pluginDir, "vendor");
mkdirSync(vendorDir, { recursive: true });

const archive = execFileSync(
  "git",
  ["archive", skillsCommit, PLUGIN_DIRECTORY],
  { cwd: skills, maxBuffer: 256 * 1024 * 1024 },
);
execFileSync(
  "tar",
  [
    "-x",
    "-C",
    pluginDir,
    "--strip-components",
    String(PLUGIN_DIRECTORY.split("/").length),
  ],
  { input: archive },
);

const packDir = join(out, "sdk");
mkdirSync(packDir);
run(
  "pnpm",
  ["pack", "--pack-destination", packDir],
  join(REPO_ROOT, "packages/plugin-sdk"),
);
const [tarball] = readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
if (!tarball) fail("pnpm pack produced no SDK tarball.");
cpSync(join(packDir, tarball), join(vendorDir, tarball));

const manifestPath = join(pluginDir, "package.json");
const pluginPackage = JSON.parse(readFileSync(manifestPath, "utf8"));
const stockSdkPin = pluginPackage.dependencies["@get-bb/plugin-sdk"];
pluginPackage.dependencies["@get-bb/plugin-sdk"] = `file:./vendor/${tarball}`;
writeFileSync(manifestPath, `${JSON.stringify(pluginPackage, null, 2)}\n`);

run("pnpm", ["install", "--offline", "--no-frozen-lockfile"], pluginDir);
run(values.bb, ["plugin", "build", "."], pluginDir);

const hostBundle = join(pluginDir, "dist/host.js");
if (!readFileSync(hostBundle, "utf8").includes(CARRY_MARKER)) {
  fail("The built host bundle does not contain the fork's audio bridge.");
}
const hostMeta = JSON.parse(
  readFileSync(join(pluginDir, "dist/host.meta.json"), "utf8"),
);

const manifest = {
  bbCommit,
  bbDirty:
    run(
      "git",
      ["status", "--porcelain", "--", "packages", "apps", "scripts"],
      REPO_ROOT,
    ) !== "",
  skillsCommit,
  pluginTree,
  stockSdkPin,
  sdkTarball: tarball,
  sdkTarballSha256: sha256(join(vendorDir, tarball)),
  hostBundleSha256: sha256(hostBundle),
  artifactDigest: hostMeta.artifactDigest,
  builtWith: hostMeta.builtWith,
};
writeFileSync(
  join(out, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
console.log(JSON.stringify(manifest, null, 2));
