import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { startHost, type RunningHost } from "@weivel/typescript/program";
import { scratchHome, type ScratchHome } from "@weivel/typescript/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestEvent } from "../src/opencode.js";
import type { OpencodePlugin } from "../src/setup.js";
import { FakeOpencode, type Asked } from "./fixtures/context.js";
import { CAN_HOLD_A_FILE, heldAlone } from "./fixtures/held-file.js";
import { bundled, homeWith, HOST_ID, LANGUAGE, processRecords, REPOSITORY, type Home, type Install } from "./fixtures/home.js";
import { fakeUpstream, type Upstream } from "./fixtures/upstream.js";

const MODEL = "claude-sonnet-4-5";
const MESSAGES = JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
const STREAMED_MESSAGES = JSON.stringify({ model: MODEL, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });
const RUN_BOUND = 60_000;
/** C asks the providers again for a model nobody offers only once this much time passed since the last ask. */
const PAST_THE_ASKING_INTERVAL = 60 * 60_000;
const SERVICE = "opencode-proxy:opencode-plugin";
/** A model's own id, another writing of it, each other tier, and an id nobody knows. */
const EVERY_MODEL = [MODEL, "claude-sonnet-4-5-20250929", "sonnet", "claude-haiku-4-5", "claude-opus-4-5", "claude-fable-5", "unknown-model"];

/** What the test provider records of the tokens its calls carried. */
interface TokenProbe {
  readonly handled: readonly bigint[];
  readonly handledModels: readonly string[];
  readonly handledAccounts: readonly (string | null)[];
  readonly cancelled: readonly bigint[];
  readonly handledMaxTokens: readonly (bigint | number | null)[];
  turn(mode: string): void;
  offer(models: readonly string[]): void;
}

interface Running {
  readonly home: Home;
  readonly host: RunningHost;
}

let bundles: ScratchHome | undefined;
let proxyBundle: string;
let providerBundle: string;
let upstream: Upstream;
const running: Running[] = [];

function proxyInstall(settings: Record<string, unknown> = {}): Install {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8"));
  return { manifest, bundle: proxyBundle, settings: { upstream: upstream.url, ...settings } };
}

/** The user's stored model map, a chain of the two providers for the one model. */
function chainOfBoth(): Record<string, unknown> {
  const chain = [
    { provider: "alpha", model: MODEL },
    { provider: "beta", model: MODEL },
  ];
  return { routing: { modelMap: { default: chain } } };
}

/** The user's stored model map, each slot the one `provider/model` given. */
function mapped(slots: Record<string, string>): Record<string, unknown> {
  const chains = Object.entries(slots).map(([slot, target]) => {
    const [provider, model] = target.split("/");
    return [slot, [{ provider, model }]];
  });
  return { routing: { modelMap: Object.fromEntries(chains) } };
}

/** The request body asking for `model`. */
function asking(model: string): string {
  return JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
}

function providerInstall(id: string, mode: string, settings: Record<string, unknown> = {}): Install {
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
  return { manifest, bundle: providerBundle, settings: { mode, name: id, model: MODEL, ...settings } };
}

/** Every request that carries a prompt or asks for models. */
async function askedForEverything(opencode: FakeOpencode): Promise<void> {
  for (const path of ["/messages", "/messages/count_tokens", "/messages/batches"]) await (await posted(opencode, path, MESSAGES)).text();
  await (await posted(opencode, "/messages", STREAMED_MESSAGES)).text();
  await (await posted(opencode, "/messages", "no json")).text();
  for (const path of ["/models", `/models/${MODEL}`]) await (await opencode.send(path, { method: "GET" })).text();
}

/** Has alpha be enabled and not installed as OpenCode starts, as after a cleared cache. */
function withoutAlphasBundle(home: Home): void {
  rmSync(home.installs.find(({ id }) => id === "alpha")!.bundle, { recursive: true });
}

function settingsOf(home: Home): string {
  return join(home.base, "portable", "settings.json");
}

/** Switches a plugin on or off as its user does while OpenCode runs. */
function switched(home: Home, id: string, enabled: boolean): void {
  const settings = JSON.parse(readFileSync(settingsOf(home), "utf8"));
  settings.plugins[id].enabled = enabled;
  writeFileSync(settingsOf(home), JSON.stringify(settings));
}

function disable(home: Home, id: string): void {
  switched(home, id, false);
}

/** Stores settings of a plugin's own, which its next start reads. */
function setIn(home: Home, id: string, changed: Record<string, unknown>): void {
  const file = home.installs.find((install) => install.id === id)!.settings_file;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...changed }));
}

/** Writes the map by hand, as an editor would, past the check a set makes. */
function store(home: Home, modelMap: unknown): void {
  const file = home.installs.find(({ id }) => id === "opencode-proxy")!.settings_file;
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, routing: { ...stored.routing, modelMap } }));
}

/** Stops the host and starts another inside the same process, as a loader's entry does. */
async function replaced(run: Running): Promise<Running> {
  await run.host.stop();
  const quiet = (): void => undefined;
  const host = await startHost({ hostLibraryPath: run.home.runtime, arguments: [LANGUAGE, HOST_ID, "in-process"], log: { debug: quiet, info: quiet, warn: quiet, error: quiet } });
  const next = { home: run.home, host };
  running.splice(running.indexOf(run), 1, next);
  return next;
}

async function started(installs: readonly Install[], prepared: (home: Home) => void = () => undefined): Promise<Running> {
  const home = await homeWith(installs);
  prepared(home);
  const quiet = (): void => undefined;
  const host = await startHost({ hostLibraryPath: home.runtime, arguments: [LANGUAGE, HOST_ID, "in-process"], log: { debug: quiet, info: quiet, warn: quiet, error: quiet } });
  const run = { home, host };
  running.push(run);
  return run;
}

interface Folder {
  readonly opencode: FakeOpencode;
  readonly unload: Awaited<ReturnType<OpencodePlugin>>;
}

/** The proxy set up in one project folder of an OpenCode, as its entry does it. */
async function setUp(run: Running, opencode = new FakeOpencode()): Promise<Folder> {
  const setup = run.host.service<OpencodePlugin>("opencode-proxy", SERVICE);
  if (setup === undefined) throw new Error(`opencode-proxy registered no ${SERVICE}`);
  const unload = await setup(opencode);
  return { opencode, unload };
}

function tokensOf(run: Running, id: string): TokenProbe | undefined {
  return run.host.service<TokenProbe>(id, `${id}:probe`);
}

/** The placeholder the manifest names, which the model client sends as its key. */
function placeholderAuthorization(): string {
  return JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8")).config.defaults.proxy.placeholderAuthorization;
}

/** A messages request as OpenCode's model client sends it: the placeholder as its `x-api-key`. */
function messages(opencode: FakeOpencode, body: string, asked?: Asked): Promise<Response> {
  const headers = { "content-type": "application/json", "x-api-key": placeholderAuthorization() };
  return opencode.send("/messages", { method: "POST", headers, body }, asked);
}

beforeAll(async () => {
  bundles = scratchHome({ prefix: "ocp-bundles-", libraries: {}, environment: () => ({}), files: () => [] });
  proxyBundle = await bundled(join(REPOSITORY, "test", "fixtures", "proxy", "index.ts"), join(bundles.base, "proxy"));
  providerBundle = await bundled(join(REPOSITORY, "test", "fixtures", "provider", "index.ts"), join(bundles.base, "provider"));
}, RUN_BOUND);

beforeEach(async () => {
  upstream = await fakeUpstream();
});

afterAll(() => bundles?.remove());

afterEach(async () => {
  vi.restoreAllMocks();
  const records: string[] = [];
  for (const run of running.splice(0).reverse()) {
    try {
      await run.host.stop();
      records.push(...processRecords(run.home));
    } finally {
      run.home.remove();
    }
  }
  await upstream.close();
  expect(records).toEqual([]);
});

