import type { Snapshot } from "./catalog.js";
import type { Foreseen } from "./listing.js";
import type { SessionPlan, StepAnswer } from "./services.js";
import { argumentOf, type Walker } from "./walk.js";

export type Foreseer = Pick<Walker, "routing" | "enums" | "settings" | "servedRecord" | "sessionPlan">;

/**
 * What a prompt for the model would come to over the providers as the snapshot has them, by the very steps a prompt is walked by. Nobody
 * is asked, and nothing of it is logged, told or learned.
 */
export async function foreseen(walker: Foreseer, model: string, snapshot: Snapshot): Promise<Foreseen> {
  const kinds = walker.enums.routing.forebay_step_kind;
  const request = { model, passThrough: false, operation: walker.enums.routing.forebay_operation.FOREBAY_OPERATION_MESSAGE };
  const first = async (session?: SessionPlan): Promise<StepAnswer> => {
    const answer = await walker.routing.step({ argument: argumentOf({ walker, request, snapshot, refreshed: true, hasAwaitedServers: false, ...(session === undefined ? {} : { session }) }) });
    answer.walk?.release();
    return answer;
  };
  let { kind } = await first();
  if (kind === kinds.FOREBAY_STEP_ASK_SESSION) ({ kind } = await first(await walker.sessionPlan()));
  if (kind === kinds.FOREBAY_STEP_READ_SERVERS) return "unread";
  return kind === kinds.FOREBAY_STEP_CALL_PROVIDER ? "asked" : "refused";
}
