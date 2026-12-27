/**
 * Has C keep in a file what it is told, by one call at a time, for which what is told meanwhile waits as one. Nobody waits for it but
 * who asks.
 *
 * @implNote Each call takes one of the few workers that every request needs too, for as long as another program holds the file.
 */
export class OneAtATime<Told> {
  readonly #keep: (told: Told) => Promise<string | null>;
  readonly #joined: (waiting: Told, told: Told) => Told;
  readonly #warn: (message: string) => void;
  #waiting: { readonly told: Told } | undefined;
  #running: Promise<void> | undefined;
  #warned: string | undefined;

  /** `keep` answers what went wrong and never fails, null for nothing; `joined` what is to wait in place of the two. */
  constructor(keep: (told: Told) => Promise<string | null>, joined: (waiting: Told, told: Told) => Told, warn: (message: string) => void) {
    this.#keep = keep;
    this.#joined = joined;
    this.#warn = warn;
  }

  tell(told: Told): void {
    this.#waiting = { told: this.#waiting === undefined ? told : this.#joined(this.#waiting.told, told) };
    this.#running ??= this.#keptInTurn();
  }

  /** Settles once all that was told is kept: a call that still runs keeps its library loaded. */
  async ended(): Promise<void> {
    await this.#running;
  }

  async #keptInTurn(): Promise<void> {
    while (this.#waiting !== undefined) {
      const { told } = this.#waiting;
      this.#waiting = undefined;
      this.#noted(await this.#keep(told));
    }
    this.#running = undefined;
  }

  /** Tells the log what went wrong, once until something else does or it went well. */
  #noted(wrong: string | null): void {
    if (wrong !== null && wrong !== this.#warned) this.#warn(wrong);
    this.#warned = wrong ?? undefined;
  }
}
