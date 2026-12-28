import type { SessionEvent, HttpRequestEvent, ModelEditor, ModelInfo, ModelReference, OpencodeContext, ProviderEditor, ProviderInfo, Registration, RequestKind } from "../../src/opencode.js";

type RequestHook = (event: HttpRequestEvent) => Promise<void>;

/** Whose request a test sends: its Session, and what the Session makes it for. */
export interface Asked {
  readonly sessionID?: string;
  readonly kind?: RequestKind;
}

/** What the proxy registered with the provider the test reads. */
export interface Registered {
  readonly info: ProviderInfo;
  readonly models: readonly ModelInfo[];
}

/**
 * OpenCode's plugin context as the proxy sees it, for one project folder: it keeps what is registered, replays the
 * transforms on a change or a reload, never on a read, and sends a request through the hooks scoped to its provider.
 */
export class FakeOpencode implements OpencodeContext {
  readonly #transforms = new Set<(editor: ProviderEditor) => void>();
  readonly #hooks = new Set<{ readonly providerID: string; readonly run: RequestHook }>();
  readonly #listeners = new Set<(event: SessionEvent) => void>();
  readonly #modelTransforms = new Set<(editor: ModelEditor) => void>();
  #registry: readonly Registered[] = [];
  #configured: ModelReference | undefined;

  constructor(configured?: ModelReference) {
    this.#configured = configured;
  }

  /** Has the user configure another model, or none, which OpenCode notices while it runs. */
  configure(configured: ModelReference | undefined): void {
    this.#configured = configured;
    this.#rebuilt();
  }

  readonly model = {
    transform: async (callback: (editor: ModelEditor) => void): Promise<Registration> => {
      const { dispose } = registeredIn(this.#modelTransforms, callback);
      this.#rebuilt();
      return { dispose: async () => dispose().then(() => this.#rebuilt()) };
    },
  };

  /** How often the plugin had OpenCode list its models anew. */
  reloads = 0;

  readonly provider = {
    transform: async (callback: (editor: ProviderEditor) => void): Promise<Registration> => {
      const { dispose } = registeredIn(this.#transforms, callback);
      this.#rebuilt();
      return { dispose: async () => dispose().then(() => this.#rebuilt()) };
    },
    reload: async (): Promise<void> => {
      this.reloads += 1;
      this.#rebuilt();
    },
  };

  /** The session each session was begun by, as OpenCode tells it of one an agent began. */
  readonly parents = new Map<string, string>();
  /** Whether OpenCode fails to tell of a session. */
  sessionsFail = false;
  /** Whether OpenCode never answers what it is asked of a session. */
  sessionsHang = false;

  readonly session = {
    get: async ({ sessionID }: { readonly sessionID: string }): Promise<{ readonly parentID?: string }> => {
      if (this.sessionsHang) await new Promise(() => undefined);
      if (this.sessionsFail) throw new Error("no session is told");
      const parentID = this.parents.get(sessionID);
      return parentID === undefined ? {} : { parentID };
    },
    hook: async (_name: "http.request", run: RequestHook, options: { readonly providerID: string }): Promise<Registration> => registeredIn(this.#hooks, { providerID: options.providerID, run }),
  };

  readonly event = {
    subscribe: ({ types, signal }: { readonly types: readonly SessionEvent["type"][]; readonly signal: AbortSignal }): AsyncIterable<SessionEvent> => this.#events(types, signal),
  };

  /** How many transforms, hooks and event subscriptions stand. */
  get registrations(): number {
    return this.#transforms.size + this.#modelTransforms.size + this.#hooks.size + this.#listeners.size;
  }

  /** The one provider the transforms added, as OpenCode's registry holds it since it last rebuilt. */
  registered(): Registered {
    if (this.#registry.length !== 1) throw new Error(`the plugin added ${this.#registry.length} providers`);
    return this.#registry[0]!;
  }

  /** Sends a request as OpenCode does: through the provider's hooks, failing when none answered it. */
  async send(path: string, init: RequestInit, { sessionID = "ses_test", kind = "primary" }: Asked = {}): Promise<Response> {
    const { info } = this.registered();
    const event: HttpRequestEvent = { sessionID, kind, request: new Request(`${info.settings.baseURL}${path}`, init) };
    for (const hook of this.#hooks) {
      if (hook.providerID === info.id) await hook.run(event);
    }
    if (event.response === undefined) throw new Error("no hook answered, so OpenCode would send the request itself");
    return event.response;
  }

  /** Tells the plugin what happened to `sessionID` `at` that time. */
  tell(type: SessionEvent["type"], at: number, sessionID = "ses_test"): void {
    for (const listener of this.#listeners) listener({ type, created: at, data: { sessionID } });
  }

  #rebuilt(): void {
    const added: Registered[] = [];
    for (const transform of this.#transforms) transform({ add: (source) => added.push(source) });
    this.#registry = added;
    for (const transform of this.#modelTransforms) transform({ default: { get: () => this.#configured } });
  }

  async *#events(types: readonly SessionEvent["type"][], signal: AbortSignal): AsyncGenerator<SessionEvent> {
    const waiting: SessionEvent[] = [];
    let wake = (): void => undefined;
    const listener = (event: SessionEvent): void => {
      if (!types.includes(event.type)) return;
      waiting.push(event);
      wake();
    };
    this.#listeners.add(listener);
    signal.addEventListener("abort", () => wake(), { once: true });
    try {
      while (!signal.aborted) {
        const event = waiting.shift();
        if (event !== undefined) yield event;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    } finally {
      this.#listeners.delete(listener);
    }
  }
}

function registeredIn<Item>(items: Set<Item>, item: Item): Registration {
  items.add(item);
  return { dispose: async () => void items.delete(item) };
}
