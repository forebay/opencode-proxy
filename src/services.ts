import type { RequiredEnums } from "@weivel/typescript/context";

/**
 * The shapes weivel/typescript's binding gives the definitions this plugin calls: each operation one async method
 * taking its input parameters by name and answering its answer struct without its sizes, counts and storage, a NULL
 * text left out and a NULL array answered empty. Only the members this plugin reads or writes are named.
 */

export interface Pair {
  readonly name: string;
  readonly value: string;
}

/** Where a request goes and with what: `secret_headers` carry its credentials, and `sends_body` is 0 when its body is left out. */
export interface Routed {
  readonly target: string;
  readonly headers: readonly Pair[];
  readonly secret_headers: readonly Pair[];
  readonly sends_body: number;
}

export interface Handle {
  release(): void;
}

export interface CatalogModel {
  readonly id: string;
  readonly name?: string | null;
  readonly has_context?: number;
  readonly context?: number;
  readonly has_output?: number;
  readonly output?: number;
  /** Names of what a request to it may hold, when `has_takes` is 1. */
  readonly has_takes?: number;
  readonly takes?: readonly string[];
}

export interface CatalogProvider {
  readonly provider: string;
  readonly models?: readonly CatalogModel[];
  readonly has_ranking?: number;
  readonly ranking?: readonly string[];
  readonly default_model?: string | null;
  readonly asked_headers?: readonly string[];
}

export interface RoutingProfile {
  readonly tier_source_provider: unknown;
  readonly tier_order: unknown;
  readonly tier_fallback: unknown;
  readonly tier_regex: unknown;
  readonly native_model_pattern: unknown;
  readonly default_context: unknown;
  readonly default_output: unknown;
}

export interface Slot {
  readonly slot: string;
  readonly chain: readonly unknown[];
}

export interface LogLine {
  readonly level: number;
  readonly message: string;
}

export interface Report {
  readonly kind: number;
  readonly after_bytes?: number;
  readonly message?: string | null;
  readonly status?: number;
  readonly headers?: readonly Pair[];
  readonly has_retry_after?: number;
  readonly retry_after_milliseconds?: number;
  readonly now?: number;
  /** The provider's account the call was served on, a failure too. */
  readonly account?: string;
  readonly accounts?: readonly ProviderAccount[];
  /** The plugin that was called, by which the session's plan knows it while it has not told its name. */
  readonly plugin?: string;
}

/** One plugin the session was to run, as runtime's `session` tells how it stands and routing's step reads it. */
export interface PlannedProvider {
  readonly id: string;
  readonly is_serving: number;
  readonly is_awaited: number;
  readonly is_next_session: number;
  readonly is_switched_off: number;
  /** 1 once the user's settings enable it no more, whatever became of it. */
  readonly is_unwanted: number;
  readonly reason: string;
}

/** Every provider of the session, or why that cannot be told. */
export interface SessionPlan {
  readonly providers: readonly PlannedProvider[];
  readonly unknown?: string;
  /** What the user can do about it, as whoever could not tell says. */
  readonly unknown_fix?: string;
}

export interface StepArgument {
  readonly providers: readonly string[];
  readonly walk?: Handle;
  readonly profile: RoutingProfile;
  readonly slots: readonly Slot[];
  readonly catalog: readonly CatalogProvider[];
  readonly model?: string | null;
  readonly pass_through: number;
  readonly refreshed: number;
  readonly interface_command: unknown;
  readonly pick_model: string;
  readonly report?: Report;
  /** A forebay_operation. */
  readonly operation: number;
  /** Who last answered each model asked for by an id of its own, as `servers_open` answered it. */
  readonly servers?: Handle;
  /** 1 once the host waited for that record as READ_SERVERS asks. */
  readonly servers_awaited?: number;
}

