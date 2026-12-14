import fs from "node:fs/promises";
import path from "node:path";
import { isFsErrorWithCode } from "./fs-errors.js";

const MAX_LINK_HOPS = 40;
const isMissing = (error: unknown) =>
  isFsErrorWithCode(error, "ENOENT") || isFsErrorWithCode(error, "ENOTDIR");
const components = (value: string) =>
  value.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");

async function realPrefix(base: string, queue: string[]) {
  for (let keep = queue.length; keep >= 0; keep--) {
    try {
      const resolved = await fs.realpath(
        keep === 0
          ? base
          : path.join(base, path.sep) + queue.slice(0, keep).join(path.sep),
      );
      queue.splice(0, keep);
      return resolved;
    } catch (error) {
      if (!isMissing(error)) return null;
    }
  }
  return null;
}

export async function resolveRealPath(target: string): Promise<string | null> {
  if (!path.isAbsolute(target)) return null;
  let base = path.parse(target).root;
  const queue = components(target.slice(base.length));
  for (let hops = 0; hops <= MAX_LINK_HOPS; hops++) {
    const resolved = await realPrefix(base, queue);
    if (resolved === null) return null;
    const name = queue.shift();
    if (name === undefined) return resolved;
    const candidate = path.join(resolved, name);
    let link: string;
    try {
      link = await fs.readlink(candidate);
    } catch (error) {
      if (!isMissing(error) && !isFsErrorWithCode(error, "EINVAL")) return null;
      return path.resolve(candidate, ...queue);
    }
    const linkRoot = path.parse(link).root;
    base = linkRoot === "" ? resolved : linkRoot;
    queue.unshift(...components(link.slice(linkRoot.length)));
  }
  return null;
}
