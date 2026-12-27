import { isDeepStrictEqual } from "node:util";
import { fullId, isOwnId, ownIdsOf, type Entry } from "./own-id.js";
import { turnedText } from "./refusals.js";
import type { ModelSource } from "./services.js";

/** Raised with every change of what is kept, so that no version takes over what another left. */
const LISTED = Symbol.for("opencode-proxy listed 1");

/**
 * What was listed so far in this process by the proxy whose folder that is.
 * @implNote A loader replaces its host within one process, which loads this module anew, so a variable of the module would forget it.
 */
export function listedIn(folder: string): Map<string, Entry> {
  const holder = globalThis as { [LISTED]?: Map<string, Map<string, Entry>> };
  const folders = (holder[LISTED] ??= new Map());
  if (!folders.has(folder)) folders.set(folder, new Map());
  return folders.get(folder)!;
}

function byFullId(entry: Entry): Entry {
  return { ...entry, id: fullId(entry.source), name: `${entry.stated} (${entry.source.provider})` };
}

/** Whether two entries of one id mean the same model. */
function isSameMeaning(one: Entry, other: Entry): boolean {
  return isOwnId(one) ? isOwnId(other) : !isOwnId(other) && one.source.provider === other.source.provider;
}

/**
 * The models OpenCode is told of: C's entries, beside them each model of several providers by its own id, and whatever was listed before.
 * @implNote OpenCode sends nothing for an id it does not list: it ends the prompt, or silently takes another model, also another vendor's.
 * So who picked an id is refused by this proxy, with the reason, once nobody can be asked for it. For the same reason an id keeps the
 * meaning it was listed with first: C reads one that begins with a provider's name as that provider's, whoever's it was until that came.
 */
export class Listing {
  readonly #listed: Map<string, Entry>;
  readonly #changed: () => void;
  readonly #named = new Set<string>();
  /** Every provider since the host started, as C goes on reading an id by the name of one that left. */
  readonly #providers = new Set<string>();
  #read: readonly Entry[] = [];
  #entries: readonly Entry[];

  /** `changed` is called whenever the entries are others than before. */
  constructor(listed: Map<string, Entry>, changed: () => void) {
    this.#listed = listed;
    this.#changed = changed;
    this.#entries = [...listed.values()];
  }

  get entries(): readonly Entry[] {
    return this.#entries;
  }

  /** What was listed last by this id, or for it when it is a full one, once its provider offers that no more. */
  goneBy(id: string): Entry | undefined {
    const held = this.#listed.get(id) ?? [...this.#listed.values()].find(({ source }) => fullId(source) === id);
    return this.#read.some((entry) => isDeepStrictEqual(entry.source, held?.source)) ? undefined : held;
  }

  /** Why nobody is asked for this id, once it would mean another model than the one it was listed for. */
  turned(id: string): string | undefined {
    const held = this.#listed.get(id);
    if (held === undefined) return undefined;
    const now = this.#othersMeantBy(held);
    return now.length === 0 ? undefined : turnedText(held, now, this.#listed, this.#read);
  }

  /** Lists the model of this full id, once a provider offers it, also while that one does alone. */
  name(id: string): void {
    if (this.#named.has(id)) return;
    this.#named.add(id);
    this.#list(this.#read);
  }

  /**
   * Lists what was read of the providers, which every request reads, so nothing is made of it unless it changed.
   * @implNote What went keeps its place and its last sizes. A full id C lists no more follows its model while that is offered.
   */
  tell(read: readonly Entry[], providers: readonly string[]): void {
    if (isDeepStrictEqual(read, this.#read) && providers.every((provider) => this.#providers.has(provider))) return;
    this.#read = read;
    for (const provider of providers) this.#providers.add(provider);
    this.#list(read);
  }

  #list(read: readonly Entry[]): void {
    for (const entry of read) {
      const id = fullId(entry.source);
      if (this.#listed.has(id) || this.#named.has(id) || !this.#mayStandFor(entry)) this.#keep(byFullId(entry));
    }
    for (const entry of [...read, ...ownIdsOf(read)]) this.#keep(entry);
    const entries = [...this.#listed.values()];
    if (isDeepStrictEqual(entries, this.#entries)) return;
    this.#entries = entries;
    this.#changed();
  }

  #keep(entry: Entry): void {
    if (this.#mayStandFor(entry)) this.#listed.set(entry.id, entry);
  }

  /** Whether the id of the entry means its model, to C and to who picked it before. */
  #mayStandFor(entry: Entry): boolean {
    const held = this.#listed.get(entry.id);
    return (held === undefined || isSameMeaning(held, entry)) && !(isOwnId(entry) && this.#readAsFullId(entry.id).length > 0);
  }

  /** The model an id is of each provider it begins with the name of. */
  #readAsFullId(id: string): readonly ModelSource[] {
    return [...this.#providers].filter((provider) => id.startsWith(`${provider}:`)).map((provider) => ({ provider, model: id.slice(provider.length + 1) }));
  }

  #othersMeantBy(held: Entry): readonly ModelSource[] {
    const full = this.#readAsFullId(held.id);
    if (isOwnId(held)) return full;
    if (full.some(({ provider }) => provider === held.source.provider)) return [];
    return [...full, ...this.#read.filter(({ source }) => source.model === held.id).map(({ source }) => source)];
  }
}
