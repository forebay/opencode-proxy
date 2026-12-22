import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { scratchHome, type ScratchHome } from "@weivel/typescript/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bundled, homeWith, HOST_ID, LANGUAGE, processRecords, REPOSITORY, type Home, type Install } from "./fixtures/home.js";
import { isolatedEnvironment, madeFolders, OPENCODE_VERSIONS, opencodeBinary, processesOf, ranOpencode, withoutCredentials, withVariables, type Ran } from "./fixtures/opencode-cli.js";
import { bundledHost, entrySource, pinnedKoffi } from "./fixtures/opencode.js";
import { leakedFiles, realOpencodeFiles } from "./fixtures/real-home.js";

const MODEL = "claude-sonnet-4-5";
const MODEL_REFERENCE = `forebay/${MODEL}`;
const SERVICE = "opencode-proxy:opencode-plugin";
const SETUP_BOUND = 600_000;
const RUN_BOUND = 300_000;
const OPENCODE_BOUND = 180_000;
const LISTED_BOUND = 60_000;
const TEARDOWN_BOUND = 120_000;

/** One OpenCode home: the runtime home the host runs over, and OpenCode's own folders under it. */
interface Scratch {
  readonly home: Home;
  readonly opencode: string;
  readonly project: string;
  readonly listens: string;
  readonly koffi: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The real home by its real path, read before any home of the test moves `HOME` and `USERPROFILE`. */
const REAL_HOME = realpathSync(homedir());
let realBefore: Map<string, string>;
let root: ScratchHome | undefined;
let hostBundle: string;
let proxyBundle: string;
let providerBundle: string;
const scratches: Scratch[] = [];

function proxyInstall(): Install {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8"));
  return { manifest, bundle: proxyBundle, settings: {} };
}

function providerInstall(id: string, settings: Record<string, unknown>): Install {
  const manifest = {
    api: 1,
    importName: id,
    id,
    version: "1.0.0",
    language: LANGUAGE,
    entry: "index.js",
    capabilities: { provides: ["forebay.provider"] },
    services: { consumes: ["weivel.config"], provides: [`${id}:probe`] },
    config: { defaults: {} },
  };
  return { manifest, bundle: providerBundle, settings: { mode: "as-asked", name: id, model: MODEL, ...settings } };
}

function opencodeFolder(base: string): string {
  return join(base, "opencode");
}

function configDirectoryOf(base: string): string {
  return join(opencodeFolder(base), "config-dir");
}

/** A runtime home with the proxy and one test provider installed, and OpenCode's folders isolated under it. */
async function scratch(provider: Record<string, unknown> = {}): Promise<Scratch> {
  const home = await homeWith([proxyInstall(), providerInstall("alpha", provider)], (base) => isolatedEnvironment(opencodeFolder(base), configDirectoryOf(base)));
  const opencode = opencodeFolder(home.base);
  const configDirectory = configDirectoryOf(home.base);
  const project = join(opencode, "project");
  madeFolders(home.environment, [project, join(configDirectory, "plugins")]);
  const listens = join(opencode, "listens.log");
  const koffi = join(opencode, "koffi.json");
  writeFileSync(join(configDirectory, "plugins", "weivel-host.ts"), entrySource({ bundle: hostBundle, runtime: home.runtime, language: LANGUAGE, hostId: HOST_ID, plugin: "opencode-proxy", service: SERVICE, listens, koffi }));
  const env = withVariables(withoutCredentials(process.env), home.environment);
  const created = { home, opencode, project, listens, koffi, env };
  scratches.push(created);
  return created;
}

function opencode(version: string, within: Scratch, parameters: readonly string[]): Promise<Ran> {
  return ranOpencode(opencodeBinary(version), parameters, within.project, within.env, OPENCODE_BOUND);
}

/**
 * OpenCode run in `within` with its own session store, every other variable and the runtime home shared.
 * @implNote OpenCode keeps its sessions in one sqlite database under `XDG_DATA_HOME`, which two runs writing at once
 * can find locked; that store is OpenCode's own and not under test.
 */
function opencodeWithSessionStore(version: string, within: Scratch, store: string, parameters: readonly string[]): Promise<Ran> {
  const env = withVariables(within.env, { XDG_DATA_HOME: join(within.opencode, "xdg", store) });
  return ranOpencode(opencodeBinary(version), parameters, within.project, env, OPENCODE_BOUND);
}

/**
 * The models OpenCode lists, asked for until the proxy's is among them.
 * @implNote A private server answers its first list before a plugin's setup finished, so the first may lack it.
 */
async function listedModels(version: string, within: Scratch): Promise<Ran> {
  const until = Date.now() + LISTED_BOUND;
  for (;;) {
    const listed = await opencode(version, within, ["models"]);
    if (listed.stdout.includes(MODEL_REFERENCE) || Date.now() > until) return listed;
  }
}

/**
 * An OpenCode plugin that interrupts the session it sees running once `record` holds a call to the provider and, when
 * `head` is set, the reply's first text reached OpenCode.
 */
function interrupterSource(record: string, head: boolean): string {
  return `import { existsSync, readFileSync } from "node:fs";
const called = () => existsSync(${JSON.stringify(record)}) && readFileSync(${JSON.stringify(record)}, "utf8").includes("handled");
export default {
  id: "interrupter",
  setup(ctx) {
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [${head ? '"session.text.delta"' : '"session.execution.started"'}] })) {
        while (!called()) await new Promise((resolve) => setTimeout(resolve, 50));
        await ctx.session.interrupt({ sessionID: event.data.sessionID });
        return;
      }
    })();
  },
};
`;
}

/** What the provider recorded of a run whose session was interrupted, before the reply's head or after it. */
async function interruptedRun(version: string, mode: string, head: boolean): Promise<string[]> {
  const folder = join(root!.base, `record-${version}-${mode}`);
  mkdirSync(folder);
  const record = join(folder, "calls.log");
  const within = await scratch({ mode, record });
  writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "interrupter.js"), interrupterSource(record, head));
  await opencode(version, within, ["run", "--title", "interrupted", "-m", MODEL_REFERENCE, "say hi"]);
  return linesOf(record);
}

