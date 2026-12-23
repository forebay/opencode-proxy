import { isDeepStrictEqual } from "node:util";
import { messageOf } from "./error-message.js";
import type { CatalogEventAnswer, CatalogEventArgument, CatalogModel, CatalogProvider, CatalogTimer, Handle, LogLine, Provider, Routing, RoutingEnums, RoutingProfile, Slot } from "./services.js";

/** What routing reads of the providers as the catalog stands. */
export interface Snapshot {
  readonly names: string[];
  readonly byName: ReadonlyMap<string, Provider>;
  readonly catalog: readonly CatalogProvider[];
  readonly slots: readonly Slot[];
  /** The models as a listing tells them. */
  readonly listed: readonly CatalogModel[];
}

export interface CatalogOptions {
  readonly providers: () => Provider[];
  readonly routing: Routing;
  readonly enums: RoutingEnums;
  readonly profile: RoutingProfile;
  readonly settings: unknown;
  /** The plugin that provides the implementation, undefined once it is no longer offered. */
  readonly pluginOf: (provider: Provider) => string | undefined;
  /** The plugins the user switched off by now. */
  readonly switchedOff: () => Promise<ReadonlySet<string>>;
  readonly writeLog: (lines: readonly LogLine[]) => void;
  readonly now: () => number;
}

/** How often it is looked whether a provider that is withheld was switched on again. */
const SWITCHED_ON_LOOK_MILLISECONDS = 2_000;

type EventFacts = Omit<CatalogEventArgument, "catalog" | "now">;

function detailOrMessageOf(error: unknown): string {
  const detail = (error as { detail?: unknown } | null | undefined)?.detail;
  if (typeof detail === "string") return detail;
  return messageOf(error);
}

function isOutOfMemory(error: unknown, enums: RoutingEnums): boolean {
  return (error as { status?: unknown } | null | undefined)?.status === enums.weivel_status.WEIVEL_STATUS_OUT_OF_MEMORY;
}

function timerKey(kind: number, round: number): string {
  return `${kind}:${round}`;
}

/** Each model as the first provider that offers it stated it, by its id, as C's entries take the first. */
function statedModels(providers: readonly CatalogProvider[]): Map<string, CatalogModel> {
  const stated = new Map<string, CatalogModel>();
  for (const model of providers.flatMap(({ models }) => models ?? [])) if (!stated.has(model.id)) stated.set(model.id, model);
  return stated;
}

/** C's entries as a listing tells them, a size its provider did not state left out, since C fills in the settings'. */
function listedModels(entries: readonly CatalogModel[], stated: ReadonlyMap<string, CatalogModel>): CatalogModel[] {
  return entries.map((entry) => ({
    ...entry,
    has_context: Number(stated.get(entry.id)?.context) > 0 ? 1 : 0,
    has_output: stated.get(entry.id)?.has_output === 1 ? 1 : 0,
  }));
}

/**
 * The providers' models, kept by forebay-library's catalog object: this performs the asks it names, sets and clears
 * the timers it names and parks each request on the round it names until it lists that round as released.
 */
export class Catalog {
  readonly #options: CatalogOptions;
  readonly #handle: Handle;
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #parked = new Map<number, (() => void)[]>();
  readonly #names = new WeakMap<Provider, string>();
  /** The provider each plugin's implementation answered to be. */
  readonly #answeredBy = new Map<string, string>();
  readonly #listeners = new Set<() => void>();
  readonly #assumed = new Set<string>();
  #withheld: ReadonlySet<string> = new Set();
  #looking: NodeJS.Timeout | undefined;
  #entries: readonly CatalogModel[] = [];
  #byName = new Map<string, Provider>();
  #named = 0;
  #released = false;

  private constructor(options: CatalogOptions, handle: Handle) {
    this.#options = options;
    this.#handle = handle;
  }

  static async opened(options: CatalogOptions): Promise<Catalog> {
    const { catalog, timers } = await options.routing.catalog_open({ argument: { now: options.now(), profile: options.profile, settings: options.settings } });
    const opened = new Catalog(options, catalog);
    opened.#timed(timers);
    return opened;
  }

  /** The snapshot a request reads, once it reported READ and waited on the round C named. */
  async current(): Promise<Snapshot> {
    await this.#requested(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
    return this.#read();
  }

  /** The snapshot as it stands, an open round not waited on: a step that needs that round answers refresh models. */
  async standing(): Promise<Snapshot> {
    await this.#reported(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
    return this.#read();
  }

