import { messageOf } from "./error-message.js";
import type { Handle, Http, Pair } from "./services.js";

/** How long the service may send nothing, as while a model thinks: past it the answer is lost, before it only the client ends it. */
const SILENCE_MILLISECONDS = 3_600_000;

/** One request as it leaves, `body` undefined for one that is sent without. */
export interface Leaving {
  readonly target: string;
  readonly method: string;
  readonly headers: readonly Pair[];
  /** The headers that carry a login. */
  readonly secretHeaders: readonly Pair[];
  readonly body: Uint8Array | undefined;
}

/**
 * The value as C takes it: `node:http` reads and writes one character for each byte, and C takes the same bytes as UTF-8.
 */
function toNative(value: string): string {
  return Buffer.from(value, "latin1").toString("utf8");
}

function linesOf(headers: readonly Pair[]): string[] {
  return headers.map(({ name, value }) => `${name}: ${toNative(value)}`);
}

/** The address as a request carries it, a blank in its path as `%20`; what is no address stays, for C to say so. */
function asSent(target: string): string {
  if (!URL.canParse(target)) return target;
  const url = new URL(target);
  url.hash = "";
  return url.href;
}

function fromNative(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

/** Why a call of C's failed, in C's words with what to do about it. */
function wordsOf(error: unknown): Error {
  const { detail, fix } = error as { detail?: string | null; fix?: string | null };
  return new Error(typeof detail === "string" ? `${detail}${fix ? `; ${fix}` : ""}` : messageOf(error), { cause: error });
}

/** What ends one request at any point, which `signal` does too. */
class Ending {
  readonly #http: Http;
  readonly #signal: AbortSignal;
  readonly #ended = (): void => void this.end();
  readonly cancel: Handle;

  constructor(http: Http, cancel: Handle, signal: AbortSignal) {
    this.#http = http;
    this.cancel = cancel;
    this.#signal = signal;
    signal.addEventListener("abort", this.#ended, { once: true });
    if (signal.aborted) this.#ended();
  }

  async end(): Promise<void> {
    await this.#http.cancel({ cancel: this.cancel }).catch(() => undefined);
  }

  release(): void {
    this.#signal.removeEventListener("abort", this.#ended);
    this.cancel.release();
  }
}

/** The service's answer, whose body is read chunk after chunk; whoever holds it releases it, read to its end or not. */
export class UpstreamAnswer {
  readonly status: number;
  readonly headers: readonly Pair[];
  readonly #http: Http;
  readonly #body: Handle;
  readonly #ending: Ending;
  #reading: Promise<unknown> = Promise.resolve();

  constructor(http: Http, answered: { readonly status: number; readonly all_headers: readonly Pair[]; readonly body: Handle }, ending: Ending) {
    this.status = answered.status;
    this.headers = answered.all_headers.map(({ name, value }) => ({ name, value: fromNative(value) }));
    this.#http = http;
    this.#body = answered.body;
    this.#ending = ending;
  }

  /** The next bytes, undefined at the end; throws for an answer that broke off or was ended. */
  async next(): Promise<Uint8Array | undefined> {
    const reading = this.#http.read({ body: this.#body });
    this.#reading = reading.catch(() => undefined);
    const chunk = await reading;
    return typeof chunk === "symbol" ? undefined : chunk.bytes;
  }

  /** @implNote A body is released only once no read runs on it, so one that waits is ended first. */
  async release(): Promise<void> {
    await this.#ending.end();
    await this.#reading;
    this.#body.release();
    this.#ending.release();
  }
}

/** Sends the request and answers once the reply begins, ended at any point once `signal` aborts; throws for one that never began. */
export async function upstreamAnswer(http: Http, { target, method, headers, secretHeaders, body }: Leaving, signal: AbortSignal): Promise<UpstreamAnswer> {
  const ending = new Ending(http, await http.open_cancel({}), signal);
  const request = {
    url: asSent(target),
    method,
    ...(body === undefined ? {} : { body }),
    header_lines: linesOf(headers),
    secret_header_lines: linesOf(secretHeaders),
    idle_milliseconds: SILENCE_MILLISECONDS,
    cancel: ending.cancel,
    redirects_answered: 1,
    empty_body_sent: body === undefined ? 0 : 1,
  };
  try {
    return new UpstreamAnswer(http, await http.open({ request }), ending);
  } catch (error) {
    ending.release();
    throw wordsOf(error);
  }
}