export interface StepAnswer {
  readonly kind: number;
  readonly provider?: string;
  readonly model?: string;
  readonly reply_kind: number;
  readonly status: number;
  readonly message?: string;
  readonly headers: readonly Pair[];
  readonly has_reset_at: number;
  readonly reset_at: number;
  readonly error_type?: string;
  readonly log: readonly LogLine[];
  readonly notices: readonly { readonly kind: number; readonly text: string }[];
  readonly walk?: Handle;
  readonly has_output?: number;
  readonly output?: bigint;
  /** The provider's account a call is to be served on, unset for the provider's own pick. */
  readonly account?: string | null;
  /** How long a wait step waits. */
  readonly wait_milliseconds?: number;
}

export interface LimitsAnswer {
  readonly max_request_bytes: number;
  readonly too_large_status: number;
  readonly too_large_message: string;
  readonly refresh_every_milliseconds: number;
  readonly too_large_reply_kind: number;
}

export interface FailureAnswer {
  readonly reply_kind: number;
  readonly status: number;
  readonly message: string;
  readonly log: readonly LogLine[];
}

export interface CatalogTimer {
  readonly change: number;
  readonly kind: number;
  readonly round: number;
  readonly due: number;
}

export interface CatalogOpenAnswer {
  readonly catalog: Handle;
  readonly timers: readonly CatalogTimer[];
}

export interface CatalogEventArgument {
  readonly catalog: Handle;
  readonly kind: number;
  readonly now: number;
  readonly implementations?: readonly string[];
  readonly round?: number;
  readonly implementation?: string;
  readonly models?: CatalogProvider;
  readonly failed?: number;
  readonly message?: string;
  readonly timer?: number;
  /** The user's settings record as it is now, which only a READ carries. */
  readonly settings?: unknown;
}

export interface CatalogEventAnswer {
  readonly wait_round: number;
  readonly ask_round: number;
  readonly asks: readonly string[];
  readonly timers: readonly CatalogTimer[];
  readonly released: readonly number[];
  readonly log: readonly LogLine[];
}

/** A model by its provider's name and the id that provider gives it, which an entry's id is only while no other offers it. */
export interface ModelSource {
  readonly provider: string;
  readonly model: string;
}

export interface CatalogReadAnswer {
  readonly implementations: readonly string[];
  readonly providers: readonly CatalogProvider[];
  readonly slots: readonly Slot[];
  readonly entries: readonly CatalogModel[];
  /** The entries in that order, each with the smallest limits of what the model map sends it to. */
  readonly served_entries: readonly CatalogModel[];
  /** Whose model each entry is, in that order. */
  readonly entry_sources: readonly ModelSource[];
}

export interface Routing {
  step(input: { argument: StepArgument }): Promise<StepAnswer>;
  limits(input: Record<string, never>): Promise<LimitsAnswer>;
  servers_open(input: Record<string, never>): Promise<Handle>;
  /** Waits for the disk, away from the event loop. */
  keep_servers(input: { argument: { servers: Handle; record_file: string; now: number } }): Promise<{ unkept: string | null; is_read: number }>;
  pass_through(input: {
    argument: {
      upstream: unknown;
      url: string;
      headers: readonly Pair[];
      method: string;
      placeholder_authorization: unknown;
      placeholder_key_headers: readonly string[];
    };
  }): Promise<Routed>;
  reply_headers(input: { argument: { headers: readonly Pair[]; rewritten: number } }): Promise<{ headers: readonly Pair[] }>;
  failure(input: { argument: { reason: number; upstream?: unknown; detail: string } }): Promise<FailureAnswer>;
  catalog_open(input: { argument: { now: number; profile: RoutingProfile; settings: unknown } }): Promise<CatalogOpenAnswer>;
  catalog_event(input: { argument: CatalogEventArgument }): Promise<CatalogEventAnswer>;
  catalog_read(input: { argument: { catalog: Handle } }): Promise<CatalogReadAnswer>;
}

