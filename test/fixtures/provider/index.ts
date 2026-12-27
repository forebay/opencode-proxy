import { appendFileSync, existsSync } from "node:fs";
import { offer, withdraw } from "../withdrawn.js";

interface SettingAnswer {
  readonly value: { readonly kind: number; readonly text: string | null };
}

interface Config {
  get(input: { readonly key: string }): Promise<SettingAnswer | symbol>;
}

interface Context {
  service(id: string): unknown;
  capability(id: string): unknown;
  provide(capability: unknown, implementation: object): void;
  readonly services: { get(service: unknown): unknown; register(service: unknown, object: object): unknown };
}

/** A stream the test provider answers: its events, how it ends, how long its last `next` waits, and whether one runs. */
interface Stream {
  readonly events: object[];
  readonly failure: string | undefined;
  readonly hangMilliseconds: number;
  /** An endless stream repeats its last event after each wait, so only a release ends it. */
  readonly endless: boolean;
  /** How long each `next` waits before the event it answers. */
  readonly pace?: number;
  reading: boolean;
  /** Settles once `cancel` named the call the stream answers, which makes a waiting `next` fail. */
  cancelled?: Promise<void>;
}

/** What the test reads of the provider through the service it registers. */
interface Probe {
  /** Has the host offer the provider, when `joinsLater` kept it back, and stop offering it, as one that died. */
  join(): void;
  leave(): void;
  /** Has the provider answer in another mode from now on. */
  turn(mode: string): void;
  /** Has it offer these models alone from now on, any other gone. */
  offer(models: readonly string[]): void;
  released: number;
  releasedWhileReading: number;
  asks: number;
  /** The token of every `handle` call, in the order they came. */
  readonly handled: bigint[];
  readonly handledModels: string[];
  /** The conversation the last call carried, as JSON. */
  lastMessages?: string;
  /** The account each call was to be served on, null for one that left the pick to the provider. */
  readonly handledAccounts: (string | null)[];
  /** The `max_tokens` every `handle` call carried, null for none. */
  readonly handledMaxTokens: (bigint | number | null)[];
  /** The token of every `cancel` call that named a call still running. */
  readonly cancelled: bigint[];
}

interface HandleInput {
  readonly argument: {
    readonly request: { model: string; messages?: unknown; has_tools?: number; stream?: number; has_max_tokens?: number; max_tokens?: bigint | number };
    readonly headers: readonly { readonly name: string }[];
    readonly token: bigint;
    readonly account?: string | null;
  };
}

const TEXT = 1;
const RESPONSE = 1;
const FAILURE = 2;
const STREAM = 3;
const EVENT = 1;
const END = 2;
const STREAM_FAILED = 3;
const THROWN = 4;
const HANG_HANDLE_BOUND = 10_000;
const LATE_HANDLE = 5_000;
/** What ends the template OpenCode asks a summary of a conversation in, and the heading it takes one by. */
const SUMMARY_TEMPLATE_END = "</template>";
const SUMMARY_HEADING = "## Objective";
const TOOL_CALL = "toolu_test";

/** One of the provider's accounts, answering in a mode of its own. */
interface Account {
  readonly id: string;
  readonly mode: string;
}

function accountsIn(setting: string | undefined): Account[] {
  return (setting ?? "").split(",").filter(Boolean).map((one) => ({ id: one.split("=")[0]!, mode: one.split("=")[1]! }));
}

async function optionalText(config: Config, key: string): Promise<string | undefined> {
  const answer = await config.get({ key });
  return typeof answer === "symbol" || answer.value.kind !== TEXT || answer.value.text === null ? undefined : answer.value.text;
}

async function text(config: Config, key: string): Promise<string> {
  const value = await optionalText(config, key);
  if (value === undefined) throw new Error(`the test provider's setting ${key} holds no text`);
  return value;
}

