import type { Pair } from "./services.js";

/** What OpenCode tells its projects and sessions by, on every request to every provider. */
const OWN_ID = /^x-(?:opencode-.+|session-affinity|session-id|parent-session-id)$/;

/** The headers without OpenCode's own ids, which are nobody's business but a connector's that asked for one by its name. */
export function withoutOwnIds(headers: readonly Pair[], asked: ReadonlySet<string>): Pair[] {
  return headers.filter(({ name }) => !OWN_ID.test(name.toLowerCase()) || asked.has(name.toLowerCase()));
}
