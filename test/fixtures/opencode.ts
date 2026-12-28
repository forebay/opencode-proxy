import { copyFileSync, cpSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { bundleProgram } from "@weivel/typescript/bundle";
import { REPOSITORY } from "./home.js";

const TYPESCRIPT = join(REPOSITORY, "siblings", "typescript");

/** The koffi weivel/typescript pins, which the in-process bundle must load. */
export function pinnedKoffi(): string {
  return JSON.parse(readFileSync(join(TYPESCRIPT, "package.json"), "utf8")).dependencies.koffi;
}

/**
 * Bundles weivel/typescript's program into `directory` with what it loads beside it: the core's and the standard's
 * shared libraries, and the pinned koffi under `node_modules`, so nothing is fetched when OpenCode's Bun imports it.
 */
export async function bundledHost(directory: string): Promise<string> {
  const { inProcess } = await bundleProgram(directory);
  const native = join(TYPESCRIPT, "native");
  for (const file of readdirSync(native)) {
    if (statSync(join(native, file)).isFile()) copyFileSync(join(native, file), join(directory, file));
  }
  cpSync(join(TYPESCRIPT, "node_modules", "koffi"), join(directory, "node_modules", "koffi"), { recursive: true });
  return inProcess;
}

/** What the entry the test writes for OpenCode reads: the bundle, the host to start and the files it reports to. */
export interface Entry {
  readonly bundle: string;
  readonly runtime: string;
  readonly language: string;
  readonly hostId: string;
  readonly plugin: string;
  readonly service: string;
  /**
   * Where each listen through Node's or Bun's JavaScript API after the entry loaded is recorded, with its stack; a
   * socket opened from C is not seen.
   */
  readonly listens: string;
  /** Where the koffi the bundle resolves is recorded: its folder and the loaded module's own version. */
  readonly koffi: string;
  /** Whether the front door is set up once OpenCode loaded its other plugins, as beside a loader that does not have it wait. */
  readonly isBeside: boolean;
}

/**
 * The in-process entry an OpenCode loader writes, as the test writes it: it records each JavaScript listen after it
 * loads and the koffi the bundle resolves, starts the loader's in-process run once per process and sets up the plugin
 * of the service it names. It names a service id, never proxy code.
 */
export function entrySource(entry: Entry): string {
  const text = (value: string): string => JSON.stringify(value);
  return `import { appendFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import http from "node:http";
import net from "node:net";
import { startHost } from ${text(pathToFileURL(entry.bundle).href)};

const recordListen = (what) => appendFileSync(${text(entry.listens)}, what + "\\n" + new Error().stack + "\\n\\n");
for (const prototype of [net.Server.prototype, http.Server.prototype]) {
  const listen = prototype.listen;
  prototype.listen = function (...parameters) {
    recordListen("listen");
    return listen.apply(this, parameters);
  };
}
if (globalThis.Bun !== undefined) {
  for (const name of ["serve", "listen"]) {
    const original = Bun[name];
    Bun[name] = (...parameters) => {
      recordListen("Bun." + name);
      return original(...parameters);
    };
  }
}

const requireBesideTheBundle = createRequire(${text(entry.bundle)});
writeFileSync(${text(entry.koffi)}, JSON.stringify({ path: dirname(requireBesideTheBundle.resolve("koffi/package.json")), version: requireBesideTheBundle("koffi").version }));

let started;
async function served(context) {
  started ??= startHost({ hostLibraryPath: ${text(entry.runtime)}, arguments: [${text(entry.language)}, ${text(entry.hostId)}, "in-process"] });
  const host = await started;
  const setup = host.service(${text(entry.plugin)}, ${text(entry.service)});
  if (setup === undefined) throw new Error(${text(`${entry.plugin} registered no ${entry.service}`)});
  return setup(context);
}
async function othersLoaded(context) {
  while ((await context.plugin.list()).data.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
}
export default {
  id: ${text(entry.hostId)},
  async setup(context) {
    const serving = ${entry.isBeside ? "othersLoaded(context).then(() => served(context))" : "served(context)"};
    return ${entry.isBeside ? "() => serving.then((unload) => unload())" : "serving"};
  },
};
`;
}
