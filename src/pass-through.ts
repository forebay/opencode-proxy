import { pairsOf, type Outlet } from "./outlet.js";
import type { Anthropic, Http, LogLine, Pair, Routing, RoutingEnums } from "./services.js";
import { upstreamAnswer, type UpstreamAnswer } from "./upstream-answer.js";

export interface PassThrough {
  readonly routing: Routing;
  readonly enums: RoutingEnums;
  readonly anthropic: Anthropic;
  readonly http: Http;
  readonly upstream: unknown;
  readonly placeholderAuthorization: unknown;
  readonly keyHeaders: readonly string[];
  readonly writeLog: (lines: readonly LogLine[]) => void;
}

/** The request as it goes upstream: its method, path with query, headers and the body already read. */
export interface Undecoded {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
  /** Whether it came with a body, one of 0 bytes included. */
  readonly hasBody: boolean;
}

/** The statuses a Response refuses a body for, even an empty one. */
const BODILESS_STATUSES: readonly number[] = [204, 205, 304];

/** Asks for the body plain, since whoever reads a Response made here has no socket that would decode it. */
function askingPlain(headers: readonly Pair[]): Pair[] {
  return [...headers.filter(({ name }) => name.toLowerCase() !== "accept-encoding"), { name: "accept-encoding", value: "identity" }];
}

async function unreachable(through: PassThrough, outlet: Outlet, error: Error): Promise<void> {
  const failure = await through.routing.failure({ argument: { reason: through.enums.forebay_failure_reason.FOREBAY_UPSTREAM_UNREACHABLE, upstream: through.upstream, detail: error.message } });
  through.writeLog(failure.log);
  const body = await through.anthropic.error_envelope({ argument: { reply_kind: failure.reply_kind, message: failure.message } });
  outlet.whole(failure.status, body.headers, body.bytes);
}

async function relayed(answer: UpstreamAnswer, outlet: Outlet): Promise<void> {
  for (let bytes = await answer.next(); bytes !== undefined; bytes = await answer.next()) {
    await outlet.write(bytes);
    if (outlet.signal.aborted) return;
  }
  outlet.end();
}

/** Answers with the upstream's reply as it comes, whole or as far as it got, and releases it. */
async function handedOn(through: PassThrough, answer: UpstreamAnswer, method: string, outlet: Outlet): Promise<void> {
  try {
    const replied = await through.routing.reply_headers({ argument: { headers: answer.headers, rewritten: 0 } });
    if (method === "HEAD" || BODILESS_STATUSES.includes(answer.status)) {
      outlet.whole(answer.status, replied.headers, null);
      return;
    }
    outlet.head(answer.status, replied.headers);
    await relayed(answer, outlet).catch(() => outlet.destroy());
  } finally {
    await answer.release();
  }
}

/**
 * Sends the request upstream, to the target and with the headers C answers, and its answer back as it came. What of the conversation is
 * no word of that service's models, as a line the user was told, is left out.
 */
export async function passThrough(through: PassThrough, request: Undecoded, outlet: Outlet): Promise<void> {
  const own = await through.anthropic.own_service_body({ argument: { bytes: request.body } });
  const body = own.is_cut === 1 ? own.bytes : request.body;
  const argument = {
    upstream: through.upstream,
    url: request.url,
    headers: pairsOf(request.headers),
    method: request.method,
    placeholder_authorization: through.placeholderAuthorization,
    placeholder_key_headers: through.keyHeaders,
  };
  const routed = await through.routing.pass_through({ argument });
  const leaving = { target: routed.target, method: request.method, headers: askingPlain(routed.headers), secretHeaders: routed.secret_headers, body: routed.sends_body === 1 && request.hasBody ? body : undefined };
  let answer: UpstreamAnswer;
  try {
    answer = await upstreamAnswer(through.http, leaving, outlet.signal);
  } catch (error) {
    if (!outlet.signal.aborted) await unreachable(through, outlet, error as Error);
    return;
  }
  await handedOn(through, answer, request.method, outlet);
}