function waited(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function streamed(model: string, text: string): object[] {
  return [
    { kind: 1, id: "msg_test", model, role: "assistant" },
    { kind: 2, index: 0, block_kind: 1 },
    { kind: 3, index: 0, text },
    { kind: 7, index: 0 },
    { kind: 8, stop_reason: "end_turn" },
    { kind: 9 },
  ];
}

/** An answer that thinks without a signature, as of a model that signs nothing. */
function thought(model: string, text: string): object[] {
  const [start, , , , ...end] = streamed(model, text);
  return [
    start!,
    { kind: 2, index: 0, block_kind: 5 },
    { kind: 4, index: 0, text: "let me see" },
    { kind: 7, index: 0 },
    { kind: 2, index: 1, block_kind: 1 },
    { kind: 3, index: 1, text },
    { kind: 7, index: 1 },
    ...end,
  ];
}

/** A reply of ten words, whose last tells that it came whole. */
function paced(model: string): object[] {
  const [start, block, , ...end] = streamed(model, "");
  const words = [..."123456789".split(""), "whole"].map((word) => ({ kind: 3, index: 0, text: `${word} ` }));
  return [start!, block!, ...words, ...end];
}

function stream(events: object[], failure: string | undefined, hangMilliseconds = 0, endless = false): object {
  return { kind: STREAM, stream: { events, failure, hangMilliseconds, endless, reading: false } satisfies Stream };
}

/** The streamed answer telling that the request took this many tokens, none for an answer that tells nothing. */
function used(answer: object, tokens: number): object {
  const { stream } = answer as { readonly stream?: Stream };
  if (stream === undefined || !(tokens > 0)) return answer;
  const usage = { has_input_tokens: 1, input_tokens: tokens, has_output_tokens: 1, output_tokens: 1 };
  const events = stream.events.map((event) => ([1, 8].includes((event as { kind: number }).kind) ? { ...event, usage } : event));
  return { ...answer, stream: { ...stream, events } };
}

function jsonOf(value: unknown): string {
  return JSON.stringify(value, (_key, member: unknown) => (typeof member === "bigint" ? Number(member) : member));
}

/** A turn that thinks and then calls OpenCode's `read` tool for `path`. */
function toolCall(model: string, path: string): object[] {
  return [
    { kind: 1, id: "msg_test", model, role: "assistant" },
    { kind: 2, index: 0, block_kind: 5 },
    { kind: 4, index: 0, text: "I have to read it" },
    { kind: 5, index: 0, signature: "c2lnbmVk" },
    { kind: 7, index: 0 },
    { kind: 2, index: 1, block_kind: 3, tool_use_id: TOOL_CALL, tool_name: "read" },
    { kind: 6, index: 1, partial_json: JSON.stringify({ path }) },
    { kind: 7, index: 1 },
    { kind: 8, stop_reason: "tool_use" },
    { kind: 9 },
  ];
}

function handled(mode: string, name: string, request: { model: string; stream?: number }): object {
  if (mode === "as-asked" && request.stream === 1) return stream(streamed(request.model, `served by ${name}`), undefined);
  if (mode === "plain" || mode === "as-asked") {
    return { kind: RESPONSE, response: { id: "msg_test", model: request.model, stop_reason: "end_turn", content: [{ kind: 1, text: `served by ${name}` }] } };
  }
  if (mode === "rate-limited") {
    const headers = [
      { name: "content-type", value: "application/json" },
      { name: "retry-after", value: "120" },
      { name: "x-upstream", value: name },
    ];
    return { kind: FAILURE, failure: { status: 429, headers, body: `{"limited":"${name}"}` } };
  }
  if (mode === "briefly-limited") return { kind: FAILURE, failure: { status: 429, headers: [{ name: "retry-after", value: "1" }], body: `{"limited":"${name}"}` } };
  if (/^\d{3}$/.test(mode)) return { kind: FAILURE, failure: { status: Number(mode), headers: [], body: `{"failed":"${name}"}` } };
  if (mode === "thinks") {
    const content = [{ kind: 5, text: "let me see" }, { kind: 1, text: `served by ${name}` }];
    return { kind: RESPONSE, response: { id: "msg_test", model: request.model, stop_reason: "end_turn", content } };
  }
  if (mode === "thinks-in-a-stream") return stream(thought(request.model, `streamed by ${name}`), undefined);
  if (mode === "stream") return stream(streamed(request.model, `streamed by ${name}`), undefined);
  if (mode === "stream-fails-first") return stream([], `${name} broke before its first event`);
  if (mode === "hang") return stream(streamed(request.model, "first").slice(0, 3), undefined, 500);
  if (mode === "paced") return { kind: STREAM, stream: { events: paced(request.model), failure: undefined, hangMilliseconds: 0, endless: false, pace: 500, reading: false } satisfies Stream };
  if (mode === "silent") return stream(streamed(request.model, "first").slice(0, 3), undefined, HANG_HANDLE_BOUND);
  if (mode === "mute") return stream([], undefined, HANG_HANDLE_BOUND);
  if (mode === "endless") return stream(streamed(request.model, "again ").slice(0, 3), undefined, 200, true);
  return stream(streamed(request.model, "partial").slice(0, 3), `${name} broke mid stream`);
}

/**
 * A `hang-handle` call's answer once `cancel` named its token, as a provider whose upstream request was ended answers.
 * @implNote It settles on its own after its wait, as a provider bounds its upstream wait, so a consumer that never
 * cancels fails a test rather than hanging it.
 */
function cancelledCall(running: Map<bigint, () => void>, token: bigint): Promise<object> {
  return new Promise((resolve) => {
    const bound = setTimeout(() => {
      running.delete(token);
      resolve({ kind: THROWN, message: "never cancelled" });
    }, HANG_HANDLE_BOUND);
    running.set(token, () => {
      clearTimeout(bound);
      resolve({ kind: THROWN, message: "cancelled" });
    });
  });
}

/** @implNote A hanging stream's last `next` settles on its own after its wait, as a provider bounds its upstream wait. */
async function next(input: { stream: Stream }): Promise<object> {
  const { stream } = input;
  if (stream.pace !== undefined) await waited(stream.pace);
  const event = stream.endless && stream.events.length === 1 ? undefined : stream.events.shift();
  if (event !== undefined) return { kind: EVENT, event };
  stream.reading = true;
  const ended = await Promise.race([waited(stream.hangMilliseconds).then(() => false), (stream.cancelled ?? new Promise<never>(() => undefined)).then(() => true)]);
  stream.reading = false;
  if (ended) return { kind: STREAM_FAILED, failure: "cancelled" };
  if (stream.endless) return { kind: EVENT, event: stream.events[0] };
  return stream.failure === undefined ? { kind: END } : { kind: STREAM_FAILED, failure: stream.failure };
}

export default {
  async activate(context: Context): Promise<void> {
    const config = context.services.get(context.service("weivel.config")) as Config;
    let mode = await text(config, "mode");
    const name = await text(config, "name");
    if (mode === "fails-to-start") throw new Error(`${name} has no key`);
    const model = await text(config, "model");
    /** The provider's name in the catalog, which need not be its plugin's. */
    const answeredName = (await optionalText(config, "answersAs")) ?? name;
    const modelsDelay = Number(await optionalText(config, "modelsDelay"));
    const emptyUntilAsk = Number(await optionalText(config, "emptyUntilAsk"));
    const activateDelay = Number(await optionalText(config, "activateDelay"));
    const firstAskDelay = Number(await optionalText(config, "firstAskDelay"));
    const firstAskModel = (await optionalText(config, "firstAskModel")) ?? model;
    const output = await optionalText(config, "output");
    const window = await optionalText(config, "context");
    const limits = { ...(window === undefined ? {} : { has_context: 1, context: Number(window) }), ...(output === undefined ? {} : { has_output: 1, output: Number(output) }) };
    /** Its accounts, from a setting such as `one=429,two=plain`, each answering in its own mode. */
    const accounts = accountsIn(await optionalText(config, "accounts"));
    /** The file without which it says nothing of its models, so that a test outside OpenCode has it come. */
    const answersOnce = await optionalText(config, "answersOnce");
    let offered: readonly string[] | undefined;
    const probe: Probe = { join: () => offer(implementation), leave: () => withdraw(implementation), turn: (now) => (mode = now), offer: (models) => (offered = models), released: 0, releasedWhileReading: 0, asks: 0, handled: [], handledAccounts: [], handledModels: [], cancelled: [], handledMaxTokens: [] };
    const record = await optionalText(config, "record");
    /** Writes a line another process reads: OpenCode's server holds this provider, and the test runs outside it. */
    const recorded = (what: string): void => (record === undefined ? undefined : appendFileSync(record, `${what}\n`));
    /** The file every request `handle` got is appended to, one JSON line each. */
    const requests = await optionalText(config, "requests");
    /** The file OpenCode is made to read by its own tool before the provider answers with text. */
    const reads = await optionalText(config, "reads");
    /** How many tokens each answer says the conversation takes, which OpenCode shortens it by. */
    const tokensUsed = Number(await optionalText(config, "tokensUsed"));
    const running = new Map<bigint, () => void>();
    const tokens = new WeakMap<Stream, bigint>();
    let asks = 0;
    context.services.register(context.service(`${name}:probe`), probe);
    if (activateDelay > 0) await waited(activateDelay);
    const implementation = {
      async models() {
        asks += 1;
        probe.asks = asks;
        const first = asks === 1;
        if (mode === "models-refused") throw new Error(`${name}\u0000broke`);
        const delay = first && firstAskDelay > 0 ? firstAskDelay : modelsDelay;
        if (delay > 0) await waited(delay);
        while (answersOnce !== undefined && !existsSync(answersOnce)) await waited(100);
        const id = first ? firstAskModel : model;
        const models = asks < emptyUntilAsk ? [] : (offered ?? [id]).map((one) => ({ id: one, name: one, ...limits }));
        return { provider: answeredName, models, has_ranking: 0, default_model: model, asked_headers: ["x-opencode-session"] };
      },
      async handle(input: HandleInput) {
        const { request, token } = input.argument;
        probe.handled.push(token);
        probe.handledModels.push(request.model);
        probe.lastMessages = jsonOf(request.messages);
        probe.handledAccounts.push(input.argument.account ?? null);
        recorded(`handled ${token}`);
        probe.handledMaxTokens.push(request.has_max_tokens === 1 ? request.max_tokens ?? null : null);
        if (requests !== undefined) appendFileSync(requests, `${jsonOf({ ...request, header_names: input.argument.headers.map((header) => header.name.toLowerCase()) })}\n`);
        if (reads !== undefined && request.has_tools === 1 && !jsonOf(request.messages).includes(TOOL_CALL)) return stream(toolCall(request.model, reads), undefined);
        if (offered !== undefined && !offered.includes(request.model)) return handled("410", name, request);
        if (jsonOf(request.messages).includes(SUMMARY_TEMPLATE_END)) return used(stream(streamed(request.model, `${SUMMARY_HEADING}\nserved by ${name}`), undefined), tokensUsed);
        if (accounts.length > 0) {
          const asked = accounts.find(({ id }) => id === (input.argument.account ?? accounts[0]!.id))!;
          const isFree = asked.mode === "briefly-limited" && probe.handled.length > 1;
          return { ...handled(isFree ? "as-asked" : asked.mode, `${name} on ${asked.id}`, request), account: asked.id };
        }
        if (mode === "hang-handle") return cancelledCall(running, token);
        if (mode === "late-handle") {
          await waited(LATE_HANDLE);
          return handled("as-asked", name, request);
        }
        const answer = used(handled(mode, name, request), tokensUsed);
        if ("stream" in answer) {
          const cancelled = Promise.withResolvers<void>();
          running.set(token, cancelled.resolve);
          tokens.set(answer.stream as Stream, token);
          (answer.stream as Stream).cancelled = cancelled.promise;
        }
        return answer;
      },
      async accounts() {
        if (mode === "accounts-unreadable") throw new Error(`${name} cannot read its accounts`);
        return { accounts: accounts.map(({ id }) => ({ id, kind: null, available: 1, knows_available_at: 0, available_at: 0 })) };
      },
      async cancel(input: { argument: { token: bigint } }) {
        const { token } = input.argument;
        const end = running.get(token);
        if (end === undefined) return;
        running.delete(token);
        probe.cancelled.push(token);
        recorded(`cancelled ${token}`);
        end();
      },
      cancel_next(input: { argument: { token: bigint } }) {
        return this.cancel(input);
      },
      next,
      release_stream(input: { stream: Stream }) {
        running.delete(tokens.get(input.stream)!);
        probe.released += 1;
        recorded("released");
        if (input.stream.reading) probe.releasedWhileReading += 1;
      },
    };
    if ((await optionalText(config, "joinsLater")) !== undefined) withdraw(implementation);
    context.provide(context.capability("forebay.connector"), implementation);
  },
};
