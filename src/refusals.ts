import { fullId } from "./own-id.js";
import type { CatalogProvider } from "./services.js";

/** With what the user picks another model in OpenCode, which goes on asking for the picked one. */
export const PICK_MODEL = "/models";
const START_AGAIN = "close every window and start again";
const NOBODY_OFFERS = "no running provider offers ";
/** How C's refusals begin that blame no provider by its name. */
const BLAMES_NOBODY = [NOBODY_OFFERS, "the provider this session had is not running"];

/**
 * Why nobody is asked for an id that no provider's name begins, though somebody calls a model just so; undefined where C is to say.
 * @implNote That model is listed by its full id alone. Were it served by this one, it would stand in for another provider's that left,
 * and give way to that one's once it comes.
 */
export function misnamedText(id: string, providers: readonly CatalogProvider[]): string | undefined {
  if (!id.includes(":") || providers.some(({ provider }) => id.startsWith(`${provider}:`))) return undefined;
  const offering = providers.filter(({ models }) => models?.some((model) => model.id === id));
  if (offering.length === 0) return undefined;
  const picks = offering.map(({ provider }) => fullId({ provider, model: id })).join(" or ");
  return `${NOBODY_OFFERS}${id} under that id: pick ${picks} with ${PICK_MODEL}, then send the prompt again`;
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