  /**
   * Has routing take the providers switched off by now for ones that are not there, from the next read on.
   * @implNote OpenCode lists models without asking for them, so one switched on again is looked for while it is withheld.
   */
  async withheld(): Promise<void> {
    this.#withheld = await this.#options.switchedOff();
    this.#lookLater();
  }

  /**
   * Has routing see which implementations are offered now, as a provider joins or leaves, so one that comes and goes
   * between two requests still counts as offered in this session.
   */
  noticed(): void {
    void this.#reported(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
  }

  /** The snapshot after a step found no model, once it reported NO_MODEL and waited on the round C named. */
  async refreshed(): Promise<Snapshot> {
    await this.#requested(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_NO_MODEL);
    return this.#read();
  }

  /** The models as they were last read, the settings' sizes standing in for those no provider stated. */
  get entries(): readonly CatalogModel[] {
    return this.#entries;
  }

  /** The provider the plugin answered to be, as the model map and the listing name it; its own name until it answered. */
  nameOf(plugin: string): string {
    return this.#answeredBy.get(plugin) ?? plugin;
  }

  /** Calls `listener` whenever `entries` changed, until the answered function is called. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#listeners.clear();
    clearTimeout(this.#looking);
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const waiters of this.#parked.values()) waiters.forEach((resume) => resume());
    this.#parked.clear();
    this.#handle.release();
  }

  /**
   * The names of the implementations offered now, in order, each named once for as long as it lives.
   * @implNote Only the implementations offered now are held by name, so one that left can be collected.
   */
  #offered(): string[] {
    const offered = this.#options.providers().filter((provider) => !this.#isWithheld(provider)).map((provider) => {
      let name = this.#names.get(provider);
      if (name === undefined) {
        this.#named += 1;
        name = `implementation-${this.#named}`;
        this.#names.set(provider, name);
      }
      return [name, provider] as const;
    });
    this.#byName = new Map(offered);
    return offered.map(([name]) => name);
  }

  #isWithheld(provider: Provider): boolean {
    const plugin = this.#options.pluginOf(provider);
    return plugin === undefined || this.#withheld.has(plugin);
  }

  #lookLater(): void {
    if (this.#released || this.#looking !== undefined || !this.#options.providers().some((provider) => this.#isWithheld(provider))) return;
    this.#looking = setTimeout(() => {
      this.#looking = undefined;
      void this.#lookedAgain().catch(() => this.#lookLater());
    }, SWITCHED_ON_LOOK_MILLISECONDS);
    this.#looking.unref();
  }

  async #lookedAgain(): Promise<void> {
    const before = this.#withheld;
    await this.withheld();
    if (!this.#released && !isDeepStrictEqual(before, this.#withheld)) await this.standing();
  }

  async #read(): Promise<Snapshot> {
    if (this.#released) throw new Error("the catalog was released, so the proxy is stopping");
    const read = await this.#options.routing.catalog_read({ argument: { catalog: this.#handle } });
    const names = read.providers.map((answer) => answer.provider);
    const byName = new Map<string, Provider>();
    read.implementations.forEach((implementation, index) => {
      const provider = this.#byName.get(implementation);
      if (provider === undefined) return;
      byName.set(names[index]!, provider);
      const plugin = this.#options.pluginOf(provider);
      if (plugin !== undefined) this.#answeredBy.set(plugin, names[index]!);
    });
    const listed = listedModels(read.entries, statedModels(read.providers));
    this.#keep(read.entries, listed);
    return { names, byName, catalog: read.providers, slots: read.slots, listed };
  }

  #keep(entries: readonly CatalogModel[], listed: readonly CatalogModel[]): void {
    this.#warnOfAssumedWindows(entries, listed);
    if (isDeepStrictEqual(entries, this.#entries)) return;
    this.#entries = entries;
    for (const listener of this.#listeners) listener();
  }

  /** Logs once of each model that the window OpenCode is told is the setting's. */
  #warnOfAssumedWindows(entries: readonly CatalogModel[], listed: readonly CatalogModel[]): void {
    entries.forEach(({ id, context }, index) => {
      if (listed[index]!.has_context === 1 || this.#assumed.has(id)) return;
      this.#assumed.add(id);
      this.#warn(`${id}: its provider does not say how large its context is, so OpenCode is told ${context} tokens, the setting routing.defaultContext`);
    });
  }

  /** Performs what an event no request waits on answered, then reads the models, so a change is told without a request. */
  async #settled(answer: CatalogEventAnswer): Promise<void> {
    this.#acted(answer);
    await this.#read().catch((error: unknown) => {
      if (!this.#released) this.#warn(error);
    });
  }

  async #requested(kind: number): Promise<void> {
    await (await this.#reported(kind))?.waited;
  }

  /** Reports a request's event and does what C answers, the round it names left to its caller to wait on. */
  async #reported(kind: number): Promise<{ readonly waited: Promise<void> } | undefined> {
    if (this.#released) return undefined;
    let answer: CatalogEventAnswer;
    try {
      answer = await this.#event({ kind, implementations: this.#offered() });
    } catch (error) {
      this.#warn(error);
      return undefined;
    }
    if (this.#released) return undefined;
    const waited = answer.wait_round === 0 ? Promise.resolve() : this.#waitedOn(answer.wait_round);
    this.#acted(answer);
    return { waited };
  }

  #event(facts: EventFacts): Promise<CatalogEventAnswer> {
    return this.#options.routing.catalog_event({ argument: { catalog: this.#handle, now: this.#options.now(), ...facts } });
  }

  #waitedOn(round: number): Promise<void> {
    if (this.#released) return Promise.resolve();
    return new Promise((resume) => {
      const waiters = this.#parked.get(round) ?? [];
      waiters.push(resume);
      this.#parked.set(round, waiters);
    });
  }

  #acted(answer: CatalogEventAnswer): void {
    if (this.#released) return;
    this.#options.writeLog(answer.log);
    this.#timed(answer.timers);
    for (const implementation of answer.asks) void this.#asked(answer.ask_round, implementation);
    for (const round of answer.released) {
      this.#parked.get(round)?.forEach((resume) => resume());
      this.#parked.delete(round);
    }
  }

  #timed(timers: readonly CatalogTimer[]): void {
    for (const { change, kind, round, due } of timers) {
      const key = timerKey(kind, round);
      clearTimeout(this.#timers.get(key));
      this.#timers.delete(key);
      if (change !== this.#options.enums.forebay_catalog_timer_change.FOREBAY_CATALOG_SET) continue;
      const timer = setTimeout(() => {
        this.#timers.delete(key);
        void this.#fired(kind, round);
      }, Math.max(0, due - this.#options.now()));
      timer.unref();
      this.#timers.set(key, timer);
    }
  }

  /**
   * @implNote Only an OUT_OF_MEMORY is reported again, at once: nothing else would close the round or re-set the
   * period. Any other refusal is the host's misuse, logged once.
   */
  async #fired(kind: number, round: number): Promise<void> {
    if (this.#released) return;
    const facts = kind === this.#options.enums.forebay_catalog_timer_kind.FOREBAY_CATALOG_PERIOD ? { implementations: this.#offered() } : {};
    let answer: CatalogEventAnswer;
    try {
      answer = await this.#event({ kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_TIMER, timer: kind, round, ...facts });
    } catch (error) {
      this.#warn(error);
      if (isOutOfMemory(error, this.#options.enums)) setImmediate(() => void this.#fired(kind, round));
      return;
    }
    if (!this.#released) await this.#settled(answer);
  }

  async #asked(round: number, implementation: string): Promise<void> {
    let facts: EventFacts;
    try {
      const { provider } = await this.#byName.get(implementation)!.models({});
      facts = { kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_ANSWERED, round, implementation, models: provider };
    } catch (error) {
      facts = { kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_ANSWERED, round, implementation, failed: 1, message: detailOrMessageOf(error) };
    }
    if (this.#released) return;
    const answer = await this.#event(facts).catch((error: unknown) => this.#failed(facts, error));
    if (answer !== undefined && !this.#released) await this.#settled(answer);
  }

  /**
   * Reports the answer `refused` stopped as failed, so its provider is asked again after the usual pause; C's refusal of
   * that too means it settled the ask itself, and only the first refusal is logged.
   */
  async #failed(facts: EventFacts, refused: unknown): Promise<CatalogEventAnswer | undefined> {
    const { kind, round, implementation } = facts;
    try {
      return await this.#event({ kind, round, implementation, failed: 1, message: detailOrMessageOf(refused) });
    } catch {
      this.#warn(refused);
      return undefined;
    }
  }

  #warn(error: unknown): void {
    try {
      this.#options.writeLog([{ level: this.#options.enums.forebay_log_level.FOREBAY_LOG_WARN, message: detailOrMessageOf(error) }]);
    } catch {
      // A warning that cannot be written must not turn a handled refusal into an unhandled rejection.
    }
  }
}
