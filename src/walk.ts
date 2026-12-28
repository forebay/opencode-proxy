import { AnswererTold, type Answerers, type Reader } from "./answerers.js";
import type { Catalog, Snapshot } from "./catalog.js";
import { messageOf, UNKNOWN_ANSWER } from "./error-message.js";
import { misnamedText, PICK_MODEL } from "./refusals.js";
import { Relay, released } from "./relay.js";
import type { Anthropic, CatalogModel, Enums, Handle, LogLine, Pair, Connector, ConnectorHandleAnswer, Report, Routing, SessionPlan, StepAnswer, StepArgument } from "./services.js";
import type { ServedRecord } from "./served-record.js";
import type { ProxySettings } from "./settings.js";
import type { Outlet } from "./outlet.js";
import { dueOf, ToldFirst } from "./told-first.js";
import { zoneAt } from "./zone.js";

export interface Walker {
  readonly routing: Routing;
  readonly anthropic: Anthropic;
  readonly enums: Enums;
  readonly settings: ProxySettings;
  readonly catalog: Catalog;
  /** Which provider last answered each model asked for, across the proxy's restarts. */
  readonly servedRecord: ServedRecord;
  readonly answerers: Answerers;
  /** The conversation whose user reads the answer, undefined for an answer no user reads. */
  readonly readerOf: () => Promise<Reader | undefined>;
  /** The providers the session was to run, as they stand at the call. */
  readonly sessionPlan: () => Promise<SessionPlan>;
  readonly writeLog: (lines: readonly LogLine[]) => void;
  readonly passThrough: () => Promise<void>;
  readonly estimateTokens: () => Promise<void>;
}

export interface Walked {
  readonly ir?: Record<string, unknown>;
  readonly headers: readonly Pair[];
  readonly model: string | null;
  /** Whether it goes upstream whatever the session holds, as only a request that carries no prompt may. */
  readonly passThrough: boolean;
  /** A forebay_operation. */
  readonly operation: number;
  /** The proxy's own answer over the models listed now, for a request it answers itself. */
  readonly answerHere?: (listed: readonly CatalogModel[]) => Promise<void>;
}

interface Exchange {
  readonly walker: Walker;
  readonly request: Walked;
  readonly outlet: Outlet;
  readonly relay: Relay;
  readonly answererTold: AnswererTold;
  snapshot: Snapshot;
  refreshed: boolean;
  /** Whether the record of who served a model was waited for, read or not. */
  hasAwaitedServers: boolean;
  session?: SessionPlan;
  failureBody?: string;
  /** Whether a provider was asked, so that a refusal tells of that one. */
  hasCalled: boolean;
}

function argumentOf(exchange: Exchange, walk?: Handle, report?: Report): StepArgument {
  const { settings, servedRecord } = exchange.walker;
  const { servers } = servedRecord;
  return {
    providers: exchange.snapshot.names,
    profile: settings.profile,
    slots: exchange.snapshot.slots,
    catalog: exchange.snapshot.catalog,
    model: exchange.request.model,
    pass_through: exchange.request.passThrough ? 1 : 0,
    operation: exchange.request.operation,
    refreshed: exchange.refreshed ? 1 : 0,
    interface_command: settings.interfaceCommand,
    pick_model: PICK_MODEL,
    ...(servers === undefined ? {} : { servers, servers_awaited: exchange.hasAwaitedServers ? 1 : 0 }),
    ...(exchange.session === undefined ? {} : { session: exchange.session }),
    ...(walk === undefined ? {} : { walk }),
    ...(report === undefined ? {} : { report: { now: Date.now(), ...report } }),
  };
}

/** The step that refuses the request without C, whose own refusals an application does not repeat either. */
function refusing(message: string, { routing }: Enums): StepAnswer {
  const { FOREBAY_STEP_REPLY: kind } = routing.forebay_step_kind;
  const { FOREBAY_REPLY_API_ERROR: reply_kind } = routing.forebay_reply_kind;
  return { kind, reply_kind, status: 503, message, headers: [{ name: "x-should-retry", value: "false" }], has_reset_at: 0, reset_at: 0, log: [], notices: [] };
}