/** Sends a POST of `body` to `path` below the provider's base URL, as another plugin might. */
function posted(opencode: FakeOpencode, path: string, body: string): Promise<Response> {
  return opencode.send(path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": placeholderAuthorization() }, body });
}

function waited(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Has the provider join the host or leave it, as one does that starts or whose process ended. */
function membership(run: Running, provider: string): { join(): void; leave(): void } {
  return run.host.service(provider, `${provider}:probe`)!;
}

/** Expects the refusal, as Anthropic's error, whose message holds `why`, not to be repeated unless a provider may still answer. */
async function expectRefused(answer: Response, why: string): Promise<void> {
  const body = await answer.text();
  expect(answer.status, body).toBe(503);
  expect(JSON.parse(body)).toMatchObject({ type: "error", error: { type: "api_error", message: expect.stringContaining(why) } });
  expect(answer.headers.get("x-should-retry"), body).toBe(/has not answered yet|not there yet/.test(body) ? null : "false");
}

/** Asks for each model in turn, expecting every one refused for `why`. */
async function expectEveryModelRefused(opencode: FakeOpencode, why: string): Promise<void> {
  for (const model of EVERY_MODEL) await expectRefused(await messages(opencode, asking(model)), why);
}

/** Every line the loader's log holds, readable once the run stopped and its writer wrote them. */
function loggedIn(home: Home): string {
  const files = (readdirSync(home.base, { recursive: true }) as string[]).filter((file) => file.endsWith(".log"));
  return files.map((file) => readFileSync(join(home.base, file), "utf8")).join("\n");
}

/** Reads `answer` up to the first text the provider streamed, leaving the rest unread. */
async function readToTheFirstText(answer: Response): Promise<void> {
  const reader = answer.body!.getReader();
  let text = "";
  while (!text.includes("first")) text += Buffer.from((await reader.read()).value!).toString();
}

describe("opencode-proxy's setup under the host program, over runtime in a temporary home", () => {
  it("adds the provider with the catalog's models, handing OpenCode only the placeholder as a key", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);

    const { opencode } = await setUp(run);

    const { info, models } = opencode.registered();
    expect(info).toEqual({
      id: "forebay",
      name: "forebay",
      activation: "enabled",
      package: "@opencode/ai/providers/anthropic-compatible",
      settings: { baseURL: "https://opencode-proxy.invalid/v1", apiKey: placeholderAuthorization() },
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: MODEL, modelID: MODEL, providerID: "forebay", name: MODEL, enabled: true, status: "active" });
    expect(models[0]).not.toHaveProperty("provider");
  }, RUN_BOUND);

  it.each([
    ["200,000 tokens", {}, 200_000],
    ["what the user set for it", { routing: { defaultContext: 128_000 } }, 128_000],
  ])("gives OpenCode %s for a window no provider stated, naming the model once in the log, and a stated one as it is", async (_how, settings, window) => {
    const run = await started([proxyInstall(settings), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "small", context: "32768", output: "4096" })]);

    const { opencode } = await setUp(run);

    expect(opencode.registered().models.map(({ id, limit }) => ({ id, limit }))).toEqual([
      { id: MODEL, limit: { context: window, output: 64_000 } },
      { id: "small", limit: { context: 32_768, output: 4_096 } },
    ]);
    await setUp(run);
    await run.host.stop();
    expect(loggedIn(run.home).split("how large its context is").length - 1).toBe(1);
    expect(loggedIn(run.home)).toContain(`${MODEL}: its provider does not say how large its context is, so OpenCode is told ${window} tokens`);
  }, RUN_BOUND);

  it("lists a model whose provider stated no size without one", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "small", context: "32768", output: "4096" })]);
    const { opencode } = await setUp(run);

    const listed = await (await opencode.send("/models", { method: "GET" })).json();

    expect(listed.data).toEqual([
      { type: "model", id: MODEL, display_name: MODEL, created_at: expect.any(String), provider: "alpha" },
      expect.objectContaining({ id: "small", max_input_tokens: 32_768, max_tokens: 4_096, provider: "beta" }),
    ]);
  }, RUN_BOUND);

  it("declares no model able to take what only Anthropic's own API takes", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);

    const { opencode } = await setUp(run);

    expect(opencode.registered().models[0]!.compatibility).toEqual({ supportsSystemUpdates: false, supportsEffortUpdates: false, supportsThinkingBlockBinding: false });
  }, RUN_BOUND);

  it.each([
    ["claude-haiku-4-5", "claude"],
    ["claude-3-5-sonnet-latest", "claude"],
    ["gpt-opus", undefined],
  ])("declares %s to be of the family %s, never of a small one that would get the titles, and to take text alone, since no catalog says it takes images", async (model, family) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { model })]);

    const { opencode } = await setUp(run);

    const [registered] = opencode.registered().models;
    expect(registered!.family).toBe(family);
    expect(registered!.capabilities.input).toEqual(["text"]);
  }, RUN_BOUND);

  it("lists a model a provider gained after the setup, in each project folder still loaded", async () => {
    const now = performance.now.bind(performance);
    let later = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + later);
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { firstAskModel: "claude-first" })]);
    const [first, second] = [await setUp(run), await setUp(run)];
    const listed = ({ opencode }: Folder): string[] => opencode.registered().models.map((model) => model.id);
    expect([listed(first), listed(second)]).toEqual([["claude-first"], ["claude-first"]]);

    later = PAST_THE_ASKING_INTERVAL;
    await messages(first.opencode, JSON.stringify({ model: "claude-offered-by-none", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }));

    await expect.poll(() => [listed(first), listed(second)], { timeout: 5_000 }).toEqual([["claude-first", MODEL], ["claude-first", MODEL]]);
  }, RUN_BOUND);

  it("serves two project folders of one process, and goes on serving one once the other unloaded", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const first = await setUp(run);
    const second = await setUp(run);

    await first.unload();

    expect(first.opencode.registrations).toBe(0);
    expect((await messages(second.opencode, MESSAGES)).status).toBe(200);
  }, RUN_BOUND);

  it("leaves a request its loader already answered alone, asking no provider and no upstream", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const opencode = new FakeOpencode();
    const already = async (event: HttpRequestEvent): Promise<void> => void (event.response = new Response("already answered"));
    await opencode.session.hook("http.request", already, { providerID: "forebay" });
    await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!(opencode);

    const answer = await messages(opencode, MESSAGES);

    expect(await answer.text()).toBe("already answered");
    expect(tokensOf(run, "alpha")?.handled).toEqual([]);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("answers a plain request through the provider", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, MESSAGES);

    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ type: "message", model: MODEL, content: [{ type: "text", text: "served by alpha" }] });
  }, RUN_BOUND);

  it("answers a streamed request as Anthropic events", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "stream")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, STREAMED_MESSAGES);
    const body = await answer.text();

    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    expect(body).toContain("event: message_start");
    expect(body).toContain("streamed by alpha");
    expect(body).toContain("event: message_stop");
  }, RUN_BOUND);

  it("answers exhaustion with C's rate-limit reply, never the upstream's 429", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const run = await started([proxyInstall(chainOfBoth()), providerInstall("alpha", "rate-limited"), providerInstall("beta", "rate-limited")]);
      const { opencode } = await setUp(run);

      const answer = await messages(opencode, MESSAGES);
      const body = await answer.text();

      expect(answer.status, body).toBe(429);
      expect(body).not.toContain("limited");
      expect(JSON.parse(body)).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
      expect(JSON.parse(body).error.message).toMatch(/^You've hit your usage limit · resets at \d{1,2}:\d{2} (AM|PM) UTC$/);
      expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(100);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  }, RUN_BOUND);

  it("ends a stream that fails after bytes went out with an Anthropic error event", async () => {
    const run = await started([proxyInstall(chainOfBoth()), providerInstall("alpha", "stream-fails"), providerInstall("beta", "plain")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, STREAMED_MESSAGES);
    const body = await answer.text();

    expect(answer.status).toBe(200);
    expect(body).toContain("partial");
    expect(body).not.toContain("served by beta");
    expect(body.trimEnd().split("\n\n").at(-1)).toMatch(/^event: error\ndata: .*"alpha broke mid stream"/s);
  }, RUN_BOUND);

  it("releases the provider's stream once OpenCode stops reading the reply", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, STREAMED_MESSAGES);
    const reader = answer.body!.getReader();
    await reader.read();
    await reader.cancel();

    const probe = (): { released: number; releasedWhileReading: number } | undefined => run.host.service("alpha", "alpha:probe");
    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.releasedWhileReading).toBe(0);
  }, RUN_BOUND);

  it("unloads at once while a reply runs, and streams it to its end before it says it finished", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang")]);
    const first = await setUp(run);
    const answer = await messages(first.opencode, STREAMED_MESSAGES);
    const released = (): number | undefined => run.host.service<{ released: number }>("alpha", "alpha:probe")?.released;

    const { finished } = await first.unload();
    expect(released()).toBe(0);
    await setUp(run);

    expect(await answer.text()).toContain('"text":"first"');
    await finished;
    expect(released()).toBe(1);
  }, RUN_BOUND);

  it("tells whether a request runs until its reply was read to its end, so its loader stops the host under none", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang")]);
    const { opencode } = await setUp(run);
    const settled = (): Promise<void> | undefined => run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.settled();

    expect(settled()).toBeUndefined();
    const answering = messages(opencode, STREAMED_MESSAGES);
    expect(settled()).toBeInstanceOf(Promise);
    const running = settled();
    expect(await (await answering).text()).toContain('"text":"first"');
    await running;
    expect(settled()).toBeUndefined();
  }, RUN_BOUND);

  it("ends a request begun before a reload once OpenCode interrupts its session after it", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang-handle")]);
    const first = await setUp(run);
    const answer = messages(first.opencode, MESSAGES);
    answer.catch(() => undefined);
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(1);

    await first.unload();
    const { opencode } = await setUp(run);
    opencode.tell("session.execution.interrupted", Date.now());

    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
  }, RUN_BOUND);

  it("says nothing is left to finish when it unloads with no request running", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "as-asked")]);
    const { opencode, unload } = await setUp(run);
    await (await messages(opencode, STREAMED_MESSAGES)).text();

    await expect.poll(() => tokensOf(run, "alpha")?.handled.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await unload()).finished).toBeUndefined();
  }, RUN_BOUND);

  it.each([
    ["an interrupt of the execution", "session.execution.interrupted"],
    ["its own failure", "session.compaction.failed"],
  ] as const)("ends a compaction OpenCode announced with %s", async (_what, type) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang-handle")]);
    const { opencode } = await setUp(run);
    opencode.tell("session.compaction.started", Date.now());

    const answer = messages(opencode, MESSAGES, { kind: "compaction" });
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(1);
    opencode.tell(type, Date.now());

    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
  }, RUN_BOUND);

  it("leaves a compaction OpenCode computes in the background, before and after one it announced", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang-handle")]);
    const { opencode, unload } = await setUp(run);
    const compacted = (): Promise<PromiseSettledResult<Response>[]> => Promise.allSettled([messages(opencode, MESSAGES, { kind: "compaction" })]);
    const handled = (count: number): Promise<void> => expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(count);
    const before = compacted();
    await handled(1);
    opencode.tell("session.retry.scheduled", Date.now());
    const announcedAt = Date.now() + 1;
    await expect.poll(() => Date.now()).toBeGreaterThan(announcedAt);
    opencode.tell("session.compaction.started", announcedAt);
    const announced = compacted();
    await handled(2);
    const interruptedAt = Date.now();
    opencode.tell("session.execution.interrupted", interruptedAt);
    await expect.poll(() => Date.now()).toBeGreaterThan(interruptedAt);
    const after = compacted();
    await handled(3);
    opencode.tell("session.execution.interrupted", Date.now());

    await (await unload()).finished;

    expect((await Promise.all([before, announced, after])).flat().map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(tokensOf(run, "alpha")?.cancelled).toEqual([tokensOf(run, "alpha")?.handled[1]]);
  }, RUN_BOUND);

  it.each([
    ["interrupts the session", "session.execution.interrupted"],
    ["gave up waiting and asks again", "session.retry.scheduled"],
    ["gave up waiting for good", "session.execution.failed"],
  ] as const)("cancels the provider's call by the token it carried once OpenCode %s before an answer", async (_what, type) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang-handle")]);
    const { opencode } = await setUp(run);

    const answer = messages(opencode, MESSAGES);
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(1);
    opencode.tell(type, Date.now());

    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await expect.poll(() => tokensOf(run, "alpha")?.cancelled.length, { timeout: 5_000 }).toBe(1);
    expect(tokensOf(run, "alpha")?.cancelled).toEqual(tokensOf(run, "alpha")?.handled);
  }, RUN_BOUND);

  it.each([
    ["before its first event", "mute"],
    ["while it waits for the next event", "silent"],
    ["between two events OpenCode has not read", "stream"],
  ])("cancels a provider's stream %s once OpenCode interrupts, and releases it without waiting it out", async (_when, mode) => {
    const run = await started([proxyInstall(), providerInstall("alpha", mode)]);
    const { opencode } = await setUp(run);
    const answer = messages(opencode, STREAMED_MESSAGES);
    answer.catch(() => undefined);
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(1);
    if (mode !== "mute") await answer;
    if (mode === "silent") await readToTheFirstText(await answer);

    opencode.tell("session.execution.interrupted", Date.now());

    const probe = (): { released: number; releasedWhileReading: number } | undefined => run.host.service("alpha", "alpha:probe");
    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.releasedWhileReading).toBe(0);
    expect(tokensOf(run, "alpha")?.cancelled).toEqual(tokensOf(run, "alpha")?.handled);
  }, RUN_BOUND);

  it("leaves what an interrupt does not end: another session, a title, and the session's next request", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang-handle")]);
    const { opencode, unload } = await setUp(run);
    const others = [messages(opencode, MESSAGES, { sessionID: "ses_other" }), messages(opencode, MESSAGES, { kind: "title" })];
    const interruptedAt = Date.now() + 1;
    await expect.poll(() => Date.now()).toBeGreaterThan(interruptedAt);
    others.push(messages(opencode, MESSAGES));
    const settled = Promise.allSettled(others);
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(3);
    const ended = messages(opencode, MESSAGES, { sessionID: "ses_ended" });
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(4);

    opencode.tell("session.execution.interrupted", interruptedAt);
    opencode.tell("session.execution.interrupted", Date.now(), "ses_ended");

    await expect(ended).rejects.toMatchObject({ name: "AbortError" });
    await expect.poll(() => tokensOf(run, "alpha")?.cancelled.length, { timeout: 5_000 }).toBe(1);
    await (await unload()).finished;
    expect((await settled).map((each) => each.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(tokensOf(run, "alpha")?.cancelled).toHaveLength(1);
  }, RUN_BOUND);

  it("hands each call to a provider a token of its own", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    await messages(opencode, MESSAGES);
    await messages(opencode, MESSAGES);

    const handled = tokensOf(run, "alpha")?.handled ?? [];
    expect(handled).toHaveLength(2);
    expect(handled.every((token) => typeof token === "bigint")).toBe(true);
    expect(handled[0]).not.toBe(handled[1]);
  }, RUN_BOUND);

  it("hands a request naming no maximum the model's output limit, and keeps one the client named", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { output: "321" })]);
    const { opencode } = await setUp(run);

    await messages(opencode, JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }));
    await messages(opencode, MESSAGES);

    const limits = tokensOf(run, "alpha")?.handledMaxTokens ?? [];
    expect(limits.map((limit) => (limit === null ? null : Number(limit)))).toEqual([321, 16]);
  }, RUN_BOUND);

  it("names the command that opens the interface when no provider offers the model asked for", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, JSON.stringify({ model: "claude-offered-by-none", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }));
    const body = await answer.text();

    expect(answer.status, body).toBe(503);
    expect(JSON.parse(body).error.message).toContain("pick another model with /models, or sign in to a provider that offers it in the interface, which opencode-loader opens");
    expect(body).not.toContain("routing.modelMap");
  }, RUN_BOUND);

  it("refuses a body over C's limit with 413 and one that is no JSON object with 400", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    const tooLarge = await messages(opencode, "x".repeat(64 * 1024 * 1024 + 1));
    const notAnObject = await messages(opencode, "[1, 2]");

    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ type: "error", error: { type: "loader_proxy_error", message: expect.stringContaining("67108864") } });
    expect(notAnObject.status).toBe(400);
    expect(await notAnObject.json()).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
  }, RUN_BOUND);

  it("with no provider installed, sends a messages request upstream as C's step answers, without the placeholder", async () => {
    const run = await started([proxyInstall()]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, MESSAGES);

    expect(answer.status).toBe(200);
    expect(answer.headers.get("x-upstream")).toBe("fake");
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]).toMatchObject({ method: "POST", url: "/v1/messages", body: MESSAGES });
    expect(upstream.received[0]?.headers["x-api-key"]).not.toBe(placeholderAuthorization());
    expect(upstream.received[0]?.headers.authorization).not.toBe(placeholderAuthorization());
    expect(opencode.registered().models).toEqual([]);
  }, RUN_BOUND);

  it("with no provider installed, sends a conversation upstream without the lines the user was told in it", async () => {
    const run = await started([proxyInstall()]);
    const { opencode } = await setUp(run);
    const line = { type: "text", text: "forebay: The provider of a model changed: Acme Inc. answers Big. Model now, which beta answered before. Put the model in a slot of the model map to keep it at one.\n\n" };
    const said = { type: "text", text: "hello" };
    const talk = (content: unknown[]): string => JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });

    expect((await messages(opencode, talk([line, said]))).status).toBe(200);

    expect(upstream.received[0]?.body).toBe(talk([said]));
  }, RUN_BOUND);

  it("with no provider installed, sends upstream the thinking nobody marked, and none that a provider left", async () => {
    const run = await started([proxyInstall()]);
    const { opencode } = await setUp(run);
    const own = { type: "thinking", thinking: "unsigned" };
    const empty = { type: "thinking", thinking: "unsigned", signature: "" };
    const ours = { type: "thinking", thinking: "a provider's", signature: "forebay:" };
    const said = { type: "text", text: "hello" };
    const talk = (content: unknown[]): string => JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });

    expect((await messages(opencode, talk([own, ours, empty, said]))).status).toBe(200);

    expect(upstream.received[0]?.body).toBe(talk([own, empty, said]));
  }, RUN_BOUND);

  it("hands an answer's unsigned thinking on marked, and gives it back to the provider without the mark", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "thinks")]);
    const { opencode } = await setUp(run);
    const probe = run.host.service<{ lastMessages: string; turn(mode: string): void }>("alpha", "alpha:probe")!;

    const { content } = (await (await messages(opencode, MESSAGES)).json()) as { content: unknown[] };
    expect(content).toEqual([{ type: "thinking", thinking: "let me see", signature: "forebay:" }, { type: "text", text: "served by alpha" }]);
    probe.turn("thinks-in-a-stream");
    const next = JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });
    expect(await (await messages(opencode, next)).text()).toContain('"delta":{"type":"signature_delta","signature":"forebay:"}');

    expect(JSON.parse(probe.lastMessages)[1].content[0]).toMatchObject({ kind: 5, text: "let me see", signature: "" });
    expect(probe.lastMessages).not.toContain("forebay:");
  }, RUN_BOUND);

  it.each([
    ["the whole placeholder", (placeholder: string) => placeholder],
    ["the bare key", (placeholder: string) => placeholder.replace(/^Bearer /, "")],
  ])("passes a request no route serves through without an x-api-key carrying %s", async (_form, keyOf) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    const headers = { "x-api-key": keyOf(placeholderAuthorization()) };

    const answer = await opencode.send("/organizations/usage", { method: "GET", headers });

    expect(answer.status).toBe(200);
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]?.url).toBe("/v1/organizations/usage");
    expect(upstream.received[0]?.headers["x-api-key"]).toBeUndefined();
  }, RUN_BOUND);

  it("answers C's 404 for a model id whose escape is malformed", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    const answer = await opencode.send("/models/%E0%A4", { method: "GET" });

    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({ type: "error", error: { type: "not_found_error" } });
  }, RUN_BOUND);

  it("asks the upstream for a plain reply, which one that compresses otherwise answers", async () => {
    const compressing = await fakeUpstream(true);
    try {
      const run = await started([proxyInstall({ upstream: compressing.url })]);
      const { opencode } = await setUp(run);

      const answer = await messages(opencode, MESSAGES);

      expect(answer.status).toBe(200);
      expect(answer.headers.get("x-upstream")).toBe("fake");
      expect(answer.headers.get("content-encoding")).toBeNull();
      expect(await answer.text()).toBe(JSON.stringify({ upstream: "/v1/messages" }));
      expect(compressing.received[0]?.headers["accept-encoding"]).toBe("identity");
    } finally {
      await compressing.close();
    }
  }, RUN_BOUND);
});

