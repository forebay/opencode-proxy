import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

function providerInstall(id: string): Install {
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
  return { manifest, bundle: providerBundle, settings: { mode: "as-asked", name: id, model: MODEL } };
}

function opencodeFolder(base: string): string {
  return join(base, "opencode");
}

function configDirectoryOf(base: string): string {
  return join(opencodeFolder(base), "config-dir");
}

/** A runtime home with the proxy and one test provider installed, and OpenCode's folders isolated under it. */
async function scratch(): Promise<Scratch> {
  const home = await homeWith([proxyInstall(), providerInstall("alpha")], (base) => isolatedEnvironment(opencodeFolder(base), configDirectoryOf(base)));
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
});
