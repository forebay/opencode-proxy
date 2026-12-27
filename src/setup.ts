import type { Reader } from "./answerers.js";
import { messageOf } from "./error-message.js";
import { answered, isBare, type Proxy } from "./fetch.js";
import type { HttpRequestEvent, ModelInfo, OpencodeContext, Registration } from "./opencode.js";
import { HEARD_EVENTS, RunningRequests } from "./running-requests.js";
import { takesImages, withOwnIds, type Entry } from "./own-id.js";

/** OpenCode's own client for a host that speaks the wire `anthropic` decodes. */
const ANTHROPIC_CLIENT = "@opencode/ai/providers/anthropic-compatible";

/**
 * What OpenCode's client would send a model by the look of its id, which only Anthropic itself takes: system messages
 * and effort in the middle of a conversation, and a thinking block binding.
 */
const ANTHROPIC_ONLY = { supportsSystemUpdates: false, supportsEffortUpdates: false, supportsThinkingBlockBinding: false };

/** How long an answer waits for OpenCode to say whose it is. */
const SESSION_MILLISECONDS = 2000;

/** Settles `finished` once no request that ran at the unload runs any more; it is missing when none ran. */
export interface Unloaded {
  readonly finished?: Promise<void>;
}

/**
 * A plugin's `setup`: OpenCode calls it once per project folder, and what it answers when that folder unloads.
 * @implNote OpenCode unloads every plugin after one that changed and loads it again, so an unload ends no request; who
 * holds the host keeps it until `finished`.
 */
export interface OpencodePlugin {
  (context: OpencodeContext): Promise<() => Promise<Unloaded>>;
  /** The provider the setup adds, so its loader can tell a missing model of this provider from another's. */
  readonly providerID: string;
  /** Whether a prompt would go upstream now, which its loader refuses in place of asking this plugin. */
  isBare(): Promise<boolean>;
  /**
   * Settles once every request that runs now, in any project folder, is answered to its last byte; undefined when none
   * runs, so its loader can stop the host then and cut no answer.
   */
  settled(): Promise<void> | undefined;
}

/**
 * The family of a Claude model, by which OpenCode compacts a session with a large context early.
 *
 * @implNote Never `claude-haiku`: OpenCode sends a session's title, with the user's text in it, to a model of that family
 * in place of the one the user chose.
 */
function familyOf(id: string): string | undefined {
  return id.startsWith("claude-") ? "claude" : undefined;
}

function modelOf(entry: Entry, providerID: string): ModelInfo {
  const family = familyOf(entry.source.model);
  return {
    id: entry.id,
    modelID: entry.id,
    providerID,
    name: entry.name!,
    ...(family === undefined ? {} : { family }),
    capabilities: { tools: true, input: takesImages(entry) ? ["text", "image"] : ["text"], output: ["text"] },
    compatibility: ANTHROPIC_ONLY,
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: entry.has_context === 1 ? entry.context! : 0, output: entry.has_output === 1 ? entry.output! : 0 },
  };
}

/** The entries, and beside them the one that `id` names, in full or by its own id, while it is listed by another. */
function withNamed(entries: readonly Entry[], id: string | undefined): readonly Entry[] {
  if (id === undefined || entries.some((entry) => entry.id === id)) return entries;
  const named = entries.find(({ source }) => `${source.provider}:${source.model}` === id);
  return named === undefined ? withOwnIds(entries, [id]) : [...entries, { ...named, id, name: `${named.stated} (${named.source.provider})` }];
}

/** Settles once the catalog can say which models have an answer, as far as a prompt would wait for that. */
async function listedFirst({ catalog, servedRecord }: Proxy): Promise<void> {
  await catalog.current();
  await catalog.listed();
  if (!catalog.isUnsure) return;
  await servedRecord.read();
  await catalog.listed();
}