describe("a model that two providers offer", () => {
  const both = (): Install[] => [providerInstall("alpha", "plain", { context: "1000000", output: "64000" }), providerInstall("beta", "plain", { context: "200000", output: "8000" })];

  it("is listed for each with that one's own sizes and family, and answered by the one whose id was picked", async () => {
    const run = await started([proxyInstall(), ...both()]);
    const { opencode } = await setUp(run);

    expect(opencode.registered().models.map(({ id, name, family, limit }) => ({ id, name, family, limit }))).toEqual([
      { id: `alpha:${MODEL}`, name: `${MODEL} (alpha)`, family: "claude", limit: { context: 1_000_000, output: 64_000 } },
      { id: `beta:${MODEL}`, name: `${MODEL} (beta)`, family: "claude", limit: { context: 200_000, output: 8_000 } },
      { id: MODEL, name: `${MODEL} (choose a provider)`, family: "claude", limit: { context: 200_000, output: 8_000 } },
    ]);
    for (const provider of ["beta", "alpha"]) expect(await (await messages(opencode, asking(`${provider}:${MODEL}`))).text()).toContain(`served by ${provider}`);
    await expectRefused(await messages(opencode, MESSAGES), `pick alpha:${MODEL} or beta:${MODEL} with /models`);
  }, RUN_BOUND);

  const listed = (opencode: FakeOpencode): unknown[] => opencode.registered().models.map(({ id, name, limit }) => [id, name, limit.context, limit.output]);
  const each = [[`alpha:${MODEL}`, `${MODEL} (alpha)`, 1_000_000, 64_000], [`beta:${MODEL}`, `${MODEL} (beta)`, 200_000, 8_000]];
  const byItself = [MODEL, `${MODEL} (choose a provider)`, 200_000, 8_000];

  it("is refused by its own id, which stays listed, while two slots hold it at different providers", async () => {
    const { opencode } = await setUp(await started([proxyInstall(mapped({ haiku: `beta/${MODEL}`, sonnet: `alpha/${MODEL}` })), ...both()]));

    expect(listed(opencode)).toEqual([...each, byItself]);
    await expectRefused(await messages(opencode, MESSAGES), "is in your slots at more than one provider");
  }, RUN_BOUND);

  it("stays listed by its own id once the second answers late, with the smallest sizes, and that id is answered", async () => {
    const [alpha] = both();
    const beta = providerInstall("beta", "plain", { context: "200000", output: "8000", firstAskDelay: "8000" });
    const { opencode } = await setUp(await started([proxyInstall(mapped({ haiku: `beta/${MODEL}` })), alpha!, beta]));
    expect(listed(opencode)).toEqual([[MODEL, MODEL, expect.any(Number), expect.any(Number)]]);

    await expect.poll(() => listed(opencode), { timeout: 30_000 }).toEqual([byItself, ...each]);
    expect(await (await messages(opencode, MESSAGES)).text()).toContain("served by beta");
  }, RUN_BOUND);

  it("stays listed by its own id also when nobody was asked by that id before the second answers late, which is then refused", async () => {
    const [alpha] = both();
    const beta = providerInstall("beta", "plain", { context: "200000", output: "8000", firstAskDelay: "8000" });
    const { opencode } = await setUp(await started([proxyInstall(), alpha!, beta]));
    expect(listed(opencode)).toEqual([[MODEL, MODEL, expect.any(Number), expect.any(Number)]]);

    await expect.poll(() => listed(opencode), { timeout: 30_000 }).toEqual([byItself, ...each]);
    await expectRefused(await messages(opencode, MESSAGES), `pick alpha:${MODEL} or beta:${MODEL} with /models`);
  }, RUN_BOUND);

  it("is listed by its own id too from the start while a slot holds it, which says who answers", async () => {
    const { opencode } = await setUp(await started([proxyInstall(mapped({ haiku: `beta/${MODEL}` })), ...both()]));

    expect(listed(opencode)).toEqual([...each, byItself]);
    expect(await (await messages(opencode, MESSAGES)).text()).toContain("served by beta");
  }, RUN_BOUND);

  it("is refused by its own id while one of them may still answer, naming no id OpenCode does not list", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { modelsDelay: "60000" })]);
    const { opencode } = await setUp(run);

    await expectRefused(await messages(opencode, MESSAGES), "as one has not answered yet which models it serves: try again shortly");
    expect((await posted(opencode, "/messages/count_tokens", MESSAGES)).status).toBe(200);
  }, RUN_BOUND);
});

/** The file of the proxy's own folder that keeps who served a model last. */
function servedFileOf(home: Home): string {
  const [file] = readdirSync(home.base, { recursive: true, encoding: "utf8" }).filter((each) => /-proxy[\\/]served\.json$/.test(each));
  return file === undefined ? "" : join(home.base, file);
}

/** Who served each model last, as that file says. */
function servedIn(home: Home): Record<string, string> {
  const file = servedFileOf(home);
  if (file === "") return {};
  const { served: providers } = JSON.parse(readFileSync(file, "utf8")) as { served: Record<string, { provider: string }> };
  return Object.fromEntries(Object.entries(providers).map(([id, { provider }]) => [id, provider]));
}

interface Waves {
  readonly statuses: Set<number>;
  readonly slowest: number;
}

/** Sends `count` requests in waves of `size`, each asked for in turn, and answers how they went. */
async function inWaves(asks: readonly (() => Promise<Response>)[], count: number, size: number, pause: number): Promise<Waves> {
  const asked: Promise<{ status: number; took: number }>[] = [];
  while (asked.length < count) {
    for (let each = 0; each < size; each++) {
      const begun = performance.now();
      asked.push(
        asks[each % asks.length]!()
          .then(async (answer) => ({ status: answer.status, body: await answer.text() }))
          .then(({ status }) => ({ status, took: performance.now() - begun })),
      );
    }
    await waited(pause);
  }
  const answers = await Promise.all(asked);
  return { statuses: new Set(answers.map(({ status }) => status)), slowest: Math.max(...answers.map(({ took }) => took)) };
}

