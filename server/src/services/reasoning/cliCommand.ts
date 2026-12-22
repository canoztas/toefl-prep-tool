import fs from "node:fs";
import path from "node:path";

/** What to hand `spawn`: the executable, and any arguments that must come before the CLI's own. */
export interface ResolvedCliCommand {
  readonly bin: string;
  readonly prefixArgs: readonly string[];
}

const NODE_SCRIPT = /\.(?:c|m)?js$/i;
const BATCH_SHIM = /\.(?:cmd|bat)$/i;
/** The program an npm batch shim launches, written relative to the shim's own directory. */
const SHIM_TARGET = /"%(?:~dp0|dp0%)\\?([^"]+)"/gi;

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const exact = env[name];
  if (exact !== undefined) return exact;
  // A copied Windows environment keeps whatever casing the variable was set with (`Path`).
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function findOnWindowsPath(
  bin: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const extensions = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension.length > 0);
  const names = path.extname(bin).length > 0 ? [bin] : extensions.map((extension) => bin + extension);
  const hasDirectory = bin.includes("/") || bin.includes("\\");
  const dirs = hasDirectory
    ? [""]
    : (envValue(env, "PATH") ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir.length > 0 ? path.join(dir, name) : path.resolve(name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** The last program a batch shim names: the one it runs, after any `node.exe` it looks for first. */
function shimTarget(shimPath: string): string | undefined {
  let source: string;
  try {
    source = fs.readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const targets = [...source.matchAll(SHIM_TARGET)]
    .map((match) => match[1])
    .filter((target): target is string => target !== undefined && !/^node\.exe$/i.test(target));
  const target = targets.at(-1);
  if (target === undefined) return undefined;
  const resolved = path.resolve(path.dirname(shimPath), target.replaceAll("\\", path.sep));
  return isFile(resolved) ? resolved : undefined;
}

/**
 * Turns a CLI name into something `spawn` can start without a shell.
 *
 * Elsewhere the name is passed through: `spawn` resolves it on PATH. On Windows `spawn` finds only
 * `.exe` files, and the CLIs installed through npm (`claude`, `codex`) are `.cmd` shims, which Node
 * refuses to start without a shell. A shell would re-parse every argument, and these calls carry
 * JSON and prompt text. So the shim is read for the program it launches, and that program is
 * started directly: a `.js` entry through this Node, anything else as it is. A name that cannot be
 * resolved is returned unchanged, and the spawn then reports it missing.
 */
export function resolveCliCommand(
  bin: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedCliCommand {
  if (platform !== "win32") return { bin, prefixArgs: [] };
  const found = findOnWindowsPath(bin, env);
  if (found === undefined) return { bin, prefixArgs: [] };
  if (NODE_SCRIPT.test(found)) return { bin: process.execPath, prefixArgs: [found] };
  if (!BATCH_SHIM.test(found)) return { bin: found, prefixArgs: [] };
  const target = shimTarget(found);
  if (target === undefined) return { bin, prefixArgs: [] };
  return NODE_SCRIPT.test(target)
    ? { bin: process.execPath, prefixArgs: [target] }
    : { bin: target, prefixArgs: [] };
}
