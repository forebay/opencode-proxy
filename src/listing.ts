import { isDeepStrictEqual } from "node:util";
import { byFullId, fullId, ownIdsOf, unambiguous, type Entry } from "./own-id.js";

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

/**
 * The models OpenCode is told of: C's entries, beside them each model of several providers by its own id, the slots that
 * are picked like models, and whatever was listed before.
 * @implNote OpenCode sends nothing for an id it does not list: it ends the prompt, or silently takes another model, also another vendor's.
 * So who picked an id is refused by this proxy, with the reason, once nobody can be asked for it.
 */
export class Listing {
  readonly #listed: Map<string, Entry>;
  readonly #changed: () => void;
  readonly #named = new Set<string>();
  #read: readonly Entry[] = [];
  #slots: readonly Entry[] = [];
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

  /** Whether the id was listed as the name of a slot. */
  isSlot(id: string): boolean {
    return this.#listed.get(id)?.isSlot === true;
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
  tell(read: readonly Entry[], slots: readonly Entry[] = []): void {
    if (isDeepStrictEqual([read, slots], [this.#read, this.#slots])) return;
    this.#read = read;
    this.#slots = slots;
    this.#list(read);
  }

  #list(read: readonly Entry[]): void {
    for (const entry of read) {
      const id = fullId(entry.source);
      if (this.#listed.has(id) || this.#named.has(id)) this.#keep(byFullId(entry));
    }
    for (const entry of [...read.map(unambiguous), ...ownIdsOf(read)]) this.#keep(entry);
    for (const entry of this.#slots) this.#listed.set(entry.id, entry);
    const entries = [...this.#listed.values()];
    if (isDeepStrictEqual(entries, this.#entries)) return;
    this.#entries = entries;
    this.#changed();
  }

  /** @implNote The name of a slot never comes to mean a model by itself: who picked it chose what the user put there. */
  #keep(entry: Entry): void {
    if (!this.isSlot(entry.id)) this.#listed.set(entry.id, entry);
  }
}