/** Bytes C wrote and the status, content type and headers it answers they go out in. */
export interface Body {
  readonly bytes: Uint8Array;
  readonly status: number;
  readonly headers: readonly Pair[];
}

export interface DecodedRequest {
  readonly request?: { readonly model: string } & Record<string, unknown>;
  readonly forwarded_headers: readonly Pair[];
  readonly reply_kind: number;
  readonly status: number;
  readonly message?: string;
}

export interface RateLimitArgument {
  readonly upstream_headers: readonly Pair[];
  readonly has_reset_at: number;
  readonly reset_at: number;
  readonly now: number;
  readonly offset_minutes: number;
  readonly zone_en_us: string;
  readonly zone_en_gb: string;
}

export interface Reply {
  readonly status: number;
  readonly headers: readonly Pair[];
  readonly body: string;
}

/** The route C chose; `key_headers` names the headers a passed-through request carries a key in. */
export interface RouteAnswer {
  readonly kind: number;
  readonly model_id?: string;
  readonly key_headers?: readonly string[];
}

/** `shares_conversation` is 1, as a conversation here may also go upstream. */
export interface StreamEncodeArgument {
  readonly encoder: Handle;
  readonly events: readonly unknown[];
  readonly shares_conversation: number;
}

export interface Anthropic {
  route_request(input: { argument: { method: string; path: string; has_body: number } }): Promise<RouteAnswer>;
  decode_request(input: { argument: { bytes: Uint8Array; headers: readonly Pair[]; shares_conversation: number } }): Promise<DecodedRequest>;
  encode_response(input: { argument: { response: unknown; shares_conversation: number } }): Promise<Body>;
  stream_encoder_open(input: Record<string, never>): Promise<Handle>;
  stream_encode(input: { argument: StreamEncodeArgument }): Promise<Body>;
  stream_encode_finish(input: { argument: StreamEncodeArgument }): Promise<Body>;
  error_envelope(input: { argument: { reply_kind: number; message: string } }): Promise<Body>;
  /** `providers` names who provides each of `models`, in that order. */
  model_listing(input: { argument: { models: readonly CatalogModel[]; providers: readonly string[] } }): Promise<Body>;
  model_lookup(input: { argument: { models: readonly CatalogModel[]; providers: readonly string[]; id: string } }): Promise<Body>;
  rate_limit_reply(input: { argument: RateLimitArgument }): Promise<Reply>;
  estimate_tokens(input: { argument: { bytes: Uint8Array } }): Promise<Body>;
  /** The body as the service that speaks this wire itself takes it, `bytes` only when `is_cut` is 1. */
  own_service_body(input: { argument: { bytes: Uint8Array } }): Promise<{ is_cut: number; bytes: Uint8Array }>;
}

export interface ConnectorHandleAnswer {
  readonly kind: number;
  readonly response?: unknown;
  readonly failure?: { readonly status: number; readonly headers?: readonly Pair[]; readonly body?: string | null; readonly has_retry_after?: number; readonly retry_after_milliseconds?: number };
  readonly stream?: unknown;
  readonly message?: string | null;
  /** The account that was asked, unset for a provider that has none. */
  readonly account?: string | null;
}

/** One of a provider's accounts, which the proxy hands on from the provider to C as it came. */
export interface ProviderAccount {
  readonly id: string;
  readonly kind?: string | null;
  readonly available: number;
  readonly knows_available_at: number;
  readonly available_at: number;
}

export interface ConnectorNextAnswer {
  readonly kind: number;
  readonly event?: unknown;
  readonly failure?: string | null;
}

/**
 * The `forebay.connector` contract as a provided implementation offers it, in the binding's shapes; `release_stream`
 * is a release, which an implementation may leave out, and which the consumer calls whenever it is offered. `cancel`
 * ends the call whose `handle` argument carried the same `token`, until the stream it answered is released, and makes a
 * `next` waiting on that stream answer a failure soon.
 */
