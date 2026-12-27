import { messageOf, UNKNOWN_ANSWER } from "./error-message.js";
import type { Anthropic, Body, Enums, Handle, Connector, ConnectorEnums, ConnectorNextAnswer, Report } from "./services.js";
import type { Outlet } from "./outlet.js";
import type { ToldFirst } from "./told-first.js";

/** One request's stream to OpenCode: the encoder C keeps one provider's stream state in, and whether a byte went out. */
export class Relay {
  readonly #anthropic: Anthropic;
  readonly #enums: Enums;
  readonly #outlet: Outlet;
  readonly #signal: AbortSignal;
  #encoder: Handle | undefined;
  #wrote = false;

  constructor(anthropic: Anthropic, enums: Enums, outlet: Outlet) {
    this.#anthropic = anthropic;
    this.#enums = enums;
    this.#outlet = outlet;
    this.#signal = outlet.signal;
  }

  /**
   * Reads a provider's stream to its end or its failure through an encoder of its own, answering the report for
   * `step`, or undefined once the client went away; `told` is what the user reads before it.
   *
   * @implNote A stream is read by one thread at a time, so once the client went away the stream is released only
   * after the `next` still running on it has settled, and no `next` follows.
   */
  async relayed(connector: Connector, stream: unknown, token: bigint, told: ToldFirst): Promise<Report | undefined> {
    let pending: Promise<ConnectorNextAnswer> | undefined;
    try {
      this.#encoder ??= await this.#anthropic.stream_encoder_open({});
      while (!this.#signal.aborted) {
        pending = nextOf(connector, stream, token, this.#enums.connector);
        const next = await this.#unlessGone(pending);
        if (next === undefined) return undefined;
        pending = undefined;
        if (next.kind === this.#enums.connector.forebay_connector_next_kind.FOREBAY_CONNECTOR_NEXT_EVENT) {
          const body = await this.#encoded((encoder) => this.#anthropic.stream_encode({ argument: { encoder, events: told.before(next.event), shares_conversation: 1 } })).catch(messageOf);
          if (typeof body === "string") return this.#failed(body);
          await this.#sent(body);
        } else if (next.kind === this.#enums.connector.forebay_connector_next_kind.FOREBAY_CONNECTOR_NEXT_END) {
          await this.#written((encoder) => this.#anthropic.stream_encode_finish({ argument: { encoder, events: [], shares_conversation: 1 } }));
          this.#outlet.end();
          return { kind: this.#enums.routing.forebay_report_kind.FOREBAY_REPORT_STREAMED };
        } else {
          return this.#failed(next.failure ?? UNKNOWN_ANSWER);
        }
      }
      return undefined;
    } finally {
      await pending;
      await released(connector, stream);
    }
  }

  /** The report of a stream that broke, which also one does whose event no encoder of this version can write. */
  #failed(message: string): Report {
    if (!this.#wrote) this.release();
    return { kind: this.#enums.routing.forebay_report_kind.FOREBAY_REPORT_STREAM_FAILED, after_bytes: this.#wrote ? 1 : 0, message: message };
  }

  /** Writes the IR error event C names after a stream failed past its first byte, and ends the stream. */
  async endWithError(errorType: string | undefined, message: string | undefined): Promise<void> {
    const event = { kind: this.#enums.anthropic.forebay_ir_event_kind.FOREBAY_IR_EVENT_ERROR, error_type: errorType ?? null, message: message ?? null };
    try {
      await this.#written((encoder) => this.#anthropic.stream_encode({ argument: { encoder, events: [event], shares_conversation: 1 } }));
    } finally {
      this.#outlet.end();
    }
  }

  release(): void {
    this.#encoder?.release();
    this.#encoder = undefined;
  }

  /** What `pending` answers, or undefined as soon as the client went away. */
  async #unlessGone(pending: Promise<ConnectorNextAnswer>): Promise<ConnectorNextAnswer | undefined> {
    let abandon = (): void => undefined;
    const gone = new Promise<undefined>((resolve) => (abandon = () => resolve(undefined)));
    this.#signal.addEventListener("abort", abandon, { once: true });
    try {
      const answer = await Promise.race([pending, gone]);
      return this.#signal.aborted ? undefined : answer;
    } finally {
      this.#signal.removeEventListener("abort", abandon);
    }
  }

  async #written(encode: (encoder: Handle) => Promise<Body>): Promise<void> {
    await this.#sent(await this.#encoded(encode));
  }

  async #encoded(encode: (encoder: Handle) => Promise<Body>): Promise<Body> {
    this.#encoder ??= await this.#anthropic.stream_encoder_open({});
    return encode(this.#encoder);
  }

  async #sent(body: Body): Promise<void> {
    if (body.bytes.length === 0) return;
    if (!this.#wrote) this.#outlet.head(body.status, body.headers);
    this.#wrote = true;
    await this.#outlet.write(body.bytes);
  }
}

function nextOf(connector: Connector, stream: unknown, token: bigint, enums: ConnectorEnums): Promise<ConnectorNextAnswer> {
  return connector.next({ stream, argument: { token } }).catch((error: unknown) => ({ kind: enums.forebay_connector_next_kind.FOREBAY_CONNECTOR_NEXT_FAILURE, failure: messageOf(error) }));
}

/** Frees the stream through the contract's `release_stream` when the provider offers it, or a handle's own release. */
export async function released(connector: Connector, stream: unknown): Promise<void> {
  try {
    if (typeof connector.release_stream === "function") {
      await connector.release_stream({ stream });
      return;
    }
    const release = (stream as { release?: unknown } | null)?.release;
    if (typeof release === "function") release.call(stream);
  } catch {
    // A release that fails leaves this consumer nothing more to free.
  }
}
