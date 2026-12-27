import type { CatalogModel, ModelSource } from "./services.js";

/** A model as OpenCode lists it, whose it is, and the name its provider gave it. */
export interface Entry extends CatalogModel {
  readonly source: ModelSource;
  readonly stated: string;
}

/** What the name of a model's own id says in OpenCode's picker while more than one provider offers it. */
const SEVERAL = "choose a provider";

export function takesImages({ has_takes, takes }: CatalogModel): boolean {
  return has_takes === 1 && (takes ?? []).includes("image");
}

/** The id that means this provider's model, whoever else offers it. */
export function fullId({ provider, model }: ModelSource): string {
  return `${provider}:${model}`;
}

/** The smallest of the sizes that are known, 0 when none is. */
function smallest(sizes: readonly number[]): number {
  const known = sizes.filter((size) => size > 0);
  return known.length === 0 ? 0 : Math.min(...known);
}

/**
 * The model of several providers by the id each of them gives it.
 * @implNote Any of them may come to answer it, so it is no larger and takes no more than each does.
 */
function byOwnId(id: string, offered: readonly Entry[]): Entry {
  const least = offered.find((entry) => !takesImages(entry)) ?? offered[0]!;
  const context = smallest(offered.map((entry) => (entry.has_context === 1 ? entry.context! : 0)));
  const output = smallest(offered.map((entry) => (entry.has_output === 1 ? entry.output! : 0)));
  return { ...least, id, name: `${least.stated} (${SEVERAL})`, has_context: context > 0 ? 1 : 0, context, has_output: output > 0 ? 1 : 0, output };
}

/** The models that are listed for each of their providers only, by their own ids, but for one that means a provider by its beginning. */
export function ownIdsOf(entries: readonly Entry[]): readonly Entry[] {
  const listed = new Set(entries.map(({ id }) => id));
  const providers = new Set(entries.map(({ source }) => source.provider));
  const contested = [...Map.groupBy(entries, ({ source }) => source.model)].filter(([id]) => !listed.has(id) && !providers.has(id.slice(0, Math.max(0, id.indexOf(":")))));
  return contested.map(([id, offered]) => byOwnId(id, offered));
}
