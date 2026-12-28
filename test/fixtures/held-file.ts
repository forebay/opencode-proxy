import { chmodSync, closeSync, constants, openSync, statSync } from "node:fs";

/** libuv's UV_FS_O_EXLOCK, which opens a file on Windows so that nobody else can open it; `node:fs` hands it on and names it nowhere. */
const SHARED_WITH_NOBODY = 0x10000000;
const NO_RIGHTS = 0;

const isWindows = process.platform === "win32";

/** Whether a file can be kept from this process at all: root on Linux and macOS opens every one. */
export const CAN_HOLD_A_FILE = isWindows || process.getuid!() !== 0;

function withoutRights(file: string): () => void {
  const { mode } = statSync(file);
  chmodSync(file, NO_RIGHTS);
  return () => chmodSync(file, mode);
}

/**
 * Has no other open of the file succeed until the answer is called: held as a scanner does on Windows, and without the right to
 * open it on Linux and macOS, where an open file keeps nobody out.
 */
export function heldAlone(file: string): () => void {
  if (!isWindows) return withoutRights(file);
  const held = openSync(file, constants.O_RDONLY | SHARED_WITH_NOBODY);
  return () => closeSync(held);
}
