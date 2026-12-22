import { answered, type Proxy } from "./fetch.js";
import type { HttpRequestEvent, ModelInfo, OpencodeContext, ProviderEditor } from "./opencode.js";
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
    const { entries } = await proxy.catalog.current();
    const provider = await context.provider.transform((editor: ProviderEditor) => editor.add({ info, models: entries.map((entry) => modelOf(entry, providerID)) }));
    const requests = await context.session.hook(
      "http.request",
      async (event: HttpRequestEvent) => {
        event.response = await answered(proxy, event.request, new AbortController().signal).response;
      },
      { providerID },
    );
    return async () => {
      await requests.dispose();
      await provider.dispose();
    };
  };
}
