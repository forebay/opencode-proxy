/** Something a plugin registered with OpenCode, taken back by `dispose`. */
export interface Registration {
  dispose(): Promise<void>;
}

/** What a Session makes a model request for; a `title` and a `generate` run beside its execution. */
export type RequestKind = "primary" | "compaction" | "title" | "generate";

/** One model request on its way out. OpenCode sends it itself unless the hook sets `response`. */
export interface HttpRequestEvent {
  readonly sessionID: string;
  readonly kind: RequestKind;
  readonly request: Request;
  response?: Response;
}

/** What happened to a Session: its execution or the compaction it announced began, ended, or waits to ask again. */
export interface SessionEvent {
  readonly type:
    | "session.execution.interrupted"
    | "session.execution.failed"
    | "session.retry.scheduled"
    | "session.compaction.started"
    | "session.compaction.ended"
    | "session.compaction.failed";
  /** When it happened, in milliseconds since the epoch. */
  readonly created: number;
  readonly data: { readonly sessionID: string };
}

/** The provider entry OpenCode builds its model client from. */
export interface ProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly activation: "enabled";
  readonly package: string;
  readonly settings: { readonly baseURL: unknown; readonly apiKey: unknown };
}

/** One model as OpenCode's registry holds it. */
export interface ModelInfo {
  readonly id: string;
  readonly modelID: string;
  readonly providerID: string;
  readonly name: string;
  /** What OpenCode picks the small model for a title by, and which sessions it compacts early. */
  readonly family?: string;
  readonly capabilities: { readonly tools: boolean; readonly input: readonly string[]; readonly output: readonly string[] };
  readonly compatibility: Readonly<Record<string, boolean>>;
  readonly variants: readonly never[];
  readonly time: { readonly released: number };
  readonly cost: readonly never[];
  readonly status: "active";
  readonly enabled: boolean;
  /** Zero is OpenCode's own word for a limit nobody knows. */
  readonly limit: { readonly context: number; readonly output: number };
}

/** A model as OpenCode's configuration names it, what stands before the first slash being its provider. */
export interface ModelReference {
  readonly providerID: string;
  readonly modelID: string;
}

export interface ModelEditor {
  readonly default: { get(): ModelReference | undefined };
}

export interface ProviderEditor {
  add(source: { readonly info: ProviderInfo; readonly models: readonly ModelInfo[] }): void;
}

/** The part of the context OpenCode hands a plugin's `setup` that the proxy uses. */
export interface OpencodeContext {
  readonly provider: {
    /** `callback` is synchronous and called again whenever OpenCode rebuilds its registry. */
    transform(callback: (editor: ProviderEditor) => void): Promise<Registration>;
    reload(): Promise<void>;
  };
  readonly model: {
    /** `callback` is synchronous and called whenever OpenCode rebuilds its models, also when the user configures another. */
    transform(callback: (editor: ModelEditor) => void): Promise<Registration>;
  };
  readonly session: {
    /** `parentID` is the session whose agent began this one, none for one of the user's own. */
    get(input: { readonly sessionID: string }): Promise<{ readonly parentID?: string | null }>;
    hook(name: "http.request", callback: (event: HttpRequestEvent) => Promise<void>, options: { readonly providerID: string }): Promise<Registration>;
  };
  readonly event: {
    subscribe(options: { readonly types: readonly SessionEvent["type"][]; readonly signal: AbortSignal }): AsyncIterable<SessionEvent>;
  };
}
