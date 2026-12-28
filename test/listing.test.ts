import { describe, expect, it } from "vitest";
import { Listing } from "../src/listing.js";
import type { Entry } from "../src/own-id.js";

/** The entries C gives for a model these providers offer, each with a context of its own. */
function offered(model: string, contexts: Readonly<Record<string, number>>): Entry[] {
  const providers = Object.keys(contexts);
  return providers.map((provider) => {
    const [id, name] = providers.length === 1 ? [model, model] : [`${provider}:${model}`, `${model} (${provider})`];
    return { id, name, stated: model, source: { provider, model }, has_context: 1, context: contexts[provider]! } as Entry;
  });
}

function told(listed = new Map<string, Entry>()) {
  const changes: string[][] = [];
  const listing: Listing = new Listing(listed, () => changes.push(listing.entries.map(({ id }) => id)));
  const shown = (): unknown[] => listing.entries.map(({ id, name, context }) => [id, name, context]);
  return { listing, changes, shown };
}

const PLAIN = ["one", "one (choose a provider)", 200];
const EACH = [["alpha:one", "one (alpha)", 1000], ["beta:one", "one (beta)", 200]];

describe("the list of models OpenCode is told", () => {
  it("holds a model of several providers for each and by its own id, with the smallest size, and says there that one has to be chosen", () => {
    const { listing, shown } = told();
    listing.tell(offered("one", { alpha: 1000, beta: 200 }));
    expect(shown()).toEqual([...EACH, PLAIN]);
  });

  it("holds a model whose own id has a colon by its full ones alone, whoever is there", () => {
    const { listing, changes, shown } = told();
    listing.tell(offered("alpha:one", { beta: 200 }));
    expect(shown()).toEqual([["beta:alpha:one", "alpha:one (beta)", 200]]);

    listing.tell([...offered("alpha:one", { alpha: 1000, beta: 200 }), ...offered("one", { alpha: 1000 })]);
    expect(changes.at(-1)).toEqual(["beta:alpha:one", "alpha:alpha:one", "one"]);
  });

  it("keeps each id where it was as providers come and go, with what is known of it last", () => {
    const { listing, shown } = told();
    listing.tell(offered("one", { alpha: 1000 }));
    listing.tell(offered("one", { alpha: 1000, beta: 200 }));
    expect(shown()).toEqual([PLAIN, ...EACH]);

    listing.tell(offered("one", { beta: 100 }));
    expect(shown()).toEqual([["one", "one", 100], EACH[0], ["beta:one", "one (beta)", 100]]);

    listing.tell([]);
    expect(shown()).toEqual([["one", "one", 100], EACH[0], ["beta:one", "one (beta)", 100]]);
  });

  it("is told anew only when it changed, which a provider that goes is no reason for", () => {
    const { listing, changes } = told();
    for (let read = 0; read < 3; read += 1) listing.tell(offered("one", { alpha: 1000 }));
    listing.tell([]);
    listing.tell(offered("one", { alpha: 1000 }));
    expect(changes).toEqual([["one"]]);
  });

  it("goes on from what was listed before it in the process", () => {
    const listed = new Map<string, Entry>();
    told(listed).listing.tell(offered("one", { alpha: 1000 }));
    const { listing, changes } = told(listed);
    listing.tell(offered("two", { alpha: 1000 }));
    expect(changes).toEqual([["one", "two"]]);
  });
});