describe("a model asked for by its own id, which another provider comes to offer", () => {
  const CHANGED = `forebay: The provider of a model changed: beta answers ${MODEL} now, which alpha answered before.`;
  const UNSURE = `forebay: Another provider may offer this model too: alpha answers ${MODEL}. One provider has not said which models it serves.`;
  const told = async (opencode: FakeOpencode, asked: Asked = {}, body = MESSAGES): Promise<string> => {
    const text = await (await messages(opencode, body, asked)).text();
    return [/(?:served|streamed) by (\w+)/.exec(text)?.[1] ?? text, ...(text.includes(CHANGED) ? ["changed"] : []), ...(text.includes(UNSURE) ? ["unsure"] : [])].join(", ");
  };

  /** Alpha alone offered it and answered, then the host starts again, by when beta offers it too. */
  const restarted = async (mode: string, changeAlpha: (home: Home) => void): Promise<{ run: Running; opencode: FakeOpencode }> => {
    const run = await started([proxyInstall(), providerInstall("alpha", mode), providerInstall("beta", mode, { model: "other-model" })]);
    expect(await told((await setUp(run)).opencode)).toBe("alpha");
    setIn(run.home, "beta", { model: MODEL });
    changeAlpha(run.home);
    const next = await replaced(run);
    return { run: next, opencode: (await setUp(next)).opencode };
  };

  it("is sent to nobody after a restart while the one that served it has not answered", async () => {
    const { run, opencode } = await restarted("plain", (home) => setIn(home, "alpha", { modelsDelay: "60000" }));

    await expectRefused(await messages(opencode, MESSAGES), `the provider alpha has not answered yet which models it serves, and it served ${MODEL} last, so nothing was sent to beta, which offers it too: `);
    expect(tokensOf(run, "beta")!.handled).toEqual([]);
    expect(await told(opencode, {}, asking(`beta:${MODEL}`))).toBe("beta");
  }, RUN_BOUND);

  const listed = (opencode: FakeOpencode): string[] => opencode.registered().models.map(({ id }) => id);
  const EACH = [`alpha:${MODEL}`, `beta:${MODEL}`];

  it("stays with the one that served it while both run, and is listed by its own id too, for a session that goes on with it", async () => {
    const { run, opencode } = await restarted("plain", () => undefined);

    expect(listed(opencode)).toEqual([MODEL, "other-model", ...EACH]);
    expect([await told(opencode), await told(opencode, { sessionID: "ses_two" })]).toEqual(["alpha", "alpha"]);
    expect(tokensOf(run, "beta")!.handled).toEqual([]);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("is answered as fast as before while another program holds served.json, and so is one with a slot", async () => {
    const run = await started([proxyInstall(mapped({ haiku: "alpha/other-model" })), providerInstall("alpha", "plain", { model: "other-model" }), providerInstall("beta", "plain")]);
    const { opencode } = await setUp(run);
    const asks = [MODEL, "other-model"].map((id) => () => messages(opencode, asking(id)));
    expect([await (await asks[0]!()).text(), await (await asks[1]!()).text()]).toEqual([expect.stringContaining("served by beta"), expect.stringContaining("served by alpha")]);
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [MODEL]: "beta" }), { timeout: 5000 });
    const before = await inWaves(asks, 40, 2, 100);
    const release = heldAlone(servedFileOf(run.home));
    const meanwhile = await inWaves(asks, 40, 2, 100).finally(release);
    expect([...before.statuses, ...meanwhile.statuses]).toEqual([200, 200]);
    expect(meanwhile.slowest, `${before.slowest} ms before`).toBeLessThan(before.slowest + 250);
  }, RUN_BOUND);

  /** The host started again while another program holds served.json, where alpha stands, by when beta offers the model too and alpha went. */
  const startedOverAHeldFile = async (): Promise<{ run: Running; opencode: FakeOpencode; release: () => void }> => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model" })]);
    expect(await told((await setUp(run)).opencode)).toBe("alpha");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [MODEL]: "alpha" }), { timeout: 5000 });
    setIn(run.home, "beta", { model: MODEL });
    const release = heldAlone(servedFileOf(run.home));
    const again = await replaced(run);
    const { opencode } = await setUp(again);
    membership(again, "alpha").leave();
    return { run: again, opencode, release };
  };

  it("goes to the one that answered another OpenCode over the same file, which lists nothing anew", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain"), providerInstall("gamma", "plain", { model: "other-model" })]);
    const { opencode } = await setUp(run);
    expect(await told(opencode, {}, asking("other-model"))).toBe("gamma");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ "other-model": "gamma" }), { timeout: 5000 });
    await expectRefused(await messages(opencode, MESSAGES), `pick alpha:${MODEL} or beta:${MODEL} with /models`);
    const { reloads } = opencode;

    writeFileSync(servedFileOf(run.home), JSON.stringify({ format: 1, served: { [MODEL]: { provider: "beta", at: Date.now() } } }));
    expect(await told(opencode, {}, asking("other-model"))).toBe("gamma");

    await expect.poll(() => told(opencode), { timeout: 5000 }).toBe("beta");
    expect(opencode.reloads).toBe(reloads);
    expect(listed(opencode)).toEqual([...EACH, "other-model", MODEL]);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("is sent to nobody else once served.json can be read, though it could not when the proxy started", async () => {
    const { run, opencode, release } = await startedOverAHeldFile();
    await waited(2500);
    release();
    await waited(1500);

    await expectRefused(await messages(opencode, MESSAGES), `it served ${MODEL} last, so nothing was sent to beta, which offers it too: `);
    expect(servedIn(run.home)).toEqual({ [MODEL]: "alpha" });
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits two seconds for a served.json that stays held, and what it chose meanwhile takes nothing from what the file says", async () => {
    const { run, opencode, release } = await startedOverAHeldFile();
    await waited(3100);
    const begun = performance.now();
    expect((await told(opencode)).split(",")[0]).toBe("beta");
    expect(performance.now() - begun).toBeLessThan(2800);
    release();
    await waited(1500);

    await expectRefused(await messages(opencode, MESSAGES), `it served ${MODEL} last, so nothing was sent to beta, which offers it too: `);
    expect(servedIn(run.home)).toEqual({ [MODEL]: "alpha" });
    await run.host.stop();
    expect(loggedIn(run.home).match(/so it is not known which provider served a model before/g)).toHaveLength(1);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits for no served.json that was never read where a slot names the provider", async () => {
    const run = await started([proxyInstall(mapped({ haiku: "alpha/other-model" })), providerInstall("alpha", "plain", { model: "other-model" }), providerInstall("beta", "plain")]);
    expect(await told((await setUp(run)).opencode)).toBe("beta");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [MODEL]: "beta" }), { timeout: 5000 });
    const release = heldAlone(servedFileOf(run.home));
    try {
      const { opencode } = await setUp(await replaced(run));
      for (let prompt = 0; prompt < 3; prompt++) {
        const begun = performance.now();
        expect(await told(opencode, {}, asking("other-model"))).toBe("alpha");
        expect(performance.now() - begun).toBeLessThan(600);
      }
    } finally {
      release();
    }
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits for a served.json that cannot be read three times and no more, and still takes nothing from what it says", async () => {
    const { run, opencode, release } = await startedOverAHeldFile();
    for (let prompt = 0; prompt < 3; prompt++) expect((await told(opencode)).split(",")[0]).toBe("beta");
    for (let prompt = 0; prompt < 3; prompt++) {
      const begun = performance.now();
      expect((await told(opencode)).split(",")[0]).toBe("beta");
      expect(performance.now() - begun).toBeLessThan(600);
    }
    release();
    await waited(2500);
    await expectRefused(await messages(opencode, MESSAGES), `it served ${MODEL} last, so nothing was sent to beta, which offers it too: `);
    expect(servedIn(run.home)).toEqual({ [MODEL]: "alpha" });
  }, RUN_BOUND);

  it.runIf(process.platform === "win32")("is known after a stop too when served.json was let go only by then, and the stop takes about three seconds at most", async () => {
    const { run, opencode } = await restarted("plain", (home) => disable(home, "alpha"));
    const file = servedFileOf(run.home);
    const release = heldAlone(file);
    setTimeout(release, 4500);
    expect((await told(opencode)).split(",")[0]).toBe("beta");
    await waited(4000);
    const begun = performance.now();
    await run.host.stop();
    expect(performance.now() - begun).toBeLessThan(4000);
    expect(servedIn(run.home)).toEqual({ [MODEL]: "beta" });
  }, RUN_BOUND);

  it.each(["plain", "stream"])("goes to the other one after a restart once the user switched the first off, which every session is told once before a %s answer", async (mode) => {
    const { opencode } = await restarted(mode, (home) => disable(home, "alpha"));
    opencode.parents.set("ses_child", "ses_one");

    expect([await told(opencode, { sessionID: "ses_one", kind: "title" }), await told(opencode, { sessionID: "ses_child" })]).toEqual(["beta", "beta"]);
    const answers = [await told(opencode, { sessionID: "ses_one" }), await told(opencode, { sessionID: "ses_one" }), await told(opencode, { sessionID: "ses_two" })];
    expect(answers).toEqual(["beta, changed", "beta", "beta, changed"]);
  }, RUN_BOUND);

  it("is answered without the line, which the log says, when OpenCode cannot tell whose the session is", async () => {
    const { run, opencode } = await restarted("plain", (home) => disable(home, "alpha"));
    opencode.sessionsFail = true;

    expect(await told(opencode)).toBe("beta");
    opencode.sessionsFail = false;
    expect(await told(opencode)).toBe("beta, changed");
    await run.host.stop();
    expect(loggedIn(run.home)).toContain("OpenCode cannot tell whose session ses_test is, so its user is told of no change of provider: no session is told");
  }, RUN_BOUND);

  it("is answered without the line, which the log says, when OpenCode does not say whose the session is", async () => {
    const { run, opencode } = await restarted("plain", (home) => disable(home, "alpha"));
    opencode.sessionsHang = true;

    expect(await told(opencode)).toBe("beta");
    opencode.sessionsHang = false;
    expect(await told(opencode)).toBe("beta, changed");
    await run.host.stop();
    expect(loggedIn(run.home)).toContain("OpenCode cannot tell whose session ses_test is, so its user is told of no change of provider: it did not say within 2000 ms");
  }, RUN_BOUND);

  it("is told once in every session to have an answer of one provider while another failed to say what it offers", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "models-refused")]);
    const { opencode } = await setUp(run);

    expect([await told(opencode), await told(opencode), await told(opencode, { sessionID: "ses_two" })]).toEqual(["alpha, unsure", "alpha", "alpha, unsure"]);
  }, RUN_BOUND);

  it("is asked for later without the line, which is no model's word", async () => {
    const { run, opencode } = await restarted("plain", (home) => disable(home, "alpha"));
    const { content } = (await (await messages(opencode, MESSAGES)).json()) as { content: { text: string }[] };
    expect(content.map(({ text }) => text)).toEqual([expect.stringContaining(CHANGED), "served by beta"]);

    const next = JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });
    expect(await told(opencode, {}, next)).toBe("beta");
    const { lastMessages } = run.host.service<{ lastMessages: string }>("beta", "beta:probe")!;
    expect(lastMessages).toContain("served by beta");
    expect(lastMessages).not.toContain("forebay:");
  }, RUN_BOUND);
});