/** An OpenCode plugin that records the kind of every model request and compacts the session once its first step began. */
function compacterSource(kinds: string): string {
  return `import { appendFileSync } from "node:fs";
export default {
  id: "compacter",
  async setup(ctx) {
    await ctx.session.hook("http.request", (event) => appendFileSync(${JSON.stringify(kinds)}, event.kind + "\\n"));
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.step.started"] })) {
        await ctx.session.compact({ sessionID: event.data.sessionID });
        return;
      }
    })();
  },
};
`;
}

function linesOf(file: string): string[] {
  return readFileSync(file, "utf8").trim().split("\n");
}

/** Every file under `directory` whose name is `name`. */
function filesNamed(directory: string, name: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((file) => file.split(/[\\/]/).at(-1) === name);
}

/**
 * No OpenCode is left running, the scratch holds no credential, no OpenCode config file and no processes record,
 * nothing of the run under the real home's OpenCode and Bun folders, no JavaScript listen was made after the entry
 * loaded, and the bundle loaded the pinned koffi.
 */
async function expectIsolated(version: string, within: Scratch): Promise<void> {
  expect(processesOf(opencodeBinary(version))).toEqual([]);
  expect(processRecords(within.home)).toEqual([]);
  expect(filesNamed(within.opencode, "auth.json")).toEqual([]);
  for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) expect(filesNamed(within.opencode, name)).toEqual([]);
  expect(await leakedFiles(REAL_HOME, realBefore, basename(dirname(within.home.base)))).toEqual([]);
  expect(existsSync(within.listens) ? readFileSync(within.listens, "utf8") : "").toBe("");
  expect(JSON.parse(readFileSync(within.koffi, "utf8"))).toEqual({ path: join(root!.base, "weivel", "node_modules", "koffi"), version: pinnedKoffi() });
}

function expectServed(run: Ran): void {
  expect(run.code, run.stderr).toBe(0);
  expect(run.stdout).toContain("served by alpha");
}

function expectListed(listed: Ran): void {
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout.split(/\r?\n/)).toContain(MODEL_REFERENCE);
}

