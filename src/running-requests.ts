import type { HttpRequestEvent, RequestKind, SessionEvent } from "./opencode.js";

/** What `RunningRequests.heard` has to be told. */
export const HEARD_EVENTS: readonly SessionEvent["type"][] = [
  "session.execution.interrupted",
  "session.execution.failed",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
];

interface RunningRequest {
  readonly sessionID: string;
  readonly kind: RequestKind;
  readonly begunAt: number;
  readonly controller: AbortController;
  finished: Promise<void>;
}

/**
 * The requests being answered, in every project folder, so that each can be ended and a request begun before a reload
 * is still ended by an event heard after it.
 * @implNote OpenCode hands the hook a request without an abort signal, and until the reply's head goes back an
 * interrupt, or OpenCode's own header timeout, is told only by an event.
 */
export class RunningRequests {
  readonly #running = new Set<RunningRequest>();
  /** When each Session's compaction that is announced and not over yet began. */
  readonly #compactions = new Map<string, number>();

  /** Keeps `event`'s request until `finished` settles, answered by `answer` under a signal that ends it. */
  async during(event: HttpRequestEvent, answer: (signal: AbortSignal) => { readonly response: Promise<Response>; readonly finished: Promise<void> }): Promise<Response> {
    const controller = new AbortController();
    const { response, finished } = answer(controller.signal);
    const request: RunningRequest = { sessionID: event.sessionID, kind: event.kind, begunAt: Date.now(), controller, finished };
    this.#running.add(request);
    request.finished = finished.finally(() => this.#running.delete(request));
    return response;
  }

  /**
   * Ends what the Session no longer waits for.
   * @implNote The event can arrive after the Session's next request was sent, which its time tells apart.
   */
  heard({ type, created, data: { sessionID } }: SessionEvent): void {
    if (type === "session.compaction.started") {
      this.#compactions.set(sessionID, created);
      return;
    }
    if (type !== "session.compaction.ended") {
      for (const request of this.#running) {
        if (request.sessionID === sessionID && request.begunAt <= created && this.#belongs(request, type)) request.controller.abort(new DOMException("OpenCode ended the request", "AbortError"));
      }
    }
    if (type !== "session.retry.scheduled") this.#compactions.delete(sessionID);
  }

  /** Settles once every request running now finished, or undefined when none runs. */
  settled(): Promise<void> | undefined {
    if (this.#running.size === 0) return undefined;
    return Promise.allSettled([...this.#running].map(({ finished }) => finished)).then(() => undefined);
  }

  /**
   * Whether what `type` tells ended was asking `request`.
   * @implNote A title and a `generate` run beside the execution, and so does a compaction OpenCode computes ahead of
   * need, which it announces with no event, unlike one the execution waits for.
   */
  #belongs(request: RunningRequest, type: SessionEvent["type"]): boolean {
    if (request.kind === "primary") return type !== "session.compaction.failed";
    const announcedAt = this.#compactions.get(request.sessionID);
    return request.kind === "compaction" && announcedAt !== undefined && request.begunAt >= announcedAt;
  }
}
