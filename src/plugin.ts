import { join } from "node:path";
import type { PluginContext } from "@weivel/typescript/context";
import type { Paths } from "@weivel/typescript/standard";
import { Answerers } from "./answerers.js";
import { Catalog } from "./catalog.js";
import { messageOf } from "./error-message.js";
import type { Proxy } from "./fetch.js";
import { listedIn } from "./listing.js";
import { ANTHROPIC_ENUM_NAMES, LOG_ENUM_NAMES, CONNECTOR_ENUM_NAMES, ROUTING_ENUM_NAMES, type Anthropic, type Config, type Enums, type Log, type LogLine, type Connector, type Http, type Routing, type Session, type SessionPlan } from "./services.js";
import { settledWithin } from "./one-at-a-time.js";
import { ServedRecord } from "./served-record.js";
import { modelMapReader, readSettings } from "./settings.js";
import { setupOf, type OpencodePlugin } from "./setup.js";

const CONNECTOR_CAPABILITY = "forebay.connector";

/** The file of the plugin's own in which C keeps who served a model. */
const SERVED_FILE = "served.json";
/** How long a stop waits for that file, and before it for the requests still being answered. */
const STOP_MILLISECONDS = 3000;

/** The service OpenCode's in-process entry asks for: the `setup` of an OpenCode plugin. */
const OPENCODE_PLUGIN_SERVICE = "opencode-proxy:opencode-plugin";

interface Running {
  readonly catalog: Catalog;
  readonly servedRecord: ServedRecord;
  readonly settled: () => Promise<void> | undefined;
  readonly unregister: () => void;
  readonly unwatch: () => void;
}

/**
 * Epoch milliseconds that only run forward.
 * @implNote The catalog tells how long it waited for a provider by them, and a system sets its clock back while running.
 */
function steadyNow(): number {
  return performance.timeOrigin + performance.now();
}

function required<Service>(context: PluginContext, id: string): Service {
  const service = context.services.get(context.service<Service>(id));
  if (service === undefined) throw new Error(`opencode-proxy reaches no ${id} service`);
  return service;
}

/**
 * Every enum entry this plugin reads, from the descriptions of what it reaches, refusing the activation when one lacks a
 * name it reads.
 *
 * @implNote They are read once, at the activation, which holds because a header's enums are append-only: an entry never
 * changes its number while the plugin runs.
 */
function enumsOf(context: PluginContext, reached: { routing: Routing; anthropic: Anthropic; log: Log }): Enums {
  const { services, capabilities } = context;
  return {
    routing: context.requireEnums(services.enumsOf(reached.routing), ROUTING_ENUM_NAMES, "routing"),
    anthropic: context.requireEnums(services.enumsOf(reached.anthropic), ANTHROPIC_ENUM_NAMES, "anthropic"),
    connector: context.requireEnums(capabilities.enumsOf(context.capability(CONNECTOR_CAPABILITY)), CONNECTOR_ENUM_NAMES, CONNECTOR_CAPABILITY),
    log: context.requireEnums(services.enumsOf(reached.log), LOG_ENUM_NAMES, "weivel.log"),
  };
}

function logWriter(log: Log, enums: Enums): (lines: readonly LogLine[]) => void {
  const { FOREBAY_LOG_WARN } = enums.routing.forebay_log_level;
  const { WEIVEL_STANDARD_LOG_INFO, WEIVEL_STANDARD_LOG_WARN } = enums.log.weivel_standard_log_level;
  return (lines) => {
    for (const line of lines) {
      void log.write({ level: line.level === FOREBAY_LOG_WARN ? WEIVEL_STANDARD_LOG_WARN : WEIVEL_STANDARD_LOG_INFO, message: line.message }).catch(() => undefined);
    }
  };
}

/**
 * The providers this session was to run as they stand now, or why that cannot be told, which C never takes for none.
 * Each is told by the name its provider goes by.
 * @implNote Each member is named, since a struct of the binding refuses one it does not declare.
 */
