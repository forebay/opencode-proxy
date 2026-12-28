import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { scratchHome, type ScratchHome } from "@weivel/typescript/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bundled, homeWith, HOST_ID, LANGUAGE, processRecords, REPOSITORY, type Home, type Install } from "./fixtures/home.js";
import { installedOpencode, isolatedEnvironment, madeFolders, OPENCODE_VERSIONS, opencodeBinary, processesOf, ranOpencode, startedServer, withoutCredentials, withVariables, type Ran } from "./fixtures/opencode-cli.js";
import { interrupterSource } from "./fixtures/interrupter.js";
import { bundledHost, entrySource, pinnedKoffi } from "./fixtures/opencode.js";
import { OWN_ANSWER, ownProvider } from "./fixtures/own-provider.js";
import { leakedFiles, realOpencodeFiles } from "./fixtures/real-home.js";
import { openedTerminal, type Terminal } from "./fixtures/terminal.js";

const MODEL = "claude-sonnet-4-5";
const MODEL_REFERENCE = `forebay/${MODEL}`;
const SERVICE = "opencode-proxy:opencode-plugin";
/** An upstream nobody listens at, so a request that wrongly went there would fail. */
const NOWHERE = "http://127.0.0.1:9";
const SETUP_BOUND = 600_000;
const RUN_BOUND = 300_000;
const OPENCODE_BOUND = 180_000;
const LISTED_BOUND = 60_000;
/** Longer than the opencode-loader's entry waits for providers before it lists only what they offer, and than one is looked for. */
const CHANGE_SHOWN_MILLISECONDS = 15_000;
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

function proxyInstall(settings: Record<string, unknown>): Install {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8"));
  return { manifest, bundle: proxyBundle, settings };
}

function providerInstall(id: string, settings: Record<string, unknown>): Install {
  const manifest = {
    contracts: { [`weivel.${LANGUAGE}`]: 1, "forebay.connector": 1, "weivel.config": 1, [`${id}:probe`]: 1 },
    importName: id,
    id,
    version: "1.0.0",
    language: LANGUAGE,
    entry: "index.js",
    capabilities: { provides: ["forebay.connector"] },
    services: { consumes: ["weivel.config"], provides: [`${id}:probe`] },
    config: { defaults: {} },
  };
  return { manifest, bundle: providerBundle, settings: { mode: "as-asked", name: id, model: MODEL, ...settings } };
}

/** Has the installed provider offer `model` from the next start on. */
function offering(home: Home, id: string, model: string): void {
  const file = home.installs.find((install) => install.id === id)!.settings_file;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), model }));
}

/** A plugin of OpenCode's that writes the kind of every request to the proxy's provider into `file`, each on a line. */
function requestCounterSource(file: string): string {
  return `import { appendFileSync } from "node:fs";
export default {
  id: "request-counter",
  setup: (context) => context.session.hook("http.request", ({ kind }) => appendFileSync(${JSON.stringify(file)}, kind + "\\n"), { providerID: "forebay" }).then(() => undefined),
};
`;
}

/** A plugin of OpenCode's that writes whose model each prompt is about to be sent to into `file`, each on a line. */
function askedSource(file: string): string {
  return `import { appendFileSync } from "node:fs";
export default {
  id: "asked",
  setup: (context) => context.session.hook("http.request", ({ kind, model }) => void (kind === "primary" && appendFileSync(${JSON.stringify(file)}, model.providerID + "/" + model.id + "\\n"))).then(() => undefined),
};
`;
}

function opencodeFolder(base: string): string {
  return join(base, "opencode");
}

function configDirectoryOf(base: string): string {
  return join(opencodeFolder(base), "config-dir");
}