describe("a listed model nobody offers any more", () => {
  const SIZES = { context: "1000000", output: "64000" };
  const listed = (opencode: FakeOpencode): unknown[] => opencode.registered().models.map(({ id, limit }) => [id, limit.context, limit.output]);

  it.each<[string, (run: Running) => void, string]>([
    ["left", (run) => membership(run, "alpha").leave(), "alpha"],
    ["was switched off", (run) => disable(run.home, "alpha"), "the provider alpha is switched off"],
    ["offers it no more", (run) => run.host.service<{ offer(models: string[]): void }>("alpha", "alpha:probe")!.offer(["other-model"]), "alpha"],
  ])("stays listed with its sizes once its provider %s, and is refused with who is missing", async (_how, gone, why) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES), providerInstall("beta", "plain", { model: "small" })]);
    const { opencode } = await setUp(run);
    const before = listed(opencode);

    gone(run);
    await waited(3_000);

    await expectRefused(await messages(opencode, MESSAGES), why);
    await expectRefused(await messages(opencode, MESSAGES), why);
    expect(listed(opencode)).toEqual(expect.arrayContaining(before));
    expect(before).toContainEqual([MODEL, 1_000_000, 64_000]);
    expect(tokensOf(run, "beta")!.handled).toEqual([]);
  }, RUN_BOUND);

  it("stays listed after the host was replaced in the same process without its provider", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES), providerInstall("beta", "plain", { model: "small" })]);
    const before = listed((await setUp(run)).opencode);
    disable(run.home, "alpha");

    const { opencode } = await setUp(await replaced(run));

    expect(listed(opencode)).toEqual(before);
    for (const model of [MODEL, `alpha:${MODEL}`]) await expectRefused(await messages(opencode, asking(model)), `the provider alpha is switched off, so nothing serves ${model}: switch it on again in the interface, which opencode-loader opens, then close every window and start again, or pick another model with /models`);
  }, RUN_BOUND);

  it("is refused so too after that where no other provider is left", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    await setUp(run);
    disable(run.home, "alpha");

    const { opencode } = await setUp(await replaced(run));

    await expectRefused(await messages(opencode, MESSAGES), "the provider alpha is switched off, so nothing serves");
    switched(run.home, "alpha", true);
    await expectRefused(await messages(opencode, MESSAGES), "the provider alpha is not running, as this session goes on without it");
  }, RUN_BOUND);

  it("is refused with its provider's name also where that is a word of the refusal", async () => {
    const run = await started([proxyInstall(), providerInstall("model", "plain")]);
    const { opencode } = await setUp(run);
    run.host.service<{ offer(models: string[]): void }>("model", "model:probe")!.offer(["other-model"]);
    await expectRefused(await messages(opencode, MESSAGES), "model");
    await messages(opencode, asking("offered-by-none"));

    await expectRefused(await messages(opencode, MESSAGES), `model does not offer ${MODEL} any more: no running provider offers ${MODEL}`);
  }, RUN_BOUND);
});

describe("a model whose own id holds a colon", () => {
  const listed = (opencode: FakeOpencode): string[] => opencode.registered().models.map(({ id }) => id);
  const NAMED = "under that id: pick alpha:zeta:large with /models, then send the prompt again";

  it("is listed by its full id alone, which goes on meaning it once the provider comes that its own begins with the name of", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "zeta-")), "answers");
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { model: "zeta:large" }), providerInstall("zeta", "plain", { model: "large", answersOnce: file })]);
    const { opencode } = await setUp(run);
    expect(listed(opencode)).toEqual(["alpha:zeta:large"]);
    await expectRefused(await messages(opencode, asking("zeta:large")), `no running provider offers zeta:large ${NAMED}`);
    expect(["alpha", "zeta"].map((id) => tokensOf(run, id)!.handled)).toEqual([[], []]);

    writeFileSync(file, "");
    await expect.poll(() => listed(opencode), { timeout: 30_000 }).toEqual(["alpha:zeta:large", "large"]);
    expect(await (await messages(opencode, asking("zeta:large"))).text()).toContain("served by zeta");
    await expectRefused(await messages(opencode, asking("gone:large")), "no running provider offers gone:large: pick another model with /models");

    expect(await (await messages(opencode, asking("alpha:zeta:large"))).text()).toContain("served by alpha");
    expect(await (await messages(opencode, asking("large"))).text()).toContain("served by zeta");
  }, RUN_BOUND);

  it("goes on with its provider after a restart by which the other one is there", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { model: "zeta:large" }), providerInstall("zeta", "plain", { model: "large" })], (home) => disable(home, "zeta"));
    const { opencode } = await setUp(run);
    const picked = listed(opencode).find((id) => id.endsWith("zeta:large"))!;
    expect(await (await messages(opencode, asking(picked))).text()).toContain("served by alpha");

    switched(run.home, "zeta", true);
    const again = await setUp(await replaced(run));

    expect(await (await messages(again.opencode, asking(picked))).text()).toContain("served by alpha");
  }, RUN_BOUND);

  it("is no stand-in for another's of that full id, once that one left", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { model: "small" }), providerInstall("beta", "plain", { model: "large" }), providerInstall("zeta", "plain", { model: "large" })]);
    expect(listed((await setUp(run)).opencode)).toContain("zeta:large");
    disable(run.home, "zeta");
    setIn(run.home, "alpha", { model: "zeta:large" });

    const { opencode } = await setUp(await replaced(run));

    await expectRefused(await messages(opencode, asking("zeta:large")), "the provider zeta is switched off, so nothing serves zeta:large");
    switched(run.home, "zeta", true);
    await expectRefused(await messages(opencode, asking("zeta:large")), `zeta does not offer zeta:large any more: no running provider offers zeta:large ${NAMED}`);
    expect(await (await messages(opencode, asking("alpha:zeta:large"))).text()).toContain("served by alpha");
  }, RUN_BOUND);
});

describe("a slot of the user's whose name holds a colon", () => {
  const SLOT = "zeta:large";
  const listed = (opencode: FakeOpencode): unknown[] => opencode.registered().models.map(({ id, name, limit }) => [id, name, limit.context]);
  const answer = async (opencode: FakeOpencode, id = SLOT): Promise<string> => (await messages(opencode, asking(id))).text();
  const OF_SLOT = [SLOT, `${SLOT} (routing.modelMap)`, 32_000];
  const GONE = `the slot ${SLOT} is no more in routing.modelMap, so nothing serves ${SLOT}: put it back, or pick`;

  function opened(others: readonly Install[], modelMap: unknown = { [SLOT]: [{ provider: "beta", model: "small" }] }): Promise<Running> {
    return started([proxyInstall({ routing: { modelMap } }), providerInstall("beta", "plain", { model: "small", context: "32000" }), ...others]);
  }

  it.each<[string, () => Install[]]>([
    ["while nobody else is there", () => []],
    ["while a provider calls its model so", () => [providerInstall("alpha", "plain", { model: SLOT })]],
    ["while the provider is there that it begins with the name of", () => [providerInstall("zeta", "plain", { model: "large" })]],
    ["while two offer the model of that full id", () => [providerInstall("alpha", "plain", { model: "large" }), providerInstall("zeta", "plain", { model: "large" })]],
  ])("is listed by its name and answered by what the user put there %s, and by nobody once it was taken away", async (_when, installs) => {
    const others = installs();
    const run = await opened(others);
    const { opencode } = await setUp(run);
    expect(listed(opencode)).toContainEqual(OF_SLOT);
    expect(await answer(opencode)).toContain("served by beta");

    store(run.home, {});

    const isAlphas = others.some(({ settings }) => settings.model === SLOT);
    await expectRefused(await messages(opencode, asking(SLOT)), `${GONE} ${isAlphas ? `alpha:${SLOT}` : "another model"} with /models`);
    expect(listed(opencode)).toContainEqual(OF_SLOT);
    store(run.home, { [SLOT]: [{ provider: "beta", model: "small" }] });
    expect(await answer(opencode)).toContain("served by beta");
  }, RUN_BOUND);

  it("is listed once the user makes it, and not while nobody offers a model of it, nor is one without a colon", async () => {
    const run = await opened([], { [SLOT]: [{ provider: "beta", model: "gone" }], fast: [{ provider: "beta", model: "small" }] });
    const { opencode } = await setUp(run);
    expect(listed(opencode)).toEqual([["small", "small", 32_000]]);

    store(run.home, { [SLOT]: [{ provider: "beta", model: "small" }] });

    await expect.poll(() => listed(opencode), { timeout: 10_000 }).toContainEqual(OF_SLOT);
  }, RUN_BOUND);

  it("is refused with what is wrong with the map while that cannot be read", async () => {
    const run = await opened([]);
    expect(await answer((await setUp(run)).opencode)).toContain("served by beta");
    store(run.home, { [SLOT]: { provider: "beta", model: "small" } });

    const { opencode } = await setUp(await replaced(run));

    await expectRefused(await messages(opencode, asking(SLOT)), "no request is routed");
  }, RUN_BOUND);
});

describe("the model OpenCode is configured for", () => {
  const SIZES = { context: "1000000", output: "64000" };
  const listed = ({ opencode }: Folder): unknown[] => opencode.registered().models.map(({ id, name, limit }) => [id, name, limit.context]);
  const plain = [MODEL, MODEL, 1_000_000];
  const full = [`alpha:${MODEL}`, `${MODEL} (alpha)`, 1_000_000];

  it("is listed by the id it is configured by while a provider alone offers it, and answered by that one", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES)]);

    const folder = await setUp(run, new FakeOpencode({ providerID: "forebay", modelID: `alpha:${MODEL}` }));

    expect(listed(folder)).toEqual([plain, full]);
    expect(await (await messages(folder.opencode, asking(`alpha:${MODEL}`))).text()).toContain("served by alpha");
  }, RUN_BOUND);

  it("is listed once it is configured while OpenCode runs, and stays listed once another is", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES)]);
    const folder = await setUp(run);
    expect(listed(folder)).toEqual([plain]);

    folder.opencode.configure({ providerID: "forebay", modelID: `alpha:${MODEL}` });
    await expect.poll(() => listed(folder)).toEqual([plain, full]);
    folder.opencode.configure({ providerID: "forebay", modelID: MODEL });
    await waited(500);
    expect(listed(folder)).toEqual([plain, full]);
  }, RUN_BOUND);

  it.each([
    ["another provider's", { providerID: "own", modelID: `alpha:${MODEL}` }],
    ["one nobody offers", { providerID: "forebay", modelID: `gone:${MODEL}` }],
  ])("adds nothing to the list when it is %s", async (_whose, configured) => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES)]);

    expect(listed(await setUp(run, new FakeOpencode(configured)))).toEqual([plain]);
  }, RUN_BOUND);

  it("is listed once where two providers offer it", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", SIZES), providerInstall("beta", "plain", SIZES)]);

    const folder = await setUp(run, new FakeOpencode({ providerID: "forebay", modelID: `alpha:${MODEL}` }));

    expect(listed(folder)).toEqual([full, [`beta:${MODEL}`, `${MODEL} (beta)`, 1_000_000], [MODEL, `${MODEL} (choose a provider)`, 1_000_000]]);
  }, RUN_BOUND);
});

