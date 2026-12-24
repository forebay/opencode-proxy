import { describe, expect, it } from "vitest";
import { withoutOwnIds } from "../src/own-ids.js";

const SENT = ["X-OpenCode-Session", "x-opencode-session-id", "x-opencode-project", "x-session-affinity", "X-Session-Id", "x-parent-session-id", "x-quark"].map((name) => ({ name, value: "1" }));

const namesHandedTo = (...asked: string[]): string[] => withoutOwnIds(SENT, new Set(asked)).map(({ name }) => name);

describe("the ids OpenCode tells its sessions and projects by", () => {
  it("go to no connector that asked for none, under whichever name", () => {
    expect(namesHandedTo()).toEqual(["x-quark"]);
  });

  it("go one by one to a connector that asked for them by name, in any case", () => {
    expect(namesHandedTo("x-opencode-session")).toEqual(["X-OpenCode-Session", "x-quark"]);
  });
});