/** A runtime home with the proxy under `settings` and one test provider installed, and OpenCode's folders isolated under it. */
async function scratch(provider: Record<string, unknown> = {}, settings: Record<string, unknown> = {}, others: readonly Install[] = [], isBeside = false): Promise<Scratch> {
  const home = await homeWith([proxyInstall(settings), providerInstall("alpha", provider), ...others], (base) => isolatedEnvironment(opencodeFolder(base), configDirectoryOf(base)));
  const opencode = opencodeFolder(home.base);
  const configDirectory = configDirectoryOf(home.base);
  const project = join(opencode, "project");
  madeFolders(home.environment, [project, join(configDirectory, "plugins")]);
  const listens = join(opencode, "listens.log");
  const koffi = join(opencode, "koffi.json");
  writeFileSync(join(configDirectory, "plugins", "weivel-host.ts"), entrySource({ bundle: hostBundle, runtime: home.runtime, language: LANGUAGE, hostId: HOST_ID, plugin: "opencode-proxy", service: SERVICE, listens, koffi, isBeside }));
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
 * The models OpenCode lists, asked for until the wanted one is among them.
 * @implNote A private server answers its first list before a plugin's setup finished, so the first may lack it.
 */
async function listedModels(version: string, within: Scratch, wanted = MODEL_REFERENCE): Promise<Ran> {
  const until = Date.now() + LISTED_BOUND;
  for (;;) {
    const listed = await opencode(version, within, ["models"]);
    if (listed.stdout.includes(wanted) || Date.now() > until) return listed;
  }
}

/** A home whose model is mapped to `alpha`, under the settings given, while `beta` lists it, as OpenCode asks for no model nobody lists. */
function mappedToAlpha(alpha: Record<string, unknown>): Promise<Scratch> {
  return scratch(alpha, { upstream: NOWHERE, routing: { modelMap: { sonnet: [{ provider: "alpha", model: MODEL }] } } }, [providerInstall("beta", {})]);
}

/** A home whose provider answers in `mode` and records its calls, with `plugins` beside the proxy's entry. */
async function recorded(version: string, mode: string, plugins: (record: string) => Record<string, string> = () => ({})): Promise<{ within: Scratch; record: string }> {
  const folder = join(root!.base, `record-${version}-${mode}`);
  mkdirSync(folder);
  const record = join(folder, "calls.log");
  const within = await scratch({ mode, record });
  for (const [name, source] of Object.entries(plugins(record))) writeFileSync(join(configDirectoryOf(within.home.base), "plugins", name), source);
  return { within, record };
}

/**
 * Asks a question in `within` and, once the provider was called, adds a plugin OpenCode loads before every other, which
 * makes it unload and load the proxy's entry again. Answers the run, and whether that plugin was loaded while it ran.
 */
async function reloadedWhileAsked(version: string, within: Scratch, record: string): Promise<{ run: Ran; reloaded: boolean }> {
  const loaded = `${record}.reloaded`;
  const asked = opencode(version, within, ["run", "--title", "reloaded", "-m", MODEL_REFERENCE, "say hi"]);
  await expect.poll(() => existsSync(record), { timeout: LISTED_BOUND }).toBe(true);
  const source = `import { writeFileSync } from "node:fs";\nexport default { id: "added", setup() { writeFileSync(${JSON.stringify(loaded)}, ""); } };\n`;
  writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "a-first.js"), source);
  const run = await asked;
  return { run, reloaded: existsSync(loaded) };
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

