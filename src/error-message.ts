export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What is told of an answer of a kind added after this version, which is taken for a failure as its contract says. */
export const UNKNOWN_ANSWER = "the connector answered in a way this version does not know";
