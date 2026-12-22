import { messageOf } from "./error-message.js";
import { answered, type Proxy } from "./fetch.js";
import type { ModelInfo, OpencodeContext } from "./opencode.js";
import { RunningRequests } from "./running-requests.js";
import type { CatalogModel } from "./services.js";

/** OpenCode's own client for a host that speaks the wire `anthropic` decodes. */
const ANTHROPIC_CLIENT = "@opencode/ai/providers/anthropic-compatible";

/**
 * What OpenCode's client would send a model by the look of its id, which only Anthropic itself takes: system messages
 * and effort in the middle of a conversation, and a thinking block binding.
 */
const ANTHROPIC_ONLY = { supportsSystemUpdates: false, supportsEffortUpdates: false, supportsThinkingBlockBinding: false };

/** A plugin's `setup`: OpenCode calls it once per project folder, and what it answers when that folder unloads. */
export type OpencodePlugin = (context: OpencodeContext) => Promise<() => Promise<void>>;

function modelOf(entry: CatalogModel, providerID: string): ModelInfo {
  return {
    id: entry.id,
    modelID: entry.id,
    providerID,
    name: entry.name!,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    compatibility: ANTHROPIC_ONLY,
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: entry.has_context === 1 ? entry.context! : 0, output: entry.has_output === 1 ? entry.output! : 0 },
  };
}

/** What OpenCode tells once it stopped waiting for a Session's requests. */
const ENDINGS = ["session.execution.interrupted", "session.execution.failed", "session.retry.scheduled"] as const;

/** Ends the requests OpenCode stopped waiting for, until `signal` aborts. */
async function heardEndings(proxy: Proxy, context: OpencodeContext, running: RunningRequests, signal: AbortSignal): Promise<void> {
  try {
    for await (const event of context.event.subscribe({ types: ENDINGS, signal })) running.ended(event);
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
  return async (context) => {
    await proxy.catalog.current();
    const running = new RunningRequests();
    const unloaded = new AbortController();
    const provider = await context.provider.transform((editor) => editor.add({ info, models: proxy.catalog.entries.map((entry) => modelOf(entry, providerID)) }));
    const stopListening = proxy.catalog.onChange(() => {
      context.provider.reload().catch((error: unknown) => proxy.warn(`OpenCode still lists the earlier models: ${messageOf(error)}`));
    });
    const requests = await context.session.hook(
      "http.request",
      async (event) => {
        event.response = await running.during(event, (signal) => answered(proxy, event.request, signal));
      },
      { providerID },
    );
    void heardEndings(proxy, context, running, unloaded.signal);
    return async () => {
      unloaded.abort();
      stopListening();
      await requests.dispose();
      await provider.dispose();
      running.endAll();
    };
  };
}