export interface Connector {
  models(input: Record<string, never>): Promise<CatalogProvider>;
  handle(input: { argument: { request: unknown; headers: readonly Pair[]; token: bigint; account?: string } }): Promise<ConnectorHandleAnswer>;
  accounts(input: { argument: { model: string } }): Promise<{ accounts: readonly ProviderAccount[] }>;
  next(input: { stream: unknown; argument: { token: bigint } }): Promise<ConnectorNextAnswer>;
  release_stream?(input: { stream: unknown }): unknown;
  cancel(input: { argument: { token: bigint } }): Promise<unknown>;
}

export interface Config {
  get_tree(input: { key: string }): Promise<unknown>;
}

/** runtime's `session`, one of the plugin's scope. */
export interface Session {
  providers_of(input: { argument: { service: string } }): Promise<{ plugins: readonly Omit<PlannedProvider, "is_unwanted">[] }>;
  /** The plugins the user switched off, as the settings last said while `unread` says why they cannot be read. */
  switched_off(input: Record<string, never>): Promise<{ ids: readonly string[]; unread?: string | null }>;
  /** One of this plugin's settings as it stands, as JSON, neither member for one without a value; `unread` says why it cannot be told. */
  setting(input: { argument: { key: string } }): Promise<{ json?: string | null; unread?: string | null }>;
}

/** What a request goes out with: `redirects_answered` 1 hands a redirect back as the answer, `empty_body_sent` 1 sends a body of 0 bytes too. */
export interface HttpRequest {
  readonly url: string;
  readonly method: string;
  readonly body?: Uint8Array;
  readonly header_lines: readonly string[];
  readonly secret_header_lines: readonly string[];
  readonly idle_milliseconds: number;
  readonly cancel: Handle;
  readonly redirects_answered: number;
  readonly empty_body_sent: number;
}

/** runtime's http, one of the plugin's scope. */
export interface Http {
  open(input: { request: HttpRequest }): Promise<{ readonly status: number; readonly all_headers: readonly Pair[]; readonly body: Handle }>;
  /** The next bytes, a symbol of the host's at the end of the body. */
  read(input: { body: Handle }): Promise<{ readonly bytes: Uint8Array } | symbol>;
  open_cancel(input: Record<string, never>): Promise<Handle>;
  cancel(input: { cancel: Handle }): Promise<void>;
}

export interface Log {
  write(input: { level: number; message: string }): Promise<void>;
}

/**
 * The enums this plugin reads, by the names forebay-library's, the standard's and the core's headers spell them. Only
 * the names are written here: the numbers are the descriptions', which the plugin's context answers.
 */
