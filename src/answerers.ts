import type { StepAnswer } from "./services.js";
import type { Told } from "./told-first.js";

/** That a model asked for by its own id moved to a provider. */
interface Move {
  readonly provider: string;
  readonly text: string;
  readonly readers: Set<string | undefined>;
}

/** The numbers of the two notices of who answers a model asked for by its own id. */
interface NoticeKinds {
  readonly FOREBAY_NOTICE_PROVIDER_CHANGED: number;
  readonly FOREBAY_NOTICE_PROVIDER_UNSURE: number;
}

/** The conversation whose user reads the answer. */
export interface Reader {
  readonly id: string | undefined;
}

/**
 * What the proxy remembers of who answers a model asked for by its own id, so that each reader is told once of another provider
 * than before, and of one that may not be the only one.
 */
export class Answerers {
  /** The provider each model moved to last. */
  readonly #moves = new Map<string, Move>();
  readonly #toldOfDoubt = new Set<string>();

  /**
   * Notes that the provider answers the model now, which another answered before.
   * @implNote C says so with one request alone, which may be one that nobody reads or that fails.
   */
  moved(model: string, provider: string, text: string): void {
    if (this.#moves.get(model)?.provider !== provider) this.#moves.set(model, { provider, text, readers: new Set() });
  }

  /** What a reader is told of the model's move to the provider, undefined when it moved to none or to another. */
  move(model: string, provider: string, { id }: Reader): Told | undefined {
    const move = this.#moves.get(model);
    if (move?.provider !== provider) return undefined;
    return { text: `${move.text}\n\n`, isDue: () => isFirst(move.readers, id) };
  }

  /** What a reader is told of another provider that may offer the model too. */
  doubt(model: string, provider: string, text: string, { id }: Reader): Told {
    return { text: `${text}\n\n`, isDue: () => isFirst(this.#toldOfDoubt, JSON.stringify([model, provider, id])) };
  }
}

function isFirst<Item>(told: Set<Item>, item: Item): boolean {
  const isNew = !told.has(item);
  told.add(item);
  return isNew;
}

/** What the reader of one request's answer is told of the provider that gives it, which is the one asked last. */
export class AnswererTold {
  readonly #answerers: Answerers;
  readonly #model: string | null;
  readonly #readerOf: () => Promise<Reader | undefined>;
  readonly #kinds: NoticeKinds;
  #asked: string | undefined;
  #doubt: string | undefined;
  #tolds: readonly Told[] = [];

  /** `readerOf` answers undefined for an answer no user reads, and is asked only when there is something to tell. */
  constructor(answerers: Answerers, model: string | null, readerOf: () => Promise<Reader | undefined>, kinds: NoticeKinds) {
    this.#answerers = answerers;
    this.#model = model;
    this.#readerOf = readerOf;
    this.#kinds = kinds;
  }

  get tolds(): readonly Told[] {
    return this.#tolds;
  }

  /** Reads what C says with a step that names a provider. */
  async stepped({ notices, provider }: Pick<StepAnswer, "notices" | "provider">): Promise<void> {
    const model = this.#model;
    if (typeof provider !== "string" || model === null) return;
    const textOf = (sought: number): string | undefined => notices.find(({ kind }) => kind === sought)?.text;
    const move = textOf(this.#kinds.FOREBAY_NOTICE_PROVIDER_CHANGED);
    if (move !== undefined) this.#answerers.moved(model, provider, move);
    this.#doubt = textOf(this.#kinds.FOREBAY_NOTICE_PROVIDER_UNSURE) ?? (this.#asked === provider ? this.#doubt : undefined);
    this.#asked = provider;
    this.#tolds = await this.#toldOf(model, provider);
  }

  async #toldOf(model: string, provider: string): Promise<readonly Told[]> {
    if (this.#doubt === undefined && this.#answerers.move(model, provider, { id: undefined }) === undefined) return [];
    const reader = await this.#readerOf();
    if (reader === undefined) return [];
    const move = this.#answerers.move(model, provider, reader);
    const doubt = this.#doubt === undefined ? undefined : this.#answerers.doubt(model, provider, this.#doubt, reader);
    return [move, doubt].filter((told) => told !== undefined);
  }
}