async function planOf(session: Session, catalog: Catalog): Promise<SessionPlan> {
  try {
    const { plugins } = await session.providers_of({ argument: { service: CONNECTOR_CAPABILITY } });
    return { providers: plugins.map(({ id, is_serving, is_awaited, is_next_session, is_switched_off, reason }) => ({ id: catalog.nameOf(id), is_serving, is_awaited, is_next_session, is_switched_off, is_unwanted: catalog.isUnwanted(id) ? 1 : 0, reason })) };
  } catch (error) {
    const { detail, fix } = error as { detail?: string | null; fix?: string | null };
    return { providers: [], unknown: detail ?? messageOf(error), ...(fix ? { unknown_fix: fix } : {}) };
  }
}

/**
 * Answers the plugins switched off as the settings say at each call, telling the log once when they cannot be read.
 * @implNote Until they can be read again what they last said holds, so a file cut short switches nothing.
 */
function switchedOffReader(session: Session, warn: (message: string) => void): () => Promise<ReadonlySet<string>> {
  let warned: string | undefined;
  return async () => {
    const { ids, unread } = await session.switched_off({});
    if (unread && unread !== warned) warn(`${unread}, so every provider stays switched on or off as it was`);
    warned = unread ?? undefined;
    return new Set(ids);
  };
}

async function started(context: PluginContext): Promise<Running> {
  const routing = required<Routing>(context, "forebay.flow.0");
  const anthropic = required<Anthropic>(context, "anthropic");
  const log = required<Log>(context, "weivel.log");
  const session = required<Session>(context, "spisor.session");
  const http = required<Http>(context, "spisor.http.2");
  const enums = enumsOf(context, { routing, anthropic, log });
  const settings = await readSettings(required<Config>(context, "weivel.config"));
  const folder = await required<Paths>(context, "weivel.paths").plugin();
  const connectorType = context.capability<Connector>(CONNECTOR_CAPABILITY);
  const writeLog = logWriter(log, enums);
  const warn = (message: string): void => writeLog([{ level: enums.routing.forebay_log_level.FOREBAY_LOG_WARN, message }]);
  const switchedOff = switchedOffReader(session, warn);
  const limits = await routing.limits({});
  const providers = (): Connector[] => context.capabilities.all(connectorType);
  const pluginOf = (connector: Connector): string | undefined => context.capabilities.providerOf(connector);
  const servedRecord = await ServedRecord.opened(routing, join(folder, SERVED_FILE), warn);
  const catalog = await Catalog.opened({ providers, pluginOf, routing, enums: enums.routing, profile: settings.profile, settings: settings.record, modelMap: modelMapReader(session, settings, warn), switchedOff, listed: listedIn(folder), interfaceCommand: String(settings.interfaceCommand), writeLog, now: steadyNow });
  if (providers().length > 0) catalog.noticed();
  const unwatch = context.capabilities.watch(connectorType, () => catalog.noticed());
  const proxy: Proxy = { routing, anthropic, http, enums, settings, limits, catalog, servedRecord, answerers: new Answerers(), sessionPlan: () => planOf(session, catalog), writeLog, warn };
  const setup = setupOf(proxy);
  const unregister = context.services.register(context.service<OpencodePlugin>(OPENCODE_PLUGIN_SERVICE), setup);
  return { catalog, servedRecord, settled: setup.settled, unregister, unwatch };
}

function proxyPlugin(): { activate(context: PluginContext): Promise<void>; deactivate(): Promise<void> } {
  let running: Running | undefined;
  return {
    async activate(context) {
      running = await started(context);
    },
    async deactivate() {
      const stopping = running;
      running = undefined;
      if (stopping === undefined) return;
      stopping.unregister();
      stopping.unwatch();
      await stopping.catalog.release();
      await settledWithin(Promise.resolve(stopping.settled()), STOP_MILLISECONDS);
      await stopping.servedRecord.release(STOP_MILLISECONDS);
    },
  };
}

export default proxyPlugin();
