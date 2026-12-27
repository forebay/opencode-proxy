import type { AnthropicEnums } from "./services.js";

/** What the user is to read before the answer that begins, `isDue` telling whether that one is where they are told. */
export interface Told {
  readonly text: string;
  readonly isDue: () => boolean;
}

/** The first of them that is due with the answer that begins now, the others left to a later one. */
export function dueOf(tolds: readonly Told[]): string | undefined {
  return tolds.find(({ isDue }) => isDue())?.text;
}

type Event = Readonly<Record<string, unknown>> & { readonly kind: number };

/**
 * A provider's stream with the first text that is due as it begins before the first block, which every later block makes room
 * for: one that fails before leaves the text to the next.
 */
export class ToldFirst {
  readonly #tolds: readonly Told[];
  readonly #enums: AnthropicEnums;
  #text: string | undefined;

  constructor(tolds: readonly Told[], enums: AnthropicEnums) {
    this.#tolds = tolds;
    this.#enums = enums;
  }

  /** The events to write for one of the provider's. */
  before(event: unknown): readonly unknown[] {
    const given = event as Event;
    const kinds = this.#enums.forebay_ir_event_kind;
    if (given.kind === kinds.FOREBAY_IR_EVENT_MESSAGE_START) {
      this.#text = dueOf(this.#tolds);
      return this.#text === undefined ? [given] : [given, ...this.#block(this.#text)];
    }
    return this.#text !== undefined && typeof given.index === "number" && this.#isOfBlock(given.kind) ? [{ ...given, index: given.index + 1 }] : [given];
  }

  /** The text as a block of a whole answer. */
  static block(text: string, enums: AnthropicEnums): unknown {
    return { kind: enums.forebay_ir_block_kind.FOREBAY_IR_BLOCK_TEXT, text };
  }

  #isOfBlock(kind: number): boolean {
    const kinds = this.#enums.forebay_ir_event_kind;
    return kind >= kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_START && kind <= kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_STOP;
  }

  #block(text: string): readonly unknown[] {
    const kinds = this.#enums.forebay_ir_event_kind;
    return [
      { kind: kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_START, index: 0, block_kind: this.#enums.forebay_ir_block_kind.FOREBAY_IR_BLOCK_TEXT },
      { kind: kinds.FOREBAY_IR_EVENT_TEXT_DELTA, index: 0, text },
      { kind: kinds.FOREBAY_IR_EVENT_CONTENT_BLOCK_STOP, index: 0 },
    ];
  }
}
