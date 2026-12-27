import { describe, expect, it } from "vitest";
import type { Snapshot } from "../src/catalog.js";
import { Listing, type Foreseen } from "../src/listing.js";
import type { Entry } from "../src/own-id.js";

const SNAPSHOT: Snapshot = { names: ["alpha", "beta"], catalog: [], slots: [], listed: [] };

/** The entries C gives for a model that both offer. */
function contested(model: string): Entry[] {
  return ["alpha", "beta"].map((provider) => ({ id: `${provider}:${model}`, name: model, stated: model, source: { provider, model } }) as Entry);
}

/** A listing whose questions wait until `answer` settles the oldest one. */
function asked() {
  const waiting: { model: string; settle: (foreseen: Foreseen) => void }[] = [];
  const told: string[][] = [];
  const listing: Listing = new Listing(
    (model) => new Promise((settle) => waiting.push({ model, settle })),
    () => told.push(listing.entries.map(({ id }) => id)),
  );
  const answer = async (foreseen: Foreseen): Promise<string> => {
    const { model, settle } = waiting.shift()!;
    settle(foreseen);
    await new Promise((resolve) => setImmediate(resolve));
    return model;
  };
  return { listing, told, answer, waiting };
}

describe("the list of models OpenCode is told", () => {
  it("holds the plain id of those a prompt would be answered for, and is told once it is whole", async () => {
    const { listing, told, answer } = asked();
    listing.tell([...contested("one"), ...contested("two")], SNAPSHOT);

    expect([await answer("refused"), told, await answer("asked")]).toEqual(["one", [["alpha:one", "beta:one", "alpha:two", "beta:two", "two"]], "two"]);
    expect(listing.isUnsure).toBe(false);
  });

  it("asks nothing again while nothing it was read from changed, and everything once who served a model did", async () => {
    const { listing, told, answer, waiting } = asked();
    listing.tell(contested("one"), SNAPSHOT);
    await answer("unread");
    listing.tell(contested("one"), { ...SNAPSHOT });
    expect([waiting.length, listing.isUnsure]).toEqual([0, true]);

    listing.again();
    await answer("asked");
    expect([listing.isUnsure, told]).toEqual([false, [["alpha:one", "beta:one"], ["alpha:one", "beta:one", "one"]]]);
  });

  it("ends at what was told last when that came while it asked", async () => {
    const { listing, told, answer } = asked();
    listing.tell(contested("one"), SNAPSHOT);
    listing.tell(contested("two"), SNAPSHOT);
    const settled = listing.settled();

    expect([await answer("asked"), await answer("asked")]).toEqual(["one", "two"]);
    await settled;
    expect(told.at(-1)).toEqual(["alpha:two", "beta:two", "two"]);
  });

  it("changes no more once it was stopped, which waits for the question that runs", async () => {
    const { listing, told, answer } = asked();
    listing.tell(contested("one"), SNAPSHOT);
    listing.stop();
    let isSettled = false;
    void listing.settled().then(() => (isSettled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(isSettled).toBe(false);

    await answer("asked");
    expect([isSettled, told]).toEqual([true, []]);
  });
});
