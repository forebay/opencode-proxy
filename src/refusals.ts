import { fullId, isOwnId, type Entry } from "./own-id.js";
import type { ModelSource } from "./services.js";

/** With what the user picks another model in OpenCode, which goes on asking for the picked one. */
export const PICK_MODEL = "/models";
const START_AGAIN = "close every window and start again";
/** How C's refusals begin that blame no provider by its name. */
const BLAMES_NOBODY = ["no running provider offers ", "the provider this session had is not running"];

const named = ({ provider, model }: ModelSource): string => `${model} of ${provider}`;
const isSame = (one: ModelSource, other: ModelSource): boolean => one.provider === other.provider && one.model === other.model;

/** An id that is answered by this very model, undefined where every one of them means another. */
function pickable(source: ModelSource, listed: ReadonlyMap<string, Entry>, read: readonly Entry[], refused: string): string | undefined {
  const full = listed.get(fullId(source));
  if (full !== undefined && full.id !== refused && !isOwnId(full) && isSame(full.source, source)) return full.id;
  const plain = listed.get(source.model);
  const isAlone = read.filter(({ source: { model } }) => model === source.model).length === 1;
  return plain !== undefined && plain.id !== refused && isOwnId(plain) && isAlone ? plain.id : undefined;
}

/** Why a prompt for the id of `held` goes to nobody, once that would mean one of `others`: those offered now, else what it reads as. */
export function turnedText(held: Entry, now: readonly ModelSource[], listed: ReadonlyMap<string, Entry>, read: readonly Entry[]): string {
  const meant = isOwnId(held) ? read.filter(({ source }) => source.model === held.id).map(({ source }) => source) : [held.source];
  const was = meant.length === 0 ? [held.source] : meant;
  const offered = [...was, ...now].filter((source) => read.some((entry) => isSame(entry.source, source)));
  const picks = offered.map((source) => pickable(source, listed, read, held.id));
  const unnamed = offered.filter((_source, index) => picks[index] === undefined).map(named);
  const ways = [
    ...(picks.some(Boolean) ? [`pick ${picks.filter(Boolean).join(" or ")} with ${PICK_MODEL}, then send the prompt again`] : []),
    ...(unnamed.length > 0 ? [`${START_AGAIN} to use ${unnamed.join(" or ")}`] : []),
  ];
  return `${held.id} was listed for ${was.map(named).join(" and ")} and now means ${now.map(named).join(" or ")}: ${ways.length > 0 ? ways.join(", or ") : `pick another model with ${PICK_MODEL}`}`;
}

/** Why nothing answers a model whose only provider the user switched off, in a session that goes on without that one. */
export function switchedOffText(provider: string, model: string, interfaceCommand: string): string {
  return `the provider ${provider} is switched off, so nothing serves ${model}: switch it on again in the interface, which ${interfaceCommand} opens, then ${START_AGAIN}, or pick another model with ${PICK_MODEL}`;
}

/** C's refusal of a model that `provider` offered, told so that it names that one, as C knows only who is there. */
export function goneText(message: string, provider: string, model: string, whenSwitchedOff: string | undefined): string {
  const blamesNobody = BLAMES_NOBODY.some((beginning) => message.startsWith(beginning));
  if (whenSwitchedOff !== undefined && (blamesNobody || message.startsWith(`the provider ${provider} is not running`))) return whenSwitchedOff;
  return blamesNobody ? `${provider} does not offer ${model} any more: ${message}` : message;
}