describe("a provider the user switches off while OpenCode runs", () => {
  const REFUSAL = "the provider alpha is switched off, so nothing serves claude-sonnet-4-5: switch it on again in the interface, which opencode-loader opens, or pick another model with /models";
  const text = async (opencode: FakeOpencode, body = MESSAGES): Promise<string> => (await messages(opencode, body)).text();

  it("gets no prompt from that moment on in any folder, nor does the upstream, and serves at once when it is switched on again", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    const other = await setUp(run);
    expect(await text(opencode)).toContain("served by alpha");

    disable(run.home, "alpha");
    await askedForEverything(opencode);
    for (const each of [opencode, other.opencode]) await expectRefused(await messages(each, MESSAGES), REFUSAL);
    expect(await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
    expect(tokensOf(run, "alpha")!.handled).toHaveLength(1);
    expect(upstream.received).toEqual([]);

    switched(run.home, "alpha", true);
    expect(await text(opencode)).toContain("served by alpha");
  }, RUN_BOUND);

  it("is passed over for the next target of an order", async () => {
    const run = await started([proxyInstall(chainOfBoth()), providerInstall("alpha", "plain"), providerInstall("beta", "plain")]);
    const { opencode } = await setUp(run);
    expect(await text(opencode)).toContain("served by alpha");
    disable(run.home, "alpha");
    expect(await text(opencode)).toContain("served by beta");
    switched(run.home, "alpha", true);
    expect(await text(opencode)).toContain("served by alpha");
  }, RUN_BOUND);

  it("is known by its plugin, whatever name it answers to be", async () => {
    const chain = [{ provider: "alias", model: MODEL }, { provider: "beta", model: MODEL }];
    const run = await started([proxyInstall({ routing: { modelMap: { default: chain } } }), providerInstall("alpha", "plain", { answersAs: "alias" }), providerInstall("beta", "plain")]);
    const { opencode } = await setUp(run);
    expect(await text(opencode)).toContain("served by alpha");
    disable(run.home, "alpha");
    expect(await text(opencode)).toContain("served by beta");
    switched(run.home, "alpha", true);
    expect(await text(opencode)).toContain("served by alpha");
  }, RUN_BOUND);

  it("is named in the refusal as the model map names it", async () => {
    const run = await started([proxyInstall(mapped({ default: `alias/${MODEL}` })), providerInstall("alpha", "plain", { answersAs: "alias" })]);
    const { opencode } = await setUp(run);
    expect(await text(opencode)).toContain("served by alpha");
    disable(run.home, "alpha");
    await expectRefused(await messages(opencode, MESSAGES), REFUSAL.replace("alpha", "alias"));
    expect(tokensOf(run, "alpha")!.handled).toHaveLength(1);
  }, RUN_BOUND);

  it("ends an answer that is running as it is", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "hang")]);
    const { opencode } = await setUp(run);
    const running = await messages(opencode, STREAMED_MESSAGES);
    disable(run.home, "alpha");

    await expectRefused(await messages(opencode, STREAMED_MESSAGES), REFUSAL);

    const whole = await running.text();
    expect(whole).toContain("first");
    expect(whole).not.toContain("error");
  }, RUN_BOUND);

  it("is not asked by a request that waited while it was switched off", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { modelsDelay: "1500" })]);
    const { opencode } = await setUp(run);
    membership(run, "alpha").leave();
    membership(run, "alpha").join();

    const waiting = text(opencode);
    await waited(500);
    disable(run.home, "alpha");

    expect(await waiting).toContain("switched off");
    expect(tokensOf(run, "alpha")!.handled).toEqual([]);
  }, RUN_BOUND);

  it("goes on being answered soon by the other provider of its model alone, without a prompt, and by both once it is back", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain")]);
    const { opencode } = await setUp(run);
    const named = (): unknown => opencode.registered().models.find(({ id }) => id === MODEL)?.name;
    disable(run.home, "alpha");
    await vi.waitFor(() => expect(named()).toBe(MODEL), { timeout: 10_000, interval: 100 });

    switched(run.home, "alpha", true);

    await vi.waitFor(() => expect(named()).toBe(`${MODEL} (choose a provider)`), { timeout: 10_000, interval: 100 });
  }, RUN_BOUND);

  it("stays as it was while the settings cannot be read, which the log says once", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    const whole = readFileSync(settingsOf(run.home), "utf8");
    writeFileSync(settingsOf(run.home), whole.slice(0, 20));
    for (const answer of [await text(opencode), await text(opencode)]) expect(answer).toContain("served by alpha");
    writeFileSync(settingsOf(run.home), whole);
    disable(run.home, "alpha");
    await expectRefused(await messages(opencode, MESSAGES), REFUSAL);
    writeFileSync(settingsOf(run.home), "");
    for (let asked = 0; asked < 2; asked += 1) await expectRefused(await messages(opencode, MESSAGES), REFUSAL);
    await run.host.stop();
    expect(loggedIn(run.home).match(/so every provider stays switched on or off as it was/g)).toHaveLength(2);
  }, RUN_BOUND);
});

describe("the model map the user changes while OpenCode runs", () => {
  const SMALL = "beta-small";
  const BETA = { provider: "beta", model: SMALL };
  const ALPHA = { provider: "alpha", model: MODEL };
  const text = async (opencode: FakeOpencode, body = MESSAGES): Promise<string> => (await messages(opencode, body)).text();

  async function both(chain: object[], alpha = "plain"): Promise<{ run: Running; opencode: FakeOpencode }> {
    const run = await started([proxyInstall({ routing: { modelMap: { [MODEL]: chain } } }), providerInstall("alpha", alpha, { context: "1000000", output: "64000" }), providerInstall("beta", "plain", { model: SMALL, context: "32000", output: "8000" })]);
    return { run, opencode: (await setUp(run)).opencode };
  }

  function limitOf(opencode: FakeOpencode): unknown {
    return opencode.registered().models.find(({ id }) => id === MODEL)?.limit;
  }

  it("counts from the next prompt in every folder, and takes the next target from one that runs", async () => {
    const { run, opencode } = await both([ALPHA, BETA], "hang-handle");
    const other = await setUp(run);
    const running = text(opencode);
    await vi.waitFor(() => expect(tokensOf(run, "alpha")!.handled).toHaveLength(1));
    store(run.home, { [MODEL]: [BETA] });
    for (const each of [opencode, other.opencode]) expect(await text(each)).toContain("served by beta");
    store(run.home, { [MODEL]: [ALPHA] });
    tokensOf(run, "alpha")!.turn("503");

    expect(JSON.parse(await running).error.message).toContain("no chain entry could serve the request");
    expect(tokensOf(run, "beta")!.handled).toHaveLength(2);
  }, RUN_BOUND);

  it("shows in the list without a restart, as the smallest size of what it names", async () => {
    const { run, opencode } = await both([ALPHA]);
    expect(limitOf(opencode)).toEqual({ context: 1_000_000, output: 64_000 });
    store(run.home, { [MODEL]: [ALPHA, BETA] });
    await vi.waitFor(() => expect(limitOf(opencode)).toEqual({ context: 32_000, output: 8_000 }), { timeout: 10_000, interval: 100 });
    disable(run.home, "beta");
    await expect.poll(async () => (await messages(opencode, asking("beta-small"))).status, { timeout: 10_000, interval: 100 }).toBe(503);
    expect(limitOf(opencode)).toEqual({ context: 32_000, output: 8_000 });
    store(run.home, { [MODEL]: [ALPHA] });
    await vi.waitFor(() => expect(limitOf(opencode)).toEqual({ context: 1_000_000, output: 64_000 }), { timeout: 10_000, interval: 100 });
  }, RUN_BOUND);

  it("stays as it was while its file cannot be read or holds no map, which the log says once", async () => {
    const { run, opencode } = await both([BETA]);
    const file = run.home.installs.find(({ id }) => id === "opencode-proxy")!.settings_file;
    const whole = readFileSync(file, "utf8");
    for (const content of [whole.slice(0, 30), ""]) {
      writeFileSync(file, content);
      for (let asked = 0; asked < 2; asked += 1) expect(await text(opencode)).toContain("served by beta");
    }
    writeFileSync(file, whole);
    store(run.home, { [MODEL]: "beta" });
    expect(await text(opencode)).toContain("served by beta");
    store(run.home, { [MODEL]: [ALPHA] });
    expect(await text(opencode)).toContain("served by alpha");
    await run.host.stop();
    expect(loggedIn(run.home).match(/the changed model map could not be derived/g)).toHaveLength(1);
    expect(loggedIn(run.home)).toContain("so the models stay chosen as they were");
  }, RUN_BOUND);
});

