import { messageOf } from "./error-message.js";
import { OneAtATime } from "./one-at-a-time.js";
import type { Handle, Routing } from "./services.js";

/** C's record of who served each model last, which its steps read and add to in memory, and the file it is kept in. */
export class ServedRecord {
  readonly #turns: OneAtATime<true>;
  readonly #firstReading: Promise<void>;
  #servers: Handle | undefined;

  private constructor(routing: Routing, file: string, warn: (message: string) => void, servers: Handle) {
    const keep = async (): Promise<string | null> => {
      try {
        return (await routing.keep_servers({ argument: { servers, record_file: file } })).unkept;
      } catch (error) {
        return `which provider served a model is not kept: ${messageOf(error)}`;
      }
    };
    this.#servers = servers;
    this.#turns = new OneAtATime<true>(keep, () => true, warn);
    this.#turns.tell(true);
    this.#firstReading = this.#turns.ended();
  }

  static async opened(routing: Routing, file: string, warn: (message: string) => void): Promise<ServedRecord> {
    return new ServedRecord(routing, file, warn, await routing.servers_open({}));
  }

  /** Settles once the file was read as the proxy started, or could not be. */
  async read(): Promise<void> {
    await this.#firstReading;
  }

  /** What a step is handed, undefined once it was released. */
  get servers(): Handle | undefined {
    return this.#servers;
  }

  /** Has what steps learned written and what other proxies wrote read, which nobody waits for. */
  keep(): void {
    if (this.#servers !== undefined) this.#turns.tell(true);
  }

  async release(): Promise<void> {
    const servers = this.#servers;
    this.#servers = undefined;
    await this.#turns.ended();
    servers?.release();
  }
}
