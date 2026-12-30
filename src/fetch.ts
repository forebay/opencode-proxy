import type { Answerers } from "./answerers.js";
import type { Catalog, Snapshot } from "./catalog.js";
import { messageOf } from "./error-message.js";
import { BodyTooLarge, bodyOf, Outlet, pairsOf } from "./outlet.js";
import { passThrough, type Undecoded } from "./pass-through.js";
import type { Anthropic, Body, Enums, Http, LimitsAnswer, LogLine, Pair, RouteAnswer, Routing, SessionPlan } from "./services.js";
import type { ServedRecord } from "./served-record.js";
import type { ProxySettings } from "./settings.js";
import { walk, type Walked, type Walker } from "./walk.js";

export interface Proxy {
  readonly routing: Routing;
  readonly anthropic: Anthropic;
  readonly http: Http;
  readonly enums: Enums;
  readonly settings: ProxySettings;
  readonly limits: LimitsAnswer;
  readonly catalog: Catalog;
  readonly servedRecord: ServedRecord;
  readonly answerers: Answerers;
  readonly sessionPlan: () => Promise<SessionPlan>;
  readonly writeLog: (lines: readonly LogLine[]) => void;
  /** Logs a warning of the plugin's own. */
  readonly warn: (message: string) => void;
}

function written(outlet: Outlet, body: Body): void {
  outlet.whole(body.status, body.headers, body.bytes);
}

/** An error reply: the status is the deciding answer's, the body and its headers `error_envelope`'s. */
async function envelope(proxy: Proxy, outlet: Outlet, status: number, replyKind: number, message: string): Promise<void> {
  const body = await proxy.anthropic.error_envelope({ argument: { reply_kind: replyKind, message } });
  outlet.whole(status, body.headers, body.bytes);
}

/** The model id a lookup names, or the raw id when its escapes are malformed, which C then answers as unknown. */
function modelIdOf(lookup: string): string {
  try {
    return decodeURIComponent(lookup);
  } catch (error) {
    if (error instanceof URIError) return lookup;
    throw error;
  }
}

async function models(proxy: Proxy, outlet: Outlet, lookup: string | undefined, { listed, sources }: Snapshot): Promise<void> {
  const argument = { models: listed, providers: sources.map(({ provider }) => provider) };
  if (lookup === undefined) written(outlet, await proxy.anthropic.model_listing({ argument }));
  else written(outlet, await proxy.anthropic.model_lookup({ argument: { ...argument, id: modelIdOf(lookup) } }));
}

/** A request the proxy answers itself, unless C sends it upstream as it came. */
function answeredHere(proxy: Proxy, request: Request, answerHere: NonNullable<Walked["answerHere"]>): Walked {
  return { headers: pairsOf(request.headers), model: null, passThrough: false, operation: proxy.enums.routing.forebay_operation.FOREBAY_OPERATION_ANSWERED_HERE, answerHere };
}

/** The request as the walk takes it, one whose body C cannot read answered with the reply of C's decode. */
async function decoded(proxy: Proxy, request: Request, body: Uint8Array, outlet: Outlet, operation: number): Promise<Walked> {
  const answer = await proxy.anthropic.decode_request({ argument: { bytes: body, headers: pairsOf(request.headers), shares_conversation: 1 } });
  if (answer.request === undefined) {
    return answeredHere(proxy, request, () => envelope(proxy, outlet, answer.status, answer.reply_kind, answer.message!));
  }
  return { ir: answer.request, headers: answer.forwarded_headers, model: answer.request.model, passThrough: false, operation };
}

/** The request of the route C chose. */
async function walkedOf(proxy: Proxy, { kind: route, model_id }: RouteAnswer, request: Request, body: Uint8Array, outlet: Outlet): Promise<Walked> {
  const kinds = proxy.enums.anthropic.forebay_anthropic_route_kind;
  const operations = proxy.enums.routing.forebay_operation;
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MESSAGES) return decoded(proxy, request, body, outlet, operations.FOREBAY_OPERATION_MESSAGE);
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_COUNT_TOKENS) return decoded(proxy, request, body, outlet, operations.FOREBAY_OPERATION_COUNT_TOKENS);
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MODEL_LIST) return answeredHere(proxy, request, (snapshot) => models(proxy, outlet, undefined, snapshot));
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MODEL_LOOKUP) return answeredHere(proxy, request, (snapshot) => models(proxy, outlet, model_id!, snapshot));
  const carriesPrompt = route === kinds.FOREBAY_ANTHROPIC_ROUTE_OTHER_PROMPT;
  return { headers: pairsOf(request.headers), model: null, passThrough: !carriesPrompt, operation: carriesPrompt ? operations.FOREBAY_OPERATION_OTHER_PROMPT : operations.FOREBAY_OPERATION_MESSAGE };
}

