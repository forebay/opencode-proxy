import { messageOf } from "./error-message.js";
import { OneAtATime, settledWithin } from "./one-at-a-time.js";
import type { Handle, Routing } from "./services.js";

/** How long a request waits for a file that was never read. */
const READ_MILLISECONDS = 2000;
/** After how many waits in vain a request waits for a file that opened since alone, so that one that never opens costs it little. */
const VAIN_WAITS = 3;
const REOPENED_MILLISECONDS = 100;

/** C's record of who served each model last, which its steps read and add to in memory, and the file it is kept in. */
export class ServedRecord {
  readonly #routing: Routing;
  readonly #file: string;
  readonly #warn: (message: string) => void;
  readonly #turns: OneAtATime<true>;
  readonly #firstRead: Promise<void>;
  #setRead: () => void = () => undefined;
  #heard: () => void = () => undefined;
  #isRead = false;
  #isUnreadTold = false;
  #vainWaits = 0;
  #servers: Handle | undefined;

  private constructor(routing: Routing, file: string, warn: (message: string) => void, servers: Handle) {
    this.#routing = routing;
    this.#file = file;
    this.#warn = warn;
    this.#servers = servers;
    this.#firstRead = new Promise((resolve) => {
      this.#setRead = resolve;
    });
    this.#turns = new OneAtATime<true>(() => this.#problemKeeping(servers), () => true, (wrong) => this.#told(wrong));
    this.keep();
  }

  static async opened(routing: Routing, file: string, warn: (message: string) => void): Promise<ServedRecord> {
    return new ServedRecord(routing, file, warn, await routing.servers_open({}));
  }

  /**
   * Settles once the file was read, or after one more try or two seconds without that; after three such waits within a tenth of a second.
   * @implNote A step that does not know what the file says may send a prompt to a provider the user did not choose.
   */
  async read(): Promise<void> {
    if (this.#isRead || this.#servers === undefined) return;
    const bound = this.#vainWaits < VAIN_WAITS ? READ_MILLISECONDS : REOPENED_MILLISECONDS;
    const isSettled = await settledWithin(Promise.race([this.#firstRead, this.#turns.tell(true)]), bound);
    if (!isSettled) this.#told(`the file ${this.#file} was not read within ${bound} ms, so it is not known which provider served a model before`);
    if (!this.#isRead) this.#vainWaits++;
  }

  /** What a step is handed, undefined once it was released. */
  get servers(): Handle | undefined {
    return this.#servers;
  }

  /** Calls `heard` from now on whenever the record took in what the file says. */
  onRead(heard: () => void): void {
    this.#heard = heard;
  }

  /** Has what steps learned written and what other proxies wrote read, which nobody waits for. */
  keep(): void {
    if (this.#servers !== undefined) void this.#turns.tell(true);
  }

  /**
   * Has the last of it kept, tried once more when that failed, for that many milliseconds at most.
   * @implNote After that the record is left to its library's unload, which frees it safely only under a call that has begun to run.
   */
  async release(milliseconds: number): Promise<void> {
    const servers = this.#servers;
    const end = performance.now() + milliseconds;
    this.#servers = undefined;
    if (!(await this.#turns.stopped(milliseconds))) return;
    if (this.#turns.hasFailed) void this.#turns.tell(true);
    if (await this.#turns.stopped(end - performance.now())) servers?.release();
  }

  async #problemKeeping(servers: Handle): Promise<string | null> {
    try {
      const { unkept, is_read } = await this.#routing.keep_servers({ argument: { servers, record_file: this.#file, now: Date.now() } });
      if (is_read === 1) {
        this.#isRead = true;
        this.#heard();
        this.#setRead();
      }
      return unkept;
    } catch (error) {
      return `which provider served a model is not kept: ${messageOf(error)}`;
    }
  }

  /** Tells the log, but of a file that was never read once alone. */
  #told(wrong: string): void {
    if (!this.#isRead && this.#isUnreadTold) return;
    this.#isUnreadTold = true;
    this.#warn(wrong);
  }
}
