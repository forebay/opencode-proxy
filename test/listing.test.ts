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

function full(model: string, provider: string): Entry[] {
  return offered(model, { [provider]: 1 }).map((entry) => ({ ...entry, id: `${provider}:${model}`, name: `${model} (${provider})` }));
}

function told(listed = new Map<string, Entry>()) {
  const changes: string[][] = [];
  const listing: Listing = new Listing(listed, () => changes.push(listing.entries.map(({ id }) => id)));
  const shown = (): unknown[] => listing.entries.map(({ id, name, context }) => [id, name, context]);
  return { listing, changes, shown };
}

const ALL = ["alpha", "beta"];
const PLAIN = ["one", "one (choose a provider)", 200];
const EACH = [["alpha:one", "one (alpha)", 1000], ["beta:one", "one (beta)", 200]];

describe("the list of models OpenCode is told", () => {
  it("holds a model of several providers for each and by its own id, with the smallest size, and says there that one has to be chosen", () => {
    const { listing, shown } = told();
    listing.tell(offered("one", { alpha: 1000, beta: 200 }), ALL);
    expect(shown()).toEqual([...EACH, PLAIN]);
  });

  it("holds no id of its own for a model whose id means a provider by its beginning", () => {
    const { listing, changes } = told();
    listing.tell([...offered("alpha:one", { alpha: 1000, beta: 200 }), ...offered("gamma:one", { alpha: 1000, beta: 200 })], ALL);
    expect(changes.at(-1)).toEqual(["alpha:alpha:one", "beta:alpha:one", "alpha:gamma:one", "beta:gamma:one", "gamma:one"]);
  });

  it("keeps each id where it was as providers come and go, with what is known of it last", () => {
    const { listing, shown } = told();
    listing.tell(offered("one", { alpha: 1000 }), ALL);
    listing.tell(offered("one", { alpha: 1000, beta: 200 }), ALL);
    expect(shown()).toEqual([PLAIN, ...EACH]);

    listing.tell(offered("one", { beta: 100 }), ALL);
    expect(shown()).toEqual([["one", "one", 100], EACH[0], ["beta:one", "one (beta)", 100]]);

    listing.tell([], ALL);
    expect(shown()).toEqual([["one", "one", 100], EACH[0], ["beta:one", "one (beta)", 100]]);
  });

  it("is told anew only when it changed, which a provider that goes is no reason for", () => {
    const { listing, changes } = told();
    for (let read = 0; read < 3; read += 1) listing.tell(offered("one", { alpha: 1000 }), ALL);
    listing.tell([], ALL);
    listing.tell(offered("one", { alpha: 1000 }), ALL);
    expect(changes).toEqual([["one"]]);
  });

  it("goes on from what was listed before it in the process", () => {
    const listed = new Map<string, Entry>();
    told(listed).listing.tell(offered("one", { alpha: 1000 }), ALL);
    const { listing, changes } = told(listed);
    listing.tell(offered("two", { alpha: 1000 }), ALL);
    expect(changes).toEqual([["one", "two"]]);
  });

  it.each<[string, Entry[], Entry[], string[], string]>([
    [
      "whose name it begins with comes",
      offered("beta:one", { alpha: 1 }),
      [...full("beta:one", "alpha"), ...offered("one", { beta: 1 })],
      ALL,
      "beta:one was listed for beta:one of alpha and now means one of beta: pick alpha:beta:one or one with /models, then send the prompt again",
    ],
    [
      "whose name it begins with comes, whose model has no other id",
      offered("beta:one", { alpha: 1 }),
      [...full("beta:one", "alpha"), ...offered("one", { alpha: 1, beta: 1 })],
      ALL,
      "beta:one was listed for beta:one of alpha and now means one of beta: pick alpha:beta:one with /models, then send the prompt again, or close every window and start again to use one of beta",
    ],
    [
      "whose name it begins with comes, which does not offer it",
      offered("beta:one", { alpha: 1, gamma: 1 }),
      [...full("beta:one", "alpha"), ...full("beta:one", "gamma"), ...offered("two", { beta: 1 })],
      [...ALL, "gamma"],
      "beta:one was listed for beta:one of alpha and beta:one of gamma and now means one of beta: pick alpha:beta:one or gamma:beta:one with /models, then send the prompt again",
    ],
  ])("says why nobody is asked for an id once a provider %s", (_which, before, after, providers, why) => {
    const { listing, shown } = told();
    listing.tell(before, before.map(({ source }) => source.provider));
    const [was] = shown();
    expect(listing.turned("beta:one")).toBeUndefined();

    listing.tell(after, providers);

    expect(listing.turned("beta:one")).toBe(why);
    expect(shown()).toContainEqual(was);
  });

  it("says so also once the provider it begins with the name of comes with no model at all", () => {
    const { listing } = told();
    const read = offered("beta:one", { alpha: 1 });
    listing.tell(read, ["alpha"]);
    listing.tell(read, ALL);

    expect(listing.turned("beta:one")).toContain("was listed for beta:one of alpha and now means one of beta: pick alpha:beta:one with");
  });

  it("says why nobody is asked for a full id once its provider is no more after a new host, and another names a model so", () => {
    const listed = new Map<string, Entry>();
    told(listed).listing.tell(offered("one", { alpha: 1, beta: 1 }), ALL);
    const { listing, shown } = told(listed);
    const before = shown();
    expect(listing.turned("beta:one")).toBeUndefined();

    listing.tell(offered("beta:one", { alpha: 1 }), ["alpha"]);

    expect(listing.turned("beta:one")).toBe("beta:one was listed for one of beta and now means beta:one of alpha: pick alpha:beta:one with /models, then send the prompt again");
    expect(shown()).toEqual([...before, ["alpha:beta:one", "beta:one (alpha)", 1]]);
  });
});
