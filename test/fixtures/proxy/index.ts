import type { Capabilities, PluginContext } from "@weivel/typescript/context";
import proxy from "../../../src/plugin.js";
import { isWithdrawn, onChange } from "../withdrawn.js";

/** A context that offers no withdrawn implementation, as the host's own offers none of a provider that died. */
function withoutWithdrawn(context: PluginContext): PluginContext {
  const { capabilities } = context;
  const all: Capabilities["all"] = (type) => capabilities.all(type).filter((implementation) => !isWithdrawn(implementation));
  const watch: Capabilities["watch"] = (type, listener) => {
    const unwatch = capabilities.watch(type, (implementation, change) => {
      if (!isWithdrawn(implementation)) listener(implementation, change);
    });
    const unheard = onChange((implementation, change) => listener(implementation as Parameters<typeof listener>[0], change));
    return () => {
      unheard();
      unwatch();
    };
  };
  return { ...context, capabilities: { ...capabilities, all, watch } };
}

/** The proxy as it ships, under a context whose providers a test can have join and leave while it runs. */
export default {
  activate: (context: PluginContext): Promise<void> => proxy.activate(withoutWithdrawn(context)),
  deactivate: (): Promise<void> => proxy.deactivate(),
};
