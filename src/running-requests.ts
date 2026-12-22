import type { ExecutionInterrupted, HttpRequestEvent, RequestKind } from "./opencode.js";

/** The requests an execution of a Session makes, which its interrupt ends; a title or a `generate` runs beside it. */
const EXECUTION_KINDS: ReadonlySet<RequestKind> = new Set(["primary", "compaction"]);

interface RunningRequest {
  readonly sessionID: string;
  readonly kind: RequestKind;
  readonly begunAt: number;
  readonly controller: AbortController;
}

function aborted(request: RunningRequest): void {
  request.controller.abort(new DOMException("OpenCode ended the request", "AbortError"));
}

/**
 * The requests being answered for one project folder, so that each can be ended.
 * @implNote OpenCode hands the hook a request without an abort signal, and until the reply's head goes back an
 * interrupt is told only by its event.
 */
export class RunningRequests {
  readonly #running = new Set<RunningRequest>();

  /** Keeps `event`'s request until `finished` settles, answered by `answer` under a signal that ends it. */
  async during(event: HttpRequestEvent, answer: (signal: AbortSignal) => { readonly response: Promise<Response>; readonly finished: Promise<void> }): Promise<Response> {
    const request: RunningRequest = { sessionID: event.sessionID, kind: event.kind, begunAt: Date.now(), controller: new AbortController() };
    this.#running.add(request);
    const { response, finished } = answer(request.controller.signal);
    void finished.finally(() => this.#running.delete(request));
    return response;
  }

  /**
   * Ends what the interrupted execution was still asking.
   * @implNote The event can arrive after the Session's next execution sent its first request, which its time tells apart.
   */
  interrupted({ created, data }: ExecutionInterrupted): void {
    for (const request of this.#running) {
      if (request.sessionID === data.sessionID && EXECUTION_KINDS.has(request.kind) && request.begunAt <= created) aborted(request);
    }
  }

  endAll(): void {
    this.#running.forEach(aborted);
  }
}
