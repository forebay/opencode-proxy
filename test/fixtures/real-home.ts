import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, sep } from "node:path";

/** The folders OpenCode and its Bun keep in a home, wherever each system puts them. */
const OPENCODE_FOLDERS = [
  ".opencode",
  ".config/opencode",
  ".local/share/opencode",
  ".cache/opencode",
  ".local/state/opencode",
  "AppData/Roaming/opencode",
  "AppData/Local/opencode",
  ".bun",
  ".cache/bun",
  "Library/Caches/bun",
  "AppData/Local/bun",
];

/** What the user's own OpenCode server, which outlives its terminal, writes at any time. */
const SERVER_OWN = join(".local", "share", "opencode") + sep;

/**
 * Every file under each of `folders` with its size and modification time.
 * @implNote The walk is asynchronous: a real home's OpenCode folder holds tens of thousands of files, and a synchronous
 * walk blocks the test worker long enough for vitest's own calls to it to time out.
 */
export async function filesUnder(folders: readonly string[]): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walked = async (path: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return;
    }
    files.set(path, "folder");
    await Promise.all(
      entries.map(async (entry) => {
        const child = join(path, entry.name);
        if (entry.isDirectory()) return walked(child);
        const found = await stat(child).catch(() => undefined);
        if (found !== undefined) files.set(child, `${found.size}:${found.mtimeMs}`);
      }),
    );
  };
  await Promise.all(folders.map(walked));
  return files;
}

/** Every file under the OpenCode and Bun folders of `home` with its size and modification time. */
export function realOpencodeFiles(home: string): Promise<Map<string, string>> {
  return filesUnder(OPENCODE_FOLDERS.map((folder) => join(home, folder)));
}

export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name));
}

/**
 * The files changed since `before` under the OpenCode and Bun folders of `home`, of those a running OpenCode of the
 * user's writes only the ones naming `scratch`, the folder the test's own runs lived in.
 */
export async function leakedFiles(home: string, before: Map<string, string>, scratch: string): Promise<string[]> {
  const changed = changedFiles(before, await realOpencodeFiles(home));
  const leaked = await Promise.all(
    changed.map(async (file) => {
      if (!file.startsWith(join(home, SERVER_OWN))) return true;
      const bytes = await readFile(file).catch(() => Buffer.alloc(0));
      return bytes.includes(scratch);
    }),
  );
  return changed.filter((_file, index) => leaked[index]);
}
