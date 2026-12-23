import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestKind, SessionEvent } from "../src/opencode.js";
import { RunningRequests } from "../src/running-requests.js";

const HAPPENED_AT = 1_000;

afterEach(() => vi.restoreAllMocks());

/** A request of the session begun at `begunAt`, and whether it was ended. */
function begun(requests: RunningRequests, kind: RequestKind, begunAt: number): AbortSignal {
  let given: AbortSignal | undefined;
  vi.spyOn(Date, "now").mockReturnValue(begunAt);
  const event = { sessionID: "ses_test", kind, request: new Request("https://provider.invalid/v1/messages") };
  void requests.during(event, (signal) => {
    given = signal;
    return { response: Promise.resolve(new Response()), finished: new Promise(() => undefined) };
  });
  return given!;
}

function told(type: SessionEvent["type"], created: number): SessionEvent {
  return { type, created, data: { sessionID: "ses_test" } };
}

describe("the running requests, told of an interrupt after they began", () => {
  /**
   * A tie is a request sent just before the interrupt: OpenCode sends the next one tens of milliseconds after it, since
   * it admits a prompt, starts an execution and prepares its context first.
   */
  it.each([
    ["before it", HAPPENED_AT - 1, true],
    ["in its millisecond", HAPPENED_AT, true],
    ["after it", HAPPENED_AT + 1, false],
  ])("ends a turn and an announced compaction that began %s, at %i: %s", (_when, begunAt, ended) => {
    const requests = new RunningRequests();
    requests.heard(told("session.compaction.started", HAPPENED_AT - 10));
    const turn = begun(requests, "primary", begunAt);
    const compaction = begun(requests, "compaction", begunAt);

    requests.heard(told("session.execution.interrupted", HAPPENED_AT));

    expect([turn.aborted, compaction.aborted]).toEqual([ended, ended]);
  });

  it("ends nothing that begins once it heard of the interrupt, whatever the clock says", () => {
    const requests = new RunningRequests();
    requests.heard(told("session.execution.interrupted", HAPPENED_AT));

    expect(begun(requests, "primary", HAPPENED_AT).aborted).toBe(false);
  });

  it("leaves a compaction begun before the announced one", () => {
    const requests = new RunningRequests();
    const background = begun(requests, "compaction", HAPPENED_AT - 20);
    requests.heard(told("session.compaction.started", HAPPENED_AT - 10));
    const announced = begun(requests, "compaction", HAPPENED_AT - 5);

    requests.heard(told("session.execution.interrupted", HAPPENED_AT));

    expect([background.aborted, announced.aborted]).toEqual([false, true]);
  });
});