/** Keeps the id of the model of `providerID` that OpenCode is configured for in `chosen`, and tells of another. */
function followConfigured(context: OpencodeContext, providerID: string, chosen: { id?: string }, changed: () => void): Promise<Registration> {
  return context.model.transform((editor) => {
    const configured = editor.default.get();
    const id = configured?.providerID === providerID ? configured.modelID : undefined;
    if (id === chosen.id) return;
    chosen.id = id;
    setImmediate(changed);
  });
}

/** What `asked` settles to, failing once it took too long. */
async function inTime<Answer>(asked: Promise<Answer>): Promise<Answer> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`it did not say within ${SESSION_MILLISECONDS} ms`)), SESSION_MILLISECONDS);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The session whose user reads the answer, none for an answer that OpenCode or an agent works on.
 * @implNote One OpenCode cannot tell of may be an agent's, whose caller would take the line for a part of the answer.
 */
async function readerOf(proxy: Proxy, context: OpencodeContext, { sessionID, kind }: HttpRequestEvent): Promise<Reader | undefined> {
  if (kind !== "primary") return undefined;
  try {
    const { parentID } = await inTime(context.session.get({ sessionID }));
    return parentID === undefined || parentID === null ? { id: sessionID } : undefined;
  } catch (error) {
    proxy.warn(`OpenCode cannot tell whose session ${sessionID} is, so its user is told of no change of provider: ${messageOf(error)}`);
    return undefined;
  }
}

/** Ends the requests OpenCode stopped waiting for, until `signal` aborts. */
async function heardEndings(proxy: Proxy, context: OpencodeContext, running: RunningRequests, signal: AbortSignal): Promise<void> {
  try {
    for await (const event of context.event.subscribe({ types: HEARD_EVENTS, signal })) running.heard(event);
  } catch (error) {
    if (!signal.aborted) proxy.warn(`a request OpenCode gave up may now run on: OpenCode's events ended: ${messageOf(error)}`);
  }
}

/**
 * The plugin OpenCode runs: it adds the provider whose models are the catalog's entries and answers every request to
 * it in this process. The only key it hands OpenCode's model client is the configured placeholder, which the model
 * client requires; no credential is stored and no file is written.
 */
export function setupOf(proxy: Proxy): OpencodePlugin {
  const { providerId, providerName, baseURL } = proxy.settings.opencode;
  const providerID = String(providerId);
  const info = { id: providerID, name: String(providerName), activation: "enabled", package: ANTHROPIC_CLIENT, settings: { baseURL, apiKey: proxy.settings.placeholderAuthorization } } as const;
  const running = new RunningRequests();
  const setup = async (context: OpencodeContext): Promise<() => Promise<Unloaded>> => {
    await listedFirst(proxy);
    const unloaded = new AbortController();
    const chosen: { id?: string } = {};
    const relist = (): void => {
      if (unloaded.signal.aborted) return;
      context.provider.reload().catch((error: unknown) => proxy.warn(`OpenCode still lists the earlier models: ${messageOf(error)}`));
    };
    const configured = await followConfigured(context, providerID, chosen, relist);
    const provider = await context.provider.transform((editor) => editor.add({ info, models: withNamed(proxy.catalog.entries, chosen.id).map((entry) => modelOf(entry, providerID)) }));
    const stopListening = proxy.catalog.onChange(relist);
    const requests = await context.session.hook(
      "http.request",
      async (event) => {
        if (event.response !== undefined) return;
        event.response = await running.during(event, (signal) => answered(proxy, event.request, signal, () => readerOf(proxy, context, event)));
      },
      { providerID },
    );
    void heardEndings(proxy, context, running, unloaded.signal);
    return async () => {
      unloaded.abort();
      stopListening();
      await requests.dispose();
      await provider.dispose();
      await configured.dispose();
      const finished = running.settled();
      return finished === undefined ? {} : { finished };
    };
  };
  return Object.assign(setup, { providerID, isBare: () => isBare(proxy), settled: () => running.settled() });
}