/** Has the user switch the plugin off or on, as the interface stores it. */
function switchedTo(home: Home, id: string, enabled: boolean): void {
  const file = join(home.base, "portable", "settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  settings.plugins[id].enabled = enabled;
  writeFileSync(file, JSON.stringify(settings));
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
  await installedOpencode();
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

    const decoded = linesOf(requests).map((line) => JSON.parse(line) as { model: string; messages: { role: string; content: object[] }[]; header_names: string[] });
    for (const { header_names } of decoded) expect(header_names, "only what the connector asked for").toEqual(["x-opencode-session"]);
    expect(new Set(linesOf(kinds))).toEqual(new Set(["title", "primary", "compaction"]));
    expect(decoded).toHaveLength(linesOf(kinds).length);
    const turns = decoded.flatMap(({ messages }) => messages);
    expect(turns).toContainEqual(expect.objectContaining({ role: "assistant", content: [
      expect.objectContaining({ kind: 5, text: "I have to read it", signature: "c2lnbmVk" }),
      expect.objectContaining({ kind: 3, id: "toolu_test", name: "read", input: { path: "note.txt" } }),
    ] }));
    expect(turns).toContainEqual(expect.objectContaining({ role: "user", content: [expect.objectContaining({ kind: 4, tool_use_id: "toolu_test" })] }));
  }, RUN_BOUND);

  /** On a server that lives on, as a private one would read the changed map as it starts. */
  it.skipIf(process.platform === "win32")("follows a changed map without a restart, shortening the conversation by itself before a smaller target gets it", async () => {
    const small = { provider: "beta", model: "beta-small" };
    const within = await scratch({ context: "1000000", tokensUsed: "100000" }, { upstream: NOWHERE, routing: { modelMap: { [MODEL]: [{ provider: "alpha", model: MODEL }] } } }, [providerInstall("beta", { model: small.model, context: "32000", output: "4000", tokensUsed: "2000" })]);
    const asked = join(within.opencode, "asked.log");
    writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "a-counter.js"), requestCounterSource(asked));
    const server = await startedServer(opencodeBinary(version), within.project, within.env);
    try {
      const run = (...more: string[]): Promise<Ran> => server.run(["run", ...more], within.project, OPENCODE_BOUND);
      expectServed(await run("--title", "followed", "-m", MODEL_REFERENCE, "say hi"));
      const { settings_file } = within.home.installs.find(({ id }) => id === "opencode-proxy")!;
      const stored = JSON.parse(readFileSync(settings_file, "utf8"));
      writeFileSync(settings_file, JSON.stringify({ ...stored, routing: { modelMap: { [MODEL]: [small] } } }));
      await new Promise((resolve) => setTimeout(resolve, 5_000));

      const second = await run("--continue", "-m", MODEL_REFERENCE, "say more");

      expect(second.stdout, second.stderr).toContain("served by beta");
      expect(linesOf(asked)).toEqual(["primary", "compaction", "primary"]);
    } finally {
      await server.stop();
    }
  }, RUN_BOUND);

  it("ends at once with the reset time when every account is limited, never asking again", async () => {
    const record = join(root!.base, `limited-${version}.log`);
    const within = await scratch({ mode: "rate-limited", record });

    const run = await opencode(version, within, ["run", "--title", "limited", "-m", MODEL_REFERENCE, "say hi"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/usage limit · resets/);
    expect(linesOf(record)).toHaveLength(1);
  }, RUN_BOUND);

  it("ends at once with the reason when only the user can end what is wrong, never asking again", async () => {
    const within = await scratch({}, { routing: { modelMap: { [MODEL]: [{ provider: "gone", model: "m" }] } } });
    const asked = join(within.opencode, "asked.log");
    writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "a-counter.js"), requestCounterSource(asked));

    const run = await opencode(version, within, ["run", "--title", "refused", "-m", MODEL_REFERENCE, "say hi"]);

    expect(run.stderr).toContain("the provider gone is not running");
    expect(readFileSync(asked, "utf8").trim().split("\n")).toEqual(["primary"]);
  }, RUN_BOUND);

  it("ends at once with why a provider of its session could not start, never asking again", async () => {
    const within = await mappedToAlpha({ mode: "fails-to-start" });
    const asked = join(within.opencode, "asked.log");
    writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "a-counter.js"), requestCounterSource(asked));

    const run = await opencode(version, within, ["run", "--title", "unstarted", "-m", MODEL_REFERENCE, "say hi"]);

    expect(run.stderr).toMatch(/the provider alpha is not running, as .*alpha has no key/);
    expect(linesOf(asked)).toEqual(["primary"]);
  }, RUN_BOUND);

  it("goes on after a restart with a session whose model's own id begins with the name of a provider that is there by then", async () => {
    const within = await scratch({ model: "beta:large" }, { upstream: NOWHERE }, [providerInstall("beta", { model: "large" })]);
    switchedTo(within.home, "beta", false);
    const picked = (await listedModels(version, within, "beta:large")).stdout.split(/\r?\n/).find((line) => line.endsWith("beta:large"))!;
    expectServed(await opencode(version, within, ["run", "--title", "resumed", "-m", picked, "say hi"]));

    switchedTo(within.home, "beta", true);

    expectServed(await opencode(version, within, ["run", "--continue", "say more"]));
  }, RUN_BOUND);

  it("goes on after a restart with a session whose model another provider offers by then too, and asks the one that served it", async () => {
    const within = await scratch({}, { upstream: NOWHERE }, [providerInstall("beta", { model: "other-model" })]);
    expectServed(await opencode(version, within, ["run", "--title", "resumed", "-m", MODEL_REFERENCE, "say hi"]));

    offering(within.home, "beta", MODEL);
    const resumed = await opencode(version, within, ["run", "--continue", "say more"]);

    expectServed(resumed);
    expect((await opencode(version, within, ["models"])).stdout).toContain(`forebay/beta:${MODEL}`);
  }, RUN_BOUND);

  describe.runIf(process.platform === "linux")("in its terminal", () => {
    /** Sends the first prompt after `changed`, once what OpenCode lists had the time to follow it, and answers what came of it. */
    async function promptedAfter(within: Scratch, changed: () => void, shown = MODEL): Promise<{ asked: string[]; written: string }> {
      const own = await ownProvider();
      const configDirectory = configDirectoryOf(within.home.base);
      const asked = join(within.opencode, "asked.log");
      writeFileSync(join(configDirectory, "opencode.json"), JSON.stringify(own.config));
      writeFileSync(join(configDirectory, "plugins", "a-asked.js"), askedSource(asked));
      let terminal: Terminal | undefined;
      try {
        expect((await opencode(version, within, ["run", "--title", "before", "-m", "own/m", "say hi"])).stdout).toContain(OWN_ANSWER);
        terminal = await openedTerminal(opencodeBinary(version), within.project, within.env);
        await terminal.picked("own");
        await terminal.picked(shown);
        expect(terminal.written()).toMatch(new RegExp(`Build ${shown.replace(/[()]/g, "\\$&")} forebay(?!.*Build m own)`));
        changed();
        await new Promise((resolve) => setTimeout(resolve, CHANGE_SHOWN_MILLISECONDS));
        await terminal.prompted("say hi", () => linesOf(asked).length > 1);
        await expect.poll(terminal.written, { timeout: LISTED_BOUND }).toMatch(/served by|fix|pick /);
        return { asked: linesOf(asked).slice(1), written: terminal.written() };
      } finally {
        await terminal?.closed();
        await own.close();
      }
    }

    it("lists the model it is configured for by its full id while one provider alone offers it, and asks that one", async () => {
      const within = await scratch({}, {}, [], true);
      writeFileSync(join(configDirectoryOf(within.home.base), "opencode.json"), JSON.stringify({ model: `forebay/alpha:${MODEL}` }));
      const terminal = await openedTerminal(opencodeBinary(version), within.project, within.env);
      try {
        await new Promise((resolve) => setTimeout(resolve, CHANGE_SHOWN_MILLISECONDS));
        await terminal.picked("(alpha)");
        expect(terminal.written()).toContain(`Build ${MODEL} (alpha) forebay`);
        await terminal.prompted("say hi", () => /served by|fix|pick /.test(terminal.written()));

        expect(terminal.written()).toContain("served by alpha");
      } finally {
        await terminal.closed();
      }
    }, RUN_BOUND);

    it("asks no other than the picked model once a second provider offers that too, but says which to pick, also after another vendor's was used", async () => {
      const within = await scratch({}, {}, [providerInstall("beta", { answersOnce: join(root!.base, `beta-${version}`) })]);

      const { asked, written } = await promptedAfter(within, () => writeFileSync(join(root!.base, `beta-${version}`), ""));

      expect(new Set(asked)).toEqual(new Set([MODEL_REFERENCE]));
      expect(written).not.toContain("served by");
      expect(written).toContain(`${MODEL} (choose a provider) forebay`);
      expect(written).toContain(`pick alpha:${MODEL} or beta:`);
    }, RUN_BOUND);

    it("goes on with a picked model whose own id has a colon once the provider that begins with comes, also after another vendor's was used", async () => {
      const answers = join(root!.base, `named-${version}`);
      const within = await scratch({ model: "beta:large" }, {}, [providerInstall("beta", { model: "large", answersOnce: answers })]);

      const { asked, written } = await promptedAfter(within, () => writeFileSync(answers, ""), "beta:large (alpha)");

      expect(new Set(asked)).toEqual(new Set(["forebay/alpha:beta:large"]));
      expect(written).toContain("served by alpha");
    }, RUN_BOUND);

    it("asks no other than the picked model once its only provider is gone, but says who is missing, also after another vendor's was used", async () => {
      const within = await scratch();

      const { asked, written } = await promptedAfter(within, () => switchedTo(within.home, "alpha", false));

      expect(new Set(asked)).toEqual(new Set([MODEL_REFERENCE]));
      expect(written).not.toContain("served by");
      expect(written).toContain("the provider alpha is switched off");
    }, RUN_BOUND);
  });

  it("asks again by itself until a provider that has not answered yet did", async () => {
    const within = await mappedToAlpha({ firstAskDelay: "8000" });
    const asked = join(within.opencode, "asked.log");
    writeFileSync(join(configDirectoryOf(within.home.base), "plugins", "a-counter.js"), requestCounterSource(asked));

    const run = await opencode(version, within, ["run", "--title", "awaited", "-m", MODEL_REFERENCE, "say hi"]);

    expectServed(run);
    expect(linesOf(asked).length).toBeGreaterThan(1);
  }, RUN_BOUND);

  it("tells the provider that a request was interrupted before its reply began", async () => {
    const { within, record } = await recorded(version, "hang-handle", (calls) => ({ "interrupter.js": interrupterSource(calls, false) }));

    await opencode(version, within, ["run", "--title", "interrupted", "-m", MODEL_REFERENCE, "say hi"]);

    const [handled, ...rest] = linesOf(record);
    expect(rest).toEqual([handled!.replace("handled", "cancelled")]);
  }, RUN_BOUND);

  /**
   * On a server that lives on, since a private one is killed as soon as the run is over, and not on Windows, where a
   * developer's machine may run a server of its own.
   */
  it.skipIf(process.platform === "win32")("cancels and releases at once the provider's stream of a request interrupted while its reply ran", async () => {
    const { within, record } = await recorded(version, "silent", (calls) => ({ "interrupter.js": interrupterSource(calls, true) }));
    const server = await startedServer(opencodeBinary(version), within.project, within.env);
    try {
      await server.run(["run", "--title", "interrupted", "-m", MODEL_REFERENCE, "say hi"], within.project, OPENCODE_BOUND);

      await expect.poll(() => linesOf(record), { timeout: 5_000 }).toHaveLength(3);
      const [handled, ...rest] = linesOf(record);
      expect(rest).toEqual([handled!.replace("handled", "cancelled"), "released"]);
    } finally {
      await server.stop();
    }
  }, RUN_BOUND);

  it.each([
    ["before its reply began", "late-handle", "served by alpha"],
    ["while its reply runs", "paced", "whole"],
  ])("answers in full, asking the provider once, a request whose plugin OpenCode loads again %s", async (_when, mode, answer) => {
    const { within, record } = await recorded(version, mode);

    const { run, reloaded } = await reloadedWhileAsked(version, within, record);

    expect(reloaded).toBe(true);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(answer);
    expect(linesOf(record).filter((line) => !line.startsWith("released"))).toEqual([expect.stringMatching(/^handled /)]);
  }, RUN_BOUND);
});
