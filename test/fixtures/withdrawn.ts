const WITHDRAWN = Symbol.for("opencode-proxy.test.withdrawn");

type Change = "provide" | "withdraw";
type Listener = (implementation: object, change: Change) => void;

/** What is withdrawn now and who hears a change, held by the process, since each bundled plugin has modules of its own. */
function state(): { readonly implementations: WeakSet<object>; readonly listeners: Set<Listener> } {
  const holder = globalThis as { [WITHDRAWN]?: ReturnType<typeof state> };
  return (holder[WITHDRAWN] ??= { implementations: new WeakSet(), listeners: new Set() });
}

function told(implementation: object, change: Change): void {
  for (const listener of state().listeners) listener(implementation, change);
}

export function withdraw(implementation: object): void {
  state().implementations.add(implementation);
  told(implementation, "withdraw");
}

export function offer(implementation: object): void {
  state().implementations.delete(implementation);
  told(implementation, "provide");
}

export function isWithdrawn(implementation: unknown): boolean {
  return typeof implementation === "object" && implementation !== null && state().implementations.has(implementation);
}

/** Calls `listener` with each implementation withdrawn or offered, until the answered function is called. */
export function onChange(listener: Listener): () => void {
  state().listeners.add(listener);
  return () => void state().listeners.delete(listener);
}