function pathOf(request: Request): string {
  const url = new URL(request.url);
  return `${url.pathname}${url.search}`;
}

async function routed(proxy: Proxy, request: Request, outlet: Outlet, readerOf: Walker["readerOf"]): Promise<void> {
  const path = pathOf(request);
  const body = await bodyOf(request, proxy.limits.max_request_bytes);
  const route = await proxy.anthropic.route_request({ argument: { method: request.method, path, has_body: body.length > 0 ? 1 : 0 } });
  const walked = await walkedOf(proxy, route, request, body, outlet);
  const { upstream, placeholderAuthorization } = proxy.settings;
  const through = { routing: proxy.routing, enums: proxy.enums.routing, anthropic: proxy.anthropic, http: proxy.http, upstream, placeholderAuthorization, keyHeaders: route.key_headers ?? [], writeLog: proxy.writeLog };
  const undecoded: Undecoded = { method: request.method, url: path, headers: request.headers, body, hasBody: request.body !== null };
  const estimateTokens = async (): Promise<void> => written(outlet, await proxy.anthropic.estimate_tokens({ argument: { bytes: body } }));
  const walker = { routing: proxy.routing, anthropic: proxy.anthropic, enums: proxy.enums, settings: proxy.settings, catalog: proxy.catalog, servedRecord: proxy.servedRecord, answerers: proxy.answerers, readerOf, sessionPlan: proxy.sessionPlan, writeLog: proxy.writeLog, passThrough: () => passThrough(through, undecoded, outlet), estimateTokens };
  await walk(walker, walked, outlet);
}

async function tooLarge(proxy: Proxy, outlet: Outlet): Promise<void> {
  const { too_large_status, too_large_reply_kind, too_large_message } = proxy.limits;
  await envelope(proxy, outlet, too_large_status, too_large_reply_kind, too_large_message);
}

async function failed(proxy: Proxy, outlet: Outlet, error: unknown): Promise<void> {
  const failure = await proxy.routing.failure({ argument: { reason: proxy.enums.routing.forebay_failure_reason.FOREBAY_REQUEST_FAILED, detail: messageOf(error) } });
  proxy.writeLog(failure.log);
  await envelope(proxy, outlet, failure.status, failure.reply_kind, failure.message);
}

/**
 * Answers one request OpenCode's model client sends, asking C at every turn: the route, the decode and each step.
 * @implNote No arrival is asked: the request never crossed a socket, so there is no listener for C to guard.
 */
async function served(proxy: Proxy, request: Request, outlet: Outlet, readerOf: Walker["readerOf"]): Promise<void> {
  try {
    await routed(proxy, request, outlet, readerOf);
  } catch (error) {
    if (outlet.signal.aborted) return;
    const answered = error instanceof BodyTooLarge ? tooLarge(proxy, outlet) : failed(proxy, outlet, error);
    await answered.catch(() => outlet.destroy());
  }
}

/** Whether C sends upstream what the proxy would answer itself, as it does in a session with no provider and no map. */
export async function isBare(proxy: Proxy): Promise<boolean> {
  let goesUpstream = false;
  const nothing = async (): Promise<void> => undefined;
  const { routing, anthropic, enums, settings, catalog, writeLog, servedRecord, answerers, sessionPlan } = proxy;
  const passThrough = async (): Promise<void> => void (goesUpstream = true);
  const asked = { headers: [], model: null, passThrough: false, operation: enums.routing.forebay_operation.FOREBAY_OPERATION_ANSWERED_HERE, answerHere: nothing };
  await walk({ routing, anthropic, enums, settings, catalog, writeLog, servedRecord, answerers, readerOf: async () => undefined, sessionPlan, passThrough, estimateTokens: nothing }, asked, new Outlet(new AbortController().signal));
  return goesUpstream;
}

/** One request being answered: the Response it settles with, and when nothing of it runs any more. */
export interface Answer {
  readonly response: Promise<Response>;
  readonly finished: Promise<void>;
}

/** Answers a request of OpenCode's model client, whose answer `readerOf` reads, in this process, ended early once `signal` aborts. */
export function answered(proxy: Proxy, request: Request, signal: AbortSignal, readerOf: Walker["readerOf"]): Answer {
  const outlet = new Outlet(signal);
  const finished = served(proxy, request, outlet, readerOf).finally(() => {
    if (!outlet.headersSent) outlet.destroy();
  });
  return { response: outlet.response, finished };
}
