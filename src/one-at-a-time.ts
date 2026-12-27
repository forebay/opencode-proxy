/** Whether `waited` settled within that many milliseconds. */
export async function settledWithin(waited: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), milliseconds);
  });
  try {
    return await Promise.race([waited.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What waits for its turn, and what its call settles. */
interface Waiting<Told> {
  readonly told: Told;
  readonly kept: Promise<void>;
  readonly settle: () => void;
}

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
  #waiting: Waiting<Told> | undefined;
  #running: Promise<void> | undefined;
  #wrong: string | null = null;

  /** `keep` answers what went wrong and never fails, null for nothing; `joined` what is to wait in place of the two. */
  constructor(keep: (told: Told) => Promise<string | null>, joined: (waiting: Told, told: Told) => Told, warn: (message: string) => void) {
    this.#keep = keep;
    this.#joined = joined;
    this.#warn = warn;
  }

  /** Whether the last call that ended went wrong. */
  get hasFailed(): boolean {
    return this.#wrong !== null;
  }

  /** Settles once the call that takes this along ended, well or not. */
  tell(told: Told): Promise<void> {
    this.#waiting = this.#waiting === undefined ? this.#next(told) : { ...this.#waiting, told: this.#joined(this.#waiting.told, told) };
    const { kept } = this.#waiting;
    this.#running ??= this.#keptInTurn();
    return kept;
  }

  /**
   * Whether all that was told was tried within that many milliseconds; what waits then is dropped.
   * @implNote A call that still runs keeps its library loaded, so a stop waits, but not for a disk that never answers.
   */
  async stopped(milliseconds: number): Promise<boolean> {
    const isStopped = this.#running === undefined || (await settledWithin(this.#running, milliseconds));
    if (!isStopped) this.#waiting = undefined;
    return isStopped;
  }

  #next(told: Told): Waiting<Told> {
    let settle = (): void => undefined;
    const kept = new Promise<void>((resolve) => {
      settle = resolve;
    });
    return { told, kept, settle };
  }

  async #keptInTurn(): Promise<void> {
    while (this.#waiting !== undefined) {
      const { told, settle } = this.#waiting;
      this.#waiting = undefined;
      this.#noted(await this.#keep(told));
      settle();
    }
    this.#running = undefined;
  }

  /** Tells the log what went wrong, once until something else does or it went well. */
  #noted(wrong: string | null): void {
    if (wrong !== null && wrong !== this.#wrong) this.#warn(wrong);
    this.#wrong = wrong;
  }
}
