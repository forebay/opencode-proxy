import type { CatalogModel, ModelSource } from "./services.js";

/** A model as OpenCode lists it, whose it is, and the name its provider gave it. */
export interface Entry extends CatalogModel {
  readonly source: ModelSource;
  readonly stated: string;
}

export function takesImages({ has_takes, takes }: CatalogModel): boolean {
  return has_takes === 1 && (takes ?? []).includes("image");
}

/** The smallest of the sizes that are known, 0 when none is. */
function smallest(sizes: readonly number[]): number {
  const known = sizes.filter((size) => size > 0);
  return known.length === 0 ? 0 : Math.min(...known);
}

/** Whether the id means one provider's model by the provider's name before its first colon, whoever has a model of that id. */
function isFull(entries: readonly Entry[], id: string): boolean {
  return entries.some(({ source }) => id.startsWith(`${source.provider}:`));
}

/**
 * The model of several providers by the id each of them gives it, undefined where it is listed by that id or by none.
 * @implNote Any of them may come to answer it, so it is no larger and takes no more than each does.
 */
function byOwnId(entries: readonly Entry[], id: string): Entry | undefined {
  const offered = entries.filter(({ source }) => source.model === id);
  if (offered.length === 0 || isFull(entries, id) || entries.some((entry) => entry.id === id)) return undefined;
  const least = offered.find((entry) => !takesImages(entry)) ?? offered[0]!;
  const context = smallest(offered.map((entry) => (entry.has_context === 1 ? entry.context! : 0)));
  const output = smallest(offered.map((entry) => (entry.has_output === 1 ? entry.output! : 0)));
  return { ...least, id, name: least.stated, has_context: context > 0 ? 1 : 0, context, has_output: output > 0 ? 1 : 0, output };
}

/** The models that several providers offer and that are listed for each of them only. */
export function contestedIds(entries: readonly Entry[]): readonly string[] {
  return [...new Set(entries.map(({ source }) => source.model))].filter((id) => byOwnId(entries, id) !== undefined);
}

/** The entries, and beside them each model of `ids` that several providers offer, by its own id. */
export function withOwnIds(entries: readonly Entry[], ids: Iterable<string>): readonly Entry[] {
  return [...ids].reduce<readonly Entry[]>((listed, id) => {
    const own = byOwnId(listed, id);
    return own === undefined ? listed : [...listed, own];
  }, entries);
}