async function stepped(exchange: Exchange, walk?: Handle, report?: Report): Promise<StepAnswer> {
  const { model } = exchange.request;
  const misnamed = model === null || exchange.hasCalled ? undefined : misnamedText(model, exchange.snapshot.catalog);
  if (misnamed !== undefined) return refusing(misnamed, exchange.walker.enums);
  const answer = await exchange.walker.routing.step({ argument: argumentOf(exchange, walk, report) });
  exchange.walker.writeLog(answer.log);
  await exchange.answererTold.stepped(answer);
  return answer;
}

/** A token no other call to the provider carries, so a consumer can end this call alone. */
function drawnToken(): bigint {
  return crypto.getRandomValues(new BigUint64Array(1))[0]!;
}

/** Ends the provider's call that carried `token`. */
async function cancelled(connector: Connector, token: bigint): Promise<void> {
  try {
    await connector.cancel({ argument: { token } });
  } catch {
    // The answer of a call the client left is discarded either way.
  }
}

/**
 * The request the provider is handed: the model the step chose and, when the client named no maximum, the model's
 * output limit the step answered, since a format such as Anthropic's requires one.
 */
function requestFor(exchange: Exchange, answer: StepAnswer): Record<string, unknown> {
  const request: Record<string, unknown> = { ...exchange.request.ir, model: answer.model! };
  if (request.has_max_tokens !== 1 && answer.has_output === 1 && answer.output !== undefined) {
    request.has_max_tokens = 1;
    request.max_tokens = answer.output;
  }
  return request;
}

/** The provider's answer to the request, or that it threw. */
async function handled(exchange: Exchange, connector: Connector, answer: StepAnswer, token: bigint): Promise<ConnectorHandleAnswer> {
  const account = typeof answer.account === "string" ? { account: answer.account } : {};
  const headers = exchange.walker.catalog.headersFor(connector, exchange.request.headers);
  try {
    return await connector.handle({ argument: { request: requestFor(exchange, answer), headers, token, ...account } });
  } catch (error) {
    return { kind: exchange.walker.enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_THROWN, message: messageOf(error) };
  }
}

function failureReport(failure: NonNullable<ConnectorHandleAnswer["failure"]>, enums: Enums): Report {
  const { status, headers, body, has_retry_after, retry_after_milliseconds } = failure;
  const given = Object.entries({ headers, message: body ?? undefined, has_retry_after, retry_after_milliseconds }).filter(([, value]) => value !== undefined);
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_FAILURE, status, now: Date.now(), ...Object.fromEntries(given) };
}

/** The most a wait is longer than step says, by chance, so that many who wait for one account do not ask it at once. */
const SPREAD_MILLISECONDS = 500;

/** Sleeps as long as step says and a little more; undefined once the client went away, which ends the sleep. */
async function waited({ outlet: { signal }, walker }: Exchange, { wait_milliseconds: named }: StepAnswer): Promise<Report | undefined> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, named! + Math.random() * SPREAD_MILLISECONDS);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
  return signal.aborted ? undefined : { kind: walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_WAITED };
}

/**
 * Asks the provider step named for its accounts.
 * @implNote One that cannot tell them is reported to have none, so the walk goes on as it does past the last of them.
 */
async function listed({ walker }: Exchange, answer: StepAnswer): Promise<Report> {
  const kind = walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_ACCOUNTS;
  try {
    const connector = walker.catalog.whoOffers(answer.provider!, answer.model!);
    if (typeof connector === "string") return { kind, accounts: [] };
    const { accounts } = await connector.accounts({ argument: { model: answer.model! } });
    return { kind, accounts };
  } catch (error) {
    walker.writeLog([{ level: walker.enums.routing.forebay_log_level.FOREBAY_LOG_WARN, message: `${answer.provider} could not list its accounts: ${messageOf(error)}` }]);
    return { kind, accounts: [] };
  }
}

/** The report of a call, naming the plugin that was called and the account the provider served it on. */
function reportOf(report: Report | undefined, plugin: string | undefined, { account }: ConnectorHandleAnswer): Report | undefined {
  return report && { ...report, ...(plugin === undefined ? {} : { plugin }), ...(typeof account === "string" ? { account } : {}) };
}

