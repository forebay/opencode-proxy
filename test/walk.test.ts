import { describe, expect, it } from "vitest";
import { Outlet } from "../src/outlet.js";
import type { StepAnswer } from "../src/services.js";
import { walk, type Walked, type Walker } from "../src/walk.js";

const UNKNOWN = 99;

/** A walker whose routing answers `kind` whatever it is told. */
function walkerFor(kind: number, released: string[]): Walker {
  const step = { FOREBAY_STEP_DONE: 0, FOREBAY_STEP_REPLY: 1 };
  const answer = { kind, log: [], walk: { release: () => released.push("walk") } } as unknown as StepAnswer;
  return {
    routing: { step: async () => answer },
    anthropic: {},
    enums: { routing: { forebay_step_kind: step } },
    settings: {},
    catalog: { misnamed: () => undefined, follow: async () => undefined, standing: async () => ({ names: [] }), current: async () => ({ names: [] }) },
    servedRecord: { read: async () => undefined, keep: () => undefined },
    writeLog: () => undefined,
  } as unknown as Walker;
}

describe("a walk", () => {
  const request: Walked = { headers: [], model: "m", passThrough: false, operation: 0 };

  it("fails with what the user can do at a step it does not know, rather than to end without an answer", async () => {
    const released: string[] = [];
    await expect(walk(walkerFor(UNKNOWN, released), request, new Outlet(new AbortController().signal))).rejects.toThrow("routing asked for step 99, which this proxy does not know: update the plugins, then send the prompt again");
    expect(released).toEqual(["walk"]);
  });

  it("ends at the step that says it is done", async () => {
    await expect(walk(walkerFor(0, []), request, new Outlet(new AbortController().signal))).resolves.toBeUndefined();
  });
});