export const ROUTING_ENUM_NAMES = {
  forebay_notice_kind: ["FOREBAY_NOTICE_PROVIDER_CHANGED", "FOREBAY_NOTICE_PROVIDER_UNSURE"],
  forebay_step_kind: ["FOREBAY_STEP_PASS_THROUGH", "FOREBAY_STEP_REFRESH_MODELS", "FOREBAY_STEP_CALL_PROVIDER", "FOREBAY_STEP_REPLY", "FOREBAY_STEP_END_STREAM", "FOREBAY_STEP_DONE", "FOREBAY_STEP_ESTIMATE_TOKENS", "FOREBAY_STEP_ANSWER_HERE", "FOREBAY_STEP_ASK_SESSION", "FOREBAY_STEP_LIST_ACCOUNTS", "FOREBAY_STEP_WAIT", "FOREBAY_STEP_READ_SERVERS"],
  forebay_operation: ["FOREBAY_OPERATION_MESSAGE", "FOREBAY_OPERATION_COUNT_TOKENS", "FOREBAY_OPERATION_OTHER_PROMPT", "FOREBAY_OPERATION_ANSWERED_HERE"],
  forebay_report_kind: ["FOREBAY_REPORT_RESPONSE", "FOREBAY_REPORT_STREAMED", "FOREBAY_REPORT_STREAM_FAILED", "FOREBAY_REPORT_THROWN", "FOREBAY_REPORT_FAILURE", "FOREBAY_REPORT_UNASKED", "FOREBAY_REPORT_ACCOUNTS", "FOREBAY_REPORT_WAITED"],
  forebay_reply_kind: ["FOREBAY_REPLY_API_ERROR", "FOREBAY_REPLY_PROVIDER_FAILURE", "FOREBAY_REPLY_RATE_LIMITED"],
  forebay_failure_reason: ["FOREBAY_UPSTREAM_UNREACHABLE", "FOREBAY_REQUEST_FAILED"],
  forebay_log_level: ["FOREBAY_LOG_WARN"],
  forebay_catalog_event_kind: ["FOREBAY_CATALOG_READ", "FOREBAY_CATALOG_NO_MODEL", "FOREBAY_CATALOG_ANSWERED", "FOREBAY_CATALOG_TIMER", "FOREBAY_CATALOG_MODEL_GONE"],
  forebay_catalog_timer_kind: ["FOREBAY_CATALOG_ROUND_CLOSE", "FOREBAY_CATALOG_PERIOD"],
  forebay_catalog_timer_change: ["FOREBAY_CATALOG_SET"],
  weivel_status: ["WEIVEL_STATUS_OUT_OF_MEMORY"],
} as const;

export type RoutingEnums = RequiredEnums<typeof ROUTING_ENUM_NAMES>;

export const ANTHROPIC_ENUM_NAMES = {
  forebay_anthropic_route_kind: ["FOREBAY_ANTHROPIC_ROUTE_MESSAGES", "FOREBAY_ANTHROPIC_ROUTE_MODEL_LIST", "FOREBAY_ANTHROPIC_ROUTE_MODEL_LOOKUP", "FOREBAY_ANTHROPIC_ROUTE_COUNT_TOKENS", "FOREBAY_ANTHROPIC_ROUTE_OTHER_PROMPT"],
  forebay_ir_event_kind: ["FOREBAY_IR_EVENT_MESSAGE_START", "FOREBAY_IR_EVENT_CONTENT_BLOCK_START", "FOREBAY_IR_EVENT_TEXT_DELTA", "FOREBAY_IR_EVENT_CONTENT_BLOCK_STOP", "FOREBAY_IR_EVENT_ERROR"],
  forebay_ir_block_kind: ["FOREBAY_IR_BLOCK_TEXT"],
} as const;

export type AnthropicEnums = RequiredEnums<typeof ANTHROPIC_ENUM_NAMES>;

export const CONNECTOR_ENUM_NAMES = {
  forebay_connector_handle_kind: ["FOREBAY_CONNECTOR_HANDLE_RESPONSE", "FOREBAY_CONNECTOR_HANDLE_FAILURE", "FOREBAY_CONNECTOR_HANDLE_STREAM", "FOREBAY_CONNECTOR_HANDLE_THROWN"],
  forebay_connector_next_kind: ["FOREBAY_CONNECTOR_NEXT_EVENT", "FOREBAY_CONNECTOR_NEXT_END", "FOREBAY_CONNECTOR_NEXT_FAILURE"],
} as const;

export type ConnectorEnums = RequiredEnums<typeof CONNECTOR_ENUM_NAMES>;

export const LOG_ENUM_NAMES = {
  weivel_standard_log_level: ["WEIVEL_STANDARD_LOG_INFO", "WEIVEL_STANDARD_LOG_WARN"],
} as const;

export type LogEnums = RequiredEnums<typeof LOG_ENUM_NAMES>;

/** Each enum by the definition or contract whose description carries it. */
export interface Enums {
  readonly routing: RoutingEnums;
  readonly anthropic: AnthropicEnums;
  readonly connector: ConnectorEnums;
  readonly log: LogEnums;
}