describe("a provider that cannot serve its model", () => {
  /** A model of the same provider whose id holds the slot's name, as another vendor's behind one plugin does. */
  const OTHER_VENDORS = "home/my-sonnet";
  const GONE = `${MODEL} is chosen, but alpha does not offer it: pick another model with /models, then send the prompt again`;
  const ask = async (run: Running): Promise<Response> => messages((await setUp(run)).opencode, MESSAGES);

  it.each(["401", "402", "403", "410", "502", "503", "504", "529"])("leaves the prompt to the next target at a %s", async (status) => {
    const run = await started([proxyInstall(chainOfBoth()), providerInstall("alpha", status), providerInstall("beta", "plain")]);
    expect(await (await ask(run)).text()).toContain("served by beta");
  }, RUN_BOUND);

  it.each(["401", "403"])("ends with a refusal OpenCode does not repeat at a %s with no target left", async (status) => {
    const run = await started([proxyInstall(mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", status)]);
    await expectRefused(await ask(run), status === "401" ? "so its key is refused" : "alpha refused the request");
  }, RUN_BOUND);

  it("gets no prompt for a chosen model that went, whatever else it offers, and is asked for its models anew", async () => {
    const run = await started([proxyInstall(mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    tokensOf(run, "alpha")!.offer([OTHER_VENDORS]);
    await expectRefused(await messages(opencode, MESSAGES), GONE);
    await expectRefused(await messages(opencode, MESSAGES), GONE);
    expect(opencode.registered().models.map(({ id }) => id)).toEqual([MODEL, OTHER_VENDORS]);
    expect(tokensOf(run, "alpha")!.handledModels.filter((model) => model !== MODEL)).toEqual([]);
  }, RUN_BOUND);

  it("gets no prompt for a model of another plugin of its name that has not answered, which is asked once it did", async () => {
    const chosen = { routing: { modelMap: { [MODEL]: [{ provider: "alpha", model: "zeta-large" }] } } };
    const run = await started([proxyInstall(chosen), providerInstall("alpha", "plain"), providerInstall("zeta", "plain", { answersAs: "alpha", model: "zeta-large", modelsDelay: "6000" })]);
    const { opencode } = await setUp(run);
    const refused = await messages(opencode, MESSAGES);
    expect([refused.status, await refused.text()]).toEqual([503, expect.stringContaining("a provider has not answered yet which models it serves")]);
    await waited(6_500);
    expect(await (await messages(opencode, MESSAGES)).text()).toContain("served by zeta");
    expect(["alpha", "zeta"].map((id) => tokensOf(run, id)!.handledModels)).toEqual([[], ["zeta-large"]]);
  }, RUN_BOUND);

  it("answers for the model picked in OpenCode, not the one chosen for a part of its name", async () => {
    const chosen = { routing: { modelMap: { sonnet: [{ provider: "beta", model: "small" }], default: [{ provider: "beta", model: "small" }] } } };
    const run = await started([proxyInstall(chosen), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "small" })]);
    const { opencode } = await setUp(run);
    expect(await (await messages(opencode, MESSAGES)).text()).toContain("served by alpha");
    tokensOf(run, "alpha")!.offer([OTHER_VENDORS]);
    await expectRefused(await messages(opencode, MESSAGES), GONE);
    await expectRefused(await messages(opencode, MESSAGES), `no running provider offers ${MODEL}: pick another model with /models`);
    expect(tokensOf(run, "beta")!.handled).toEqual([]);
  }, RUN_BOUND);

  it("is asked once for a prompt, whatever comes after it", async () => {
    const run = await started([proxyInstall(chainOfBoth()), providerInstall("alpha", "504"), providerInstall("beta", "410")]);
    expect((await ask(run)).status).toBe(410);
    expect(["alpha", "beta"].map((id) => tokensOf(run, id)!.handled.length)).toEqual([1, 1]);
  }, RUN_BOUND);
});

describe("a provider with several accounts", () => {
  const asked = async (accounts: string, settings: Record<string, unknown> = {}, body = MESSAGES): Promise<{ run: Running; answer: Response }> => {
    const run = await started([proxyInstall(mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain", { accounts, ...settings })]);
    return { run, answer: await messages((await setUp(run)).opencode, body) };
  };

  it.each(["rate-limited", "401", "402", "403"])("has the next one answer the same request when one answers %s", async (mode) => {
    const { run, answer } = await asked(`one=${mode},two=${mode},three=stream`, {}, STREAMED_MESSAGES);
    const text = await answer.text();
    expect(answer.status, text).toBe(200);
    expect(text.match(/streamed by [^"]*/g)).toEqual(["streamed by alpha on three"]);
    expect(tokensOf(run, "alpha")!.handledAccounts).toEqual([null, "two", "three"]);
  }, RUN_BOUND);

  it("is waited for once when its limit ends within seconds, and asked on the same account", async () => {
    const { run, answer } = await asked("one=briefly-limited,two=plain");
    expect(await answer.text()).toContain("served by alpha on one");
    expect(tokensOf(run, "alpha")!.handledAccounts).toEqual([null, "one"]);
  }, RUN_BOUND);

  it.each([
    ["is limited", "rate-limited", 429, "rate_limit_error"],
    ["has its key refused", "401", 503, "so its key is refused"],
    ["is refused the request", "403", 503, "alpha refused the request"],
  ])("ends with an answer when the last of them %s", async (_how, mode, status, why) => {
    const { answer } = await asked(`one=${mode},two=${mode}`);
    expect([answer.status, await answer.text()]).toEqual([status, expect.stringContaining(why)]);
  }, RUN_BOUND);

  it("ends with the answer of the one that failed when it cannot tell its accounts", async () => {
    const run = await started([proxyInstall(mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "accounts-unreadable", { accounts: "one=rate-limited,two=plain" })]);
    const answer = await messages((await setUp(run)).opencode, MESSAGES);
    expect(answer.status, await answer.text()).toBe(429);
    await run.host.stop();
    expect(loggedIn(run.home)).toContain("alpha could not list its accounts: alpha cannot read its accounts");
  }, RUN_BOUND);

  it("is not asked again once OpenCode interrupted the wait for it", async () => {
    const run = await started([proxyInstall(mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain", { accounts: "one=briefly-limited" })]);
    const { opencode } = await setUp(run);
    const answer = messages(opencode, MESSAGES);
    answer.catch(() => undefined);
    await expect.poll(() => tokensOf(run, "alpha")?.handled.length, { timeout: 5_000 }).toBe(1);
    await waited(200);
    opencode.tell("session.execution.interrupted", Date.now());
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await waited(2_000);
    expect(tokensOf(run, "alpha")!.handled).toHaveLength(1);
  }, RUN_BOUND);
});

describe("a model the user gave to their own login, which only another application can use", () => {
  const OWN = { ownLogin: true };
  const ALPHA = { provider: "alpha", model: MODEL };
  const mapOf = (...chain: object[]): Record<string, unknown> => ({ routing: { modelMap: { [MODEL]: chain } } });
  const REASON = `${MODEL} goes to your own login, but this`;

  it.each([
    ["with a provider that offers it", () => [providerInstall("alpha", "plain")]],
    ["with no provider at all", () => []],
  ])("is refused with that reason when nothing else is chosen, %s", async (_, providers) => {
    const run = await started([proxyInstall(mapOf(OWN)), ...providers()]);
    const { opencode } = await setUp(run);

    await expectRefused(await messages(opencode, MESSAGES), REASON);
    await askedForEverything(opencode);

    expect(upstream.received).toEqual([]);
    expect(tokensOf(run, "alpha")?.handled ?? []).toEqual([]);
    expect(await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
  }, RUN_BOUND);

  it("goes to the next target", async () => {
    const run = await started([proxyInstall(mapOf(OWN, ALPHA)), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);

    expect(await (await messages(opencode, MESSAGES)).text()).toContain("served by alpha");
    await askedForEverything(opencode);

    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("leaves a provider's own model to that provider when only the default goes there", async () => {
    const run = await started([proxyInstall({ routing: { modelMap: { default: [OWN] } } }), providerInstall("alpha", "plain", { model: "small" })]);
    const { opencode } = await setUp(run);

    expect(await (await messages(opencode, asking("small"))).text()).toContain("served by alpha");
    await expectRefused(await messages(opencode, MESSAGES), `no running provider offers ${MODEL}: pick another model with /models`);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("ends with the limit of the target before it", async () => {
    const run = await started([proxyInstall(mapOf(ALPHA, OWN)), providerInstall("alpha", "rate-limited")]);
    const { opencode } = await setUp(run);

    const answer = await messages(opencode, MESSAGES);
    const body = await answer.text();

    expect(answer.status, body).toBe(429);
    expect(JSON.parse(body).error.message).toContain("You've hit your usage limit");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);
});

describe("an answer of the upstream", () => {
  /** The proxy alone, which sends every request upstream. */
  async function bare(settings: Record<string, unknown> = {}): Promise<FakeOpencode> {
    return (await setUp(await started([proxyInstall(settings)]))).opencode;
  }

  function asked(opencode: FakeOpencode, method = "GET"): Promise<Response> {
    return opencode.send("/organizations/usage", { method });
  }

  it("is handed on with every repeat of a name, each byte of a value and its body as it was sent", async () => {
    const opencode = await bare();
    const body = gzipSync("compressed all the same");
    upstream.answersWith((response) => {
      response.writeHead(200, { "set-cookie": ["a=1", "b=2"], "x-name": Buffer.from("zo\u00eb", "utf8").toString("latin1"), "content-encoding": "gzip", "content-length": String(body.length) });
      response.end(body);
    });

    const answer = await asked(opencode);

    expect(answer.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(Buffer.from(answer.headers.get("x-name")!, "latin1").toString("utf8")).toBe("zo\u00eb");
    expect([answer.headers.get("content-encoding"), answer.headers.get("content-length")]).toEqual(["gzip", String(body.length)]);
    expect(Buffer.from(await answer.arrayBuffer())).toEqual(body);
  }, RUN_BOUND);

  it("is handed on when it is a redirect, which nobody follows", async () => {
    const opencode = await bare();
    upstream.answersWith((response) => {
      response.writeHead(307, { location: "/elsewhere" });
      response.end();
    });

    const answer = await asked(opencode);

    expect([answer.status, answer.headers.get("location")]).toEqual([307, "/elsewhere"]);
    expect(upstream.received).toHaveLength(1);
  }, RUN_BOUND);

  it.each([
    ["GET", 204],
    ["GET", 304],
    ["DELETE", 204],
    ["HEAD", 200],
  ])("is handed on without a body to a %s answered with %i", async (method, status) => {
    const opencode = await bare();
    upstream.answersWith((response) => {
      response.writeHead(status, { "x-upstream": "bodiless" });
      response.end();
    });

    const answer = await asked(opencode, method);

    expect([answer.status, answer.headers.get("x-upstream"), answer.body]).toEqual([status, "bodiless", null]);
  }, RUN_BOUND);

  it("may be waited for by forty requests at once while a file is read and another is answered", async () => {
    const opencode = await bare();
    const silent: ServerResponse[] = [];
    upstream.answersWith((response, { url }) => {
      if (url.endsWith("/quick")) response.end("quick");
      else silent.push(response);
    });
    const waiting = Array.from({ length: 40 }, () => asked(opencode));
    try {
      await vi.waitFor(() => expect(silent).toHaveLength(40), { timeout: 10_000, interval: 100 });
      const begun = Date.now();
      await readFile(join(REPOSITORY, "plugin.json"));
      expect(await (await opencode.send("/quick", { method: "GET" })).text()).toBe("quick");
      expect(Date.now() - begun).toBeLessThan(2_000);
    } finally {
      upstream.answersWith((response) => void response.end());
      for (const response of silent) response.end();
      for (const answer of await Promise.all(waiting)) await answer.text();
    }
  }, RUN_BOUND);

  it("is ended at the upstream once its reader goes away", async () => {
    const opencode = await bare();
    const ended = new Promise<void>((resolve) => {
      upstream.answersWith((response) => {
        response.once("close", () => resolve());
        response.writeHead(200).write("begun");
      });
    });

    await (await asked(opencode)).body!.cancel();

    await ended;
  }, RUN_BOUND);

  it("is broken off for its reader when it breaks off", async () => {
    const opencode = await bare();
    upstream.answersWith((response) => {
      response.writeHead(200, { "content-length": "100" });
      response.write("begun", () => response.destroy());
    });

    await expect(asked(opencode).then((answer) => answer.text())).rejects.toThrow();
  }, RUN_BOUND);

  it("names no login in the answer when it cannot be reached", async () => {
    const opencode = await bare();
    upstream.answersWith((response) => response.destroy());

    const answer = await opencode.send("/organizations/usage", { method: "GET", headers: { "x-api-key": "the-users-own" } });

    expect(answer.status).toBe(502);
    expect(await answer.text()).not.toContain("the-users-own");
    expect(upstream.received[0]?.headers["x-api-key"]).toBe("the-users-own");
  }, RUN_BOUND);

  it("is asked for through the proxy the environment names", async () => {
    const tunnels: string[] = [];
    const proxy = createServer().on("connect", (request, socket) => {
      tunnels.push(request.url!);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    vi.stubEnv("HTTPS_PROXY", address);
    vi.stubEnv("NO_PROXY", "");
    try {
      const opencode = await bare({ upstream: "https://upstream.invalid" });

      const answer = await asked(opencode);
      expect(answer.status).toBe(502);
      expect(await answer.text()).toContain(`the proxy ${address}, named in the variable HTTPS_PROXY, refused`);
      expect(tunnels).toEqual(["upstream.invalid:443"]);
    } finally {
      vi.unstubAllEnvs();
      await new Promise((resolve) => proxy.close(resolve));
    }
  }, RUN_BOUND);
});

describe("what the proxy sends upstream", () => {
  it.each([
    ["nothing", {}],
    ["only sonnet", mapped({ sonnet: `alpha/${MODEL}` })],
    ["only the default", mapped({ default: `alpha/${MODEL}` })],
  ])("is no model once its provider is gone, with %s mapped", async (_what, settings) => {
    const run = await started([proxyInstall(settings), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    const served = await messages(opencode, MESSAGES);

    membership(run, "alpha").leave();

    expect(await served.text()).toContain("served by alpha");
    await expectEveryModelRefused(opencode, "the provider alpha is not running, so nothing serves");
    await expectRefused(await messages(opencode, STREAMED_MESSAGES), "the provider alpha is not running");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no model of a provider that joined and left between two requests", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { joinsLater: "yes" })]);
    const { opencode } = await setUp(run);
    const before = await messages(opencode, MESSAGES);

    membership(run, "alpha").join();
    membership(run, "alpha").leave();

    await expectRefused(before, "is not there yet");
    await expectEveryModelRefused(opencode, "is not running, so nothing serves");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no model of a provider that came and went before any project folder was set up", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);

    membership(run, "alpha").leave();

    const { opencode } = await setUp(run);
    await expectEveryModelRefused(opencode, "is not running, so nothing serves");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no model mapped to a provider that was never installed, which the log says once", async () => {
    const run = await started([proxyInstall(mapped({ sonnet: "alpha/m" }))]);
    const { opencode } = await setUp(run);

    await expectEveryModelRefused(opencode, "the provider alpha is not running, so nothing serves");
    await run.host.stop();

    expect(upstream.received).toHaveLength(0);
    expect(loggedIn(run.home).split("no provider is running").length - 1).toBe(1);
  }, RUN_BOUND);

  it("is no model of a provider whose models are refused, which is the user's to end after ten seconds", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "models-refused")]);
    const { opencode } = await setUp(run);

    await expectRefused(await messages(opencode, MESSAGES), "a provider has not answered yet");
    await waited(10_000);
    await expectEveryModelRefused(opencode, "a provider has not answered which models it serves");

    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is nothing while the stored map cannot be read", async () => {
    const stored = (home: Home): void => {
      const file = home.installs.find(({ id }) => id === "opencode-proxy")!.settings_file;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ routing: { modelMap: { sonnet: { provider: "alpha", model: MODEL } } } }));
    };
    const { opencode } = await setUp(await started([proxyInstall()], stored));

    await expectRefused(await messages(opencode, MESSAGES), "no request is routed");
    await expectRefused(await posted(opencode, "/messages/count_tokens", MESSAGES), "no request is routed");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no prompt sent to another path, and a count of tokens is estimated here", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    const { opencode } = await setUp(run);
    const refused = ["/messages/batches", "/complete", "/files"];

    const count = await posted(opencode, "/messages/count_tokens?beta=true", MESSAGES);
    for (const path of ["/messages/", "/%6dessages"]) expect(await (await posted(opencode, path, MESSAGES)).text(), path).toContain("served by alpha");
    for (const path of refused) expect((await posted(opencode, path, MESSAGES)).status, path).toBe(400);
    membership(run, "alpha").leave();
    await expectRefused(await posted(opencode, "/messages/count_tokens", MESSAGES), "the provider alpha is not running");
    for (const path of refused) expect((await posted(opencode, path, MESSAGES)).status, path).toBe(400);
    await run.host.stop();

    expect(count.status).toBe(200);
    expect(((await count.json()) as { input_tokens: number }).input_tokens).toBeGreaterThan(8);
    expect(loggedIn(run.home)).toContain(`the tokens of a request for ${MODEL} are estimated here`);
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no reason to wait for a provider that has not answered when the id names another", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model", modelsDelay: "1500" })]);
    const { opencode } = await setUp(run);
    membership(run, "beta").leave();
    membership(run, "beta").join();

    const begun = Date.now();
    const served = await messages(opencode, asking(`alpha:${MODEL}`));
    const took = Date.now() - begun;

    expect(await served.text()).toContain("served by alpha");
    expect(took).toBeLessThan(1_000);
  }, RUN_BOUND);

  it("stays with the provider that served it until the user switches that one off, whose going the log tells once", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain"), providerInstall("beta", "plain")]);
    membership(run, "beta").leave();
    const { opencode } = await setUp(run);

    const first = await (await messages(opencode, MESSAGES)).text();
    membership(run, "alpha").leave();
    membership(run, "beta").join();
    await expectRefused(await messages(opencode, MESSAGES), `it served ${MODEL} last, so nothing was sent to beta, which offers it too: `);
    disable(run.home, "alpha");
    const later = [await (await messages(opencode, MESSAGES)).text(), await (await messages(opencode, MESSAGES)).text()];
    await run.host.stop();

    expect(first).toContain("served by alpha");
    for (const answer of later) expect(answer).toContain("served by beta");
    expect(loggedIn(run.home).split(`beta serves ${MODEL}, which alpha served before`).length - 1).toBe(1);
  }, RUN_BOUND);

  it("is a listing of models, a lookup and a body the proxy cannot read from a session with no provider and nothing mapped alone", async () => {
    const unreadable = JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "a\u0000b" }] });
    const asked = [["GET", "/models?limit=1000"], ["GET", `/models/${MODEL}`], ["POST", "/messages"], ["POST", "/messages/count_tokens"]] as const;
    const send = (opencode: FakeOpencode, [method, path]: (typeof asked)[number]): Promise<Response> => (method === "GET" ? opencode.send(path, { method }) : posted(opencode, path, unreadable));

    const bare = await setUp(await started([proxyInstall()]));
    for (const what of asked) expect((await send(bare.opencode, what)).headers.get("x-upstream"), what[1]).toBe("fake");
    const here: number[] = [];
    for (const installs of [[proxyInstall(), providerInstall("alpha", "plain")], [proxyInstall(mapped({ sonnet: `alpha/${MODEL}` }))]]) {
      const { opencode } = await setUp(await started(installs));
      for (const what of asked) here.push((await send(opencode, what)).status);
    }

    expect(upstream.received.map(({ url }) => url)).toEqual(asked.map(([, path]) => `/v1${path}`));
    expect(upstream.received[2]?.body).toBe(unreadable);
    expect(here).toEqual([200, 200, 400, 400, 200, 404, 400, 400]);
  }, RUN_BOUND);

  it("is no body on another method and no text in a query", async () => {
    const { opencode } = await setUp(await started([proxyInstall(), providerInstall("alpha", "plain")]));
    const headers = { "x-api-key": placeholderAuthorization() };

    const deleted = await opencode.send("/messages", { method: "DELETE", headers, body: MESSAGES });
    const queried = await opencode.send("/messages?prompt=hi", { method: "GET", headers });

    expect([deleted.status, queried.status]).toEqual([400, 400]);
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is told to the loader's entry as a session that sends prompts there, which only one with no provider and nothing mapped is", async () => {
    const isBare = (run: Running): Promise<boolean> => run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare();
    const left = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    membership(left, "alpha").leave();

    expect(await isBare(await started([proxyInstall()]))).toBe(true);
    expect(await isBare(left)).toBe(false);
    expect(await isBare(await started([proxyInstall(mapped({ sonnet: "alpha/m" }))]))).toBe(false);
    expect(await isBare(await started([proxyInstall(), providerInstall("alpha", "models-refused")]))).toBe(false);
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is nothing while a provider of the session is not there yet, which each 503 names and OpenCode repeats", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain", { joinsLater: "yes" })]);
    const { opencode } = await setUp(run);
    await askedForEverything(opencode);
    await expectRefused(await messages(opencode, MESSAGES), "the provider alpha is not there yet, as the typescript layer serves");
    expect(await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing after a provider of the session could not start, whose 503 says why and is not repeated", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "fails-to-start")]);
    const { opencode } = await setUp(run);
    await askedForEverything(opencode);
    const refused = await (await messages(opencode, MESSAGES)).text();
    await expectRefused(await messages(opencode, MESSAGES), "is not running, as");
    expect(refused).toMatch(/the provider alpha is not running, as .*alpha has no key/);
    expect(await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing after a provider was disabled and the host replaced in the same process", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")]);
    disable(run.home, "alpha");
    const next = await replaced(run);
    const { opencode } = await setUp(next);
    await askedForEverything(opencode);
    await expectRefused(await messages(opencode, MESSAGES), `the provider alpha is switched off, so nothing serves ${MODEL}`);
    expect(await next.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing while it cannot be told what a plugin of the session provides", async () => {
    const run = await started([proxyInstall(), providerInstall("alpha", "plain")], withoutAlphasBundle);
    const { opencode } = await setUp(run);
    await askedForEverything(opencode);
    await expectRefused(await messages(opencode, MESSAGES), "it cannot be told which providers this session has");
    expect(await run.host.service<OpencodePlugin>("opencode-proxy", SERVICE)!.isBare()).toBe(false);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is every path as it came in a session with no provider and nothing mapped", async () => {
    const { opencode } = await setUp(await started([proxyInstall()]));
    const paths = ["/messages", "/messages/count_tokens", "/messages/batches", "/complete"];

    for (const path of paths) expect((await posted(opencode, path, MESSAGES)).headers.get("x-upstream"), path).toBe("fake");

    expect(upstream.received.map(({ url, body }) => [url, body])).toEqual(paths.map((path) => [`/v1${path}`, MESSAGES]));
  }, RUN_BOUND);

  it.each([
    ["of 0 bytes", "", false],
    ["of 1 byte", "x", false],
    ["of 3 MiB", "x".repeat(3 * 1024 * 1024), false],
    ["of 3 MiB that came in chunks", "x".repeat(3 * 1024 * 1024), true],
  ])("is a body %s with its own length and the login beside it", async (_size, body, isStreamed) => {
    const { opencode } = await setUp(await started([proxyInstall()]));
    const login = { authorization: "Bearer the-users-own", cookie: "a=b; c=d", "x-api-key": "the-users-key" };
    const init = (): RequestInit => (isStreamed ? { body: new Blob([body]).stream(), duplex: "half" } as RequestInit : { body });

    for (const method of ["POST", "PATCH", "DELETE"]) expect((await opencode.send("/messages", { method, headers: login, ...init() })).status).toBe(200);

    expect(upstream.received.map(({ body: arrived }) => arrived === body)).toEqual([true, true, true]);
    for (const { headers } of upstream.received) {
      expect(headers).toMatchObject({ ...login, host: new URL(upstream.url).host });
      expect([headers["content-length"], headers["transfer-encoding"]]).toEqual([String(body.length), undefined]);
    }
  }, RUN_BOUND);

  it("goes to an address whose path holds a blank as `%20`", async () => {
    const { opencode } = await setUp(await started([proxyInstall({ upstream: `${upstream.url}/a b/\u00e9` })]));

    expect((await messages(opencode, MESSAGES)).headers.get("x-upstream")).toBe("fake");

    expect(upstream.received.map(({ url }) => url)).toEqual(["/a%20b/%C3%A9/v1/messages"]);
  }, RUN_BOUND);

  it("says how a host in its own letters is written, when a setting names one", async () => {
    const { opencode } = await setUp(await started([proxyInstall({ upstream: "https://b\u00fccher.invalid" })]));

    const answer = await messages(opencode, MESSAGES);

    expect(answer.status).toBe(502);
    expect(await answer.text()).toContain("if https://xn--bcher-kva.invalid:443 is the server a setting names, write its host there in that form");
  }, RUN_BOUND);

  it("never repeats a login an upstream holds, which it refuses", async () => {
    const { opencode } = await setUp(await started([proxyInstall({ upstream: "http://someone:hidden@upstream.invalid" })]));

    const answer = await messages(opencode, MESSAGES);
    const text = await answer.text();

    expect(answer.status).toBe(500);
    expect(text).toContain("the setting upstream holds no absolute http or https URL without a login");
    expect(text).not.toMatch(/someone|hidden/);
  }, RUN_BOUND);

  it("is a DELETE without a body and a length", async () => {
    const { opencode } = await setUp(await started([proxyInstall()]));

    expect((await opencode.send("/messages", { method: "DELETE" })).status).toBe(200);

    expect(upstream.received.map(({ body, headers }) => [body, headers["content-length"], headers["transfer-encoding"]])).toEqual([["", undefined, undefined]]);
  }, RUN_BOUND);

  it("is a GET and a HEAD without a body and a length", async () => {
    const { opencode } = await setUp(await started([proxyInstall()]));

    for (const method of ["GET", "HEAD"]) expect((await opencode.send("/models", { method, headers: { "content-length": "3" } })).status).toBe(200);

    expect(upstream.received.map(({ body, headers }) => [body, headers["content-length"], headers["transfer-encoding"]])).toEqual([["", undefined, undefined], ["", undefined, undefined]]);
  }, RUN_BOUND);

  it("names no login in the answer and the log when it cannot be reached", async () => {
    const gone = await fakeUpstream();
    await gone.close();
    const run = await started([proxyInstall({ upstream: gone.url })]);
    const { opencode } = await setUp(run);

    const answer = await opencode.send("/messages", { method: "POST", headers: { authorization: "Bearer the-users-own", cookie: "the-users-own", "x-api-key": "the-users-own" }, body: MESSAGES });

    expect(answer.status).toBe(502);
    expect(JSON.stringify([...answer.headers]) + (await answer.text()) + loggedIn(run.home)).not.toContain("the-users-own");
  }, RUN_BOUND);
});
