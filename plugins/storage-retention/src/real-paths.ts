import fs from "node:fs/promises";
import path from "node:path";
import { isFsErrorWithCode } from "./fs-errors.js";

const MAX_LINK_HOPS = 40;
const separators = path.sep === "\\" ? /[\\/]+/ : /\/+/;
const isMissing = (error: unknown) =>
  isFsErrorWithCode(error, "ENOENT") || isFsErrorWithCode(error, "ENOTDIR");
const components = (value: string) =>
  value.split(separators).filter((part) => part !== "" && part !== ".");

export type RealPath = { real: string; via: string[] };

export async function resolveRealPath(
  target: string,
): Promise<RealPath | null> {
  if (!path.isAbsolute(target)) return null;
  const via: string[] = [];
  const root = path.parse(target).root;
  const queue = components(target.slice(root.length));
  let resolved: string;
  try {
    resolved = await fs.realpath(root);
  } catch {
    return null;
  }
  for (let hops = 0; hops <= MAX_LINK_HOPS;) {
    const name = queue.shift();
    if (name === undefined) return { real: resolved, via };
    if (name === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, name);
    let link: string;
    try {
      link = await fs.readlink(candidate);
    } catch (error) {
      if (isMissing(error))
        return { real: path.resolve(candidate, ...queue), via };
      if (!isFsErrorWithCode(error, "EINVAL")) return null;
      try {
        resolved = await fs.realpath(candidate);
      } catch (inner) {
        if (!isMissing(inner)) return null;
        return { real: path.resolve(candidate, ...queue), via };
      }
      continue;
    }
    hops++;
    via.push(candidate);
    const linkRoot = path.parse(link).root;
    if (linkRoot !== "") {
      try {
        resolved = await fs.realpath(linkRoot);
      } catch {
        return null;
      }
    }
    queue.unshift(...components(link.slice(linkRoot.length)));
  }
  return null;
}
