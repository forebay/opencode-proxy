import { closeSync, constants, openSync } from "node:fs";

/** libuv's UV_FS_O_EXLOCK, which opens a file on Windows so that nobody else can open it; `node:fs` hands it on and names it nowhere. */
const SHARED_WITH_NOBODY = 0x10000000;

/** Holds the file on Windows so that no other open of it succeeds, as a scanner does, until the answer is called. */
export function heldAlone(file: string): () => void {
  const held = openSync(file, constants.O_RDONLY | SHARED_WITH_NOBODY);
  return () => closeSync(held);
}