/**
 * Calls the provider step named, or reports why it is not asked; undefined once the client went away.
 * @implNote The call's token stays valid until its stream is released, and cancelling it makes a waiting `next` answer
 * soon, so a client that went away is not waited out at the vendor's cost.
 */
async function called(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const connector = exchange.walker.catalog.whoOffers(answer.provider!, answer.model!);
  if (typeof connector === "string") return { kind: exchange.walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_UNASKED, message: connector };
  exchange.hasCalled = true;
  const { signal } = exchange.outlet;
  const plugin = exchange.walker.catalog.pluginOf(connector);
  const token = drawnToken();
  const cancel = (): void => void cancelled(connector, token);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const pending = handled(exchange, connector, answer, token);
    if (signal.aborted) cancel();
    const served = await pending;
    return reportOf(await reported(exchange, connector, served, token), plugin, served);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** What a provider answers for a model it listed and no longer offers. */
const GONE = 410;

/** The whole answer with the text before its first block. */
function toldIn(response: unknown, text: string, enums: Enums): unknown {
  const given = response as { readonly content?: readonly unknown[] };
  return { ...given, content: [ToldFirst.block(text, enums.anthropic), ...(given.content ?? [])] };
}

/** Passes on what the provider answered and answers the report of it, or undefined once the client went away. */
async function reported(exchange: Exchange, connector: Connector, served: ConnectorHandleAnswer, token: bigint): Promise<Report | undefined> {
  const { enums } = exchange.walker;
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_RESPONSE) {
    const told = dueOf(exchange.answererTold.tolds);
    const response = told === undefined ? served.response : toldIn(served.response, told, enums);
    const body = await exchange.walker.anthropic.encode_response({ argument: { response, shares_conversation: 1 } });
    exchange.outlet.whole(body.status, body.headers, body.bytes);
    return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_RESPONSE };
  }
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_FAILURE) {
    if (served.failure!.status === GONE) await exchange.walker.catalog.modelGone();
    exchange.failureBody = served.failure!.body ?? "";
    return failureReport(served.failure!, enums);
  }
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_STREAM) return exchange.relay.relayed(connector, served.stream, token, new ToldFirst(exchange.answererTold.tolds, enums.anthropic));
  if (served.stream !== undefined && served.stream !== null) await released(connector, served.stream);
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_THROWN, message: served.message ?? UNKNOWN_ANSWER };
}

async function rateLimited(exchange: Exchange, answer: StepAnswer): Promise<void> {
  const now = Date.now();
  const reset = answer.has_reset_at === 1 ? answer.reset_at : now;
  const argument = { upstream_headers: answer.headers, has_reset_at: answer.has_reset_at, reset_at: answer.reset_at, now, ...zoneAt(reset) };
  const reply = await exchange.walker.anthropic.rate_limit_reply({ argument });
  exchange.outlet.whole(reply.status, reply.headers, reply.body);
}

function refusalOf({ walker, request: { model }, hasCalled }: Exchange, message: string): string {
  return model === null || hasCalled ? message : walker.catalog.refusalOf(model, message);
}

async function replied(exchange: Exchange, answer: StepAnswer): Promise<void> {
  const { outlet } = exchange;
  if (answer.reply_kind === exchange.walker.enums.routing.forebay_reply_kind.FOREBAY_REPLY_RATE_LIMITED) return rateLimited(exchange, answer);
  if (answer.reply_kind === exchange.walker.enums.routing.forebay_reply_kind.FOREBAY_REPLY_PROVIDER_FAILURE) {
    outlet.whole(answer.status, answer.headers, exchange.failureBody!);
    return;
  }
  const body = await exchange.walker.anthropic.error_envelope({ argument: { reply_kind: answer.reply_kind, message: refusalOf(exchange, answer.message!) } });
  outlet.whole(answer.status, [...body.headers, ...answer.headers], body.bytes);
}