beforeAll(async () => {
  realBefore = await realOpencodeFiles(REAL_HOME);
  root = scratchHome({ prefix: "ocp-opencode-", libraries: {}, environment: () => ({}), files: () => [] });
  hostBundle = await bundledHost(join(root.base, "weivel"));
  proxyBundle = await bundled(join(REPOSITORY, "src", "plugin.ts"), join(root.base, "bundles", "proxy"));
  providerBundle = await bundled(join(REPOSITORY, "test", "fixtures", "provider", "index.ts"), join(root.base, "bundles", "provider"));
}, SETUP_BOUND);

afterEach(() => {
  for (const finished of scratches.splice(0).reverse()) finished.home.remove();
}, TEARDOWN_BOUND);

afterAll(() => root?.remove());

describe.each(OPENCODE_VERSIONS)("opencode-proxy inside OpenCode %s, whose own server hosts it", (version) => {
  it("lists the provider's models, answers two runs in one home through it, and leaves no socket, credential or real-home file behind", async () => {
    const within = await scratch();

    const listed = await listedModels(version, within);
    const first = await opencode(version, within, ["run", "-m", MODEL_REFERENCE, "say hi"]);
    const second = await opencode(version, within, ["run", "-m", MODEL_REFERENCE, "say hi"]);

    await expectIsolated(version, within);
    expectListed(listed);
    expectServed(first);
    expectServed(second);
  }, RUN_BOUND);

  it("serves two OpenCode processes started together in one home OpenCode already set up", async () => {
    const within = await scratch();

    const warmed = await listedModels(version, within);
    const asked = ["run", "-m", MODEL_REFERENCE, "say hi"];
    const both = await Promise.all([opencodeWithSessionStore(version, within, "data-first", asked), opencodeWithSessionStore(version, within, "data-second", asked)]);

    await expectIsolated(version, within);
    expectListed(warmed);
    both.forEach(expectServed);
  }, RUN_BOUND);

  it("reads every kind of request OpenCode sends: a title, a turn with tools, its result beside the thinking, and a compaction", async () => {
    const folder = join(root!.base, `requests-${version}`);
    mkdirSync(folder);
    const requests = join(folder, "requests.jsonl");
    const kinds = join(folder, "kinds.log");
    const model = "claude-opus-5";
    const within = await scratch({ model, requests, reads: "note.txt" });
    writeFileSync(join(within.project, "note.txt"), "the note");
    writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "compacter.js"), compacterSource(kinds));

    expectServed(await opencode(version, within, ["run", "--auto", "-m", `forebay/${model}`, "read the note"]));

    const decoded = linesOf(requests).map((line) => JSON.parse(line) as { model: string; messages: { role: string; content: object[] }[] });
    expect(new Set(linesOf(kinds))).toEqual(new Set(["title", "primary", "compaction"]));
    expect(decoded).toHaveLength(linesOf(kinds).length);
    const turns = decoded.flatMap(({ messages }) => messages);
    expect(turns).toContainEqual(expect.objectContaining({ role: "assistant", content: [
      expect.objectContaining({ kind: 5, text: "I have to read it", signature: "c2lnbmVk" }),
      expect.objectContaining({ kind: 3, id: "toolu_test", name: "read", input: { path: "note.txt" } }),
    ] }));
    expect(turns).toContainEqual(expect.objectContaining({ role: "user", content: [expect.objectContaining({ kind: 4, tool_use_id: "toolu_test" })] }));
  }, RUN_BOUND);

  it("ends at once with the reset time when every account is limited, never asking again", async () => {
    const record = join(root!.base, `limited-${version}.log`);
    const within = await scratch({ mode: "rate-limited", record });

    const run = await opencode(version, within, ["run", "--title", "limited", "-m", MODEL_REFERENCE, "say hi"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/usage limit · resets/);
    expect(linesOf(record)).toHaveLength(1);
  }, RUN_BOUND);

  it("tells the provider that a request was interrupted before its reply began", async () => {
    const calls = await interruptedRun(version, "hang-handle", false);

    const token = calls[0]!.replace("handled ", "");
    expect(calls).toEqual([`handled ${token}`, `cancelled ${token}`]);
  }, RUN_BOUND);

  it("releases the provider's stream of a request interrupted while its reply ran", async () => {
    const calls = await interruptedRun(version, "endless", true);

    expect(calls).toEqual([expect.stringMatching(/^handled /), "released"]);
  }, RUN_BOUND);
});
