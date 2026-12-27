import { isDeepStrictEqual } from "node:util";
import type { Snapshot } from "./catalog.js";
import { contestedIds, withOwnIds, type Entry } from "./own-id.js";

/** What a prompt for a model would come to: a provider is asked, nobody is, or C wants the record of who served it read first. */
export type Foreseen = "asked" | "refused" | "unread";

interface Read {
  readonly entries: readonly Entry[];
  readonly snapshot: Snapshot;
  readonly contested: readonly string[];
}

/**
 * The models OpenCode is told of: C's entries, and beside them each model of several providers by its own id while a prompt for that id
 * would be answered.
 * @implNote OpenCode sends nothing for an id it does not list, so a session that goes on with such an id would end before anybody is asked.
 */
export class Listing {
  readonly #foresee: (model: string, snapshot: Snapshot) => Promise<Foreseen>;
  readonly #changed: () => void;
  #entries: readonly Entry[] = [];
  #read: Read | undefined;
  #isDue = false;
  #isUnsure = false;
  #isStopped = false;
  #running: Promise<void> | undefined;

  /** `foresee` never fails; `changed` is called whenever the entries are others than before. */
  constructor(foresee: (model: string, snapshot: Snapshot) => Promise<Foreseen>, changed: () => void) {
    this.#foresee = foresee;
    this.#changed = changed;
  }

  get entries(): readonly Entry[] {
    return this.#entries;
  }

  /** Whether an id is left out only because the record of who served it was never read. */
  get isUnsure(): boolean {
    return this.#isUnsure;
  }

  /**
   * Lists what was read of the providers.
   * @implNote Every request reads them, and asking C about each contested model takes a millisecond or so of the time all requests share.
   */
  tell(entries: readonly Entry[], snapshot: Snapshot): void {
    if (this.#read !== undefined && isDeepStrictEqual([this.#read.entries, this.#read.snapshot], [entries, snapshot])) return;
    this.#read = { entries, snapshot, contested: contestedIds(entries) };
    this.again();
  }

  /** Lists what was read last anew, as after a change of who served a model. */
  again(): void {
    if (this.#read === undefined || this.#isStopped) return;
    if (this.#read.contested.length === 0 && this.#running === undefined) return this.#keep(this.#read.entries);
    this.#isDue = true;
    this.#running ??= this.#listed().finally(() => (this.#running = undefined));
  }

  /** Settles once all that was told is listed. */
  async settled(): Promise<void> {
    await this.#running;
  }

  /** Has it change no more, which `settled` then waits for. */
  stop(): void {
    this.#isStopped = true;
  }

  async #listed(): Promise<void> {
    while (this.#isDue && !this.#isStopped) {
      this.#isDue = false;
      const { entries, snapshot, contested } = this.#read!;
      const foreseen: Foreseen[] = [];
      for (const model of contested) foreseen.push(await this.#foresee(model, snapshot));
      if (this.#isStopped) return;
      this.#isUnsure = foreseen.includes("unread");
      this.#keep(withOwnIds(entries, contested.filter((_model, index) => foreseen[index] === "asked")));
    }
  }

  #keep(entries: readonly Entry[]): void {
    if (isDeepStrictEqual(entries, this.#entries)) return;
    this.#entries = entries;
    this.#changed();
  }
}