/** Performs one step; answers the report it owes `step`, or undefined when the walk ends here. */
async function performed(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const step = exchange.walker.enums.routing.forebay_step_kind;
  switch (answer.kind) {
    case step.FOREBAY_STEP_PASS_THROUGH:
      await exchange.walker.passThrough();
      return undefined;
    case step.FOREBAY_STEP_ESTIMATE_TOKENS:
      await exchange.walker.estimateTokens();
      return undefined;
    case step.FOREBAY_STEP_ANSWER_HERE:
      await exchange.request.answerHere!(exchange.snapshot.listed);
      return undefined;
    case step.FOREBAY_STEP_CALL_PROVIDER:
      return called(exchange, answer);
    case step.FOREBAY_STEP_WAIT:
      return waited(exchange, answer);
    case step.FOREBAY_STEP_LIST_ACCOUNTS:
      return listed(exchange, answer);
    case step.FOREBAY_STEP_REPLY:
      await replied(exchange, answer);
      return undefined;
    case step.FOREBAY_STEP_END_STREAM:
      await exchange.relay.endWithError(answer.error_type, answer.message);
      return undefined;
    default:
      throw new Error(`routing asked for step ${answer.kind}, which this proxy does not know: update the plugins, then send the prompt again`);
  }
}

/** What the first step reads: a listing waits for the round it lists, any other for one only when C says so. */
async function firstSnapshot(walker: Walker, request: Walked): Promise<Snapshot> {
  await walker.catalog.follow();
  return request.answerHere === undefined ? walker.catalog.standing() : walker.catalog.current();
}

function isServed({ kind, after_bytes }: Report, { FOREBAY_REPORT_RESPONSE, FOREBAY_REPORT_STREAMED }: Enums["routing"]["forebay_report_kind"]): boolean {
  return kind === FOREBAY_REPORT_RESPONSE || kind === FOREBAY_REPORT_STREAMED || after_bytes === 1;
}

/**
 * The step after this one, which goes on with its walk where it has one, over what the user chose by now.
 * @implNote A target may take minutes to fail, in which the user may take the next one out of the map.
 */
async function nextStep(exchange: Exchange, previous: StepAnswer, report?: Report): Promise<StepAnswer> {
  const { catalog, enums } = exchange.walker;
  if (report === undefined || !isServed(report, enums.routing.forebay_report_kind)) {
    await catalog.follow();
    exchange.snapshot = await catalog.standing();
  }
  const answer = await stepped(exchange, previous.walk, report);
  previous.walk?.release();
  return answer;
}

/**
 * Walks one request along the chain C answers, step by step, until C says it is done: every branch is C's, and this
 * holds only the calls, the I/O and their order.
 */
export async function walk(walker: Walker, request: Walked, outlet: Outlet): Promise<void> {
  const { signal } = outlet;
  const answererTold = new AnswererTold(walker.answerers, request.model, walker.readerOf, walker.enums.routing.forebay_notice_kind);
  const exchange: Exchange = { walker, request, outlet, relay: new Relay(walker.anthropic, walker.enums, outlet), snapshot: await firstSnapshot(walker, request), refreshed: false, hasAwaitedServers: false, hasCalled: false, answererTold };
  let answer = await stepped(exchange);
  try {
    while (answer.kind !== walker.enums.routing.forebay_step_kind.FOREBAY_STEP_DONE && !signal.aborted) {
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_REFRESH_MODELS) {
        await walker.catalog.refreshed();
        exchange.refreshed = true;
        answer = await nextStep(exchange, answer);
        continue;
      }
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_READ_SERVERS) {
        await walker.servedRecord.read();
        exchange.hasAwaitedServers = true;
        answer = await nextStep(exchange, answer);
        continue;
      }
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_ASK_SESSION) {
        exchange.session = await walker.sessionPlan();
        answer = await nextStep(exchange, answer);
        continue;
      }
      const report = await performed(exchange, answer);
      if (report === undefined || answer.walk === undefined) break;
      if (signal.aborted) break;
      answer = await nextStep(exchange, answer, report);
    }
  } finally {
    answer.walk?.release();
    exchange.relay.release();
    walker.servedRecord.keep();
  }
}
