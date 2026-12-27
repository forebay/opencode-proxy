import { spawn } from "node:child_process";

/** What a terminal answers OpenCode's questions for its cursor and its kind. */
const ANSWERS: readonly (readonly [string, string])[] = [
  ["\x1b[6n", "\x1b[1;1R"],
  ["\x1b[c", "\x1b[?62;22c"],
];
/** Leaves the question which variant of a picked model to take, which not every model has. */
const ESCAPE = "\x1b";
const KEY_MILLISECONDS = 500;
const BOUND_MILLISECONDS = 60_000;
/** How long a dialog needs to narrow its list to what was typed, and to close. */
const DIALOG_MILLISECONDS = 2_000;
/** The line under the prompt once it names a model. Until then a prompt opens a dialog. */
const NAMES_A_MODEL = /(Build|No provider selected|Connect a provider) (?!Build No|No |Connect|Ask|\/)\S/;

/** OpenCode's terminal interface, run in a terminal of its own. */
export interface Terminal {
  /** Picks the model that `search` alone finds, in the dialog a user picks one in. */
  picked(search: string): Promise<void>;
  /** Types `text` and enters it until `isTaken` holds, as OpenCode takes a prompt only once it has a model. */
  prompted(text: string, isTaken: () => boolean): Promise<void>;
  /** Everything OpenCode wrote so far, a space in place of each control sequence. */
  written(): string;
  closed(): Promise<void>;
}

function waited(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Starts OpenCode's `binary` on a private server in a terminal, and answers once it takes input.
 * @implNote Node opens no terminal, so util-linux's `script` does, which every Linux has.
 */
export async function openedTerminal(binary: string, directory: string, environment: NodeJS.ProcessEnv): Promise<Terminal> {
  const command = `stty rows 45 cols 150; exec '${binary}' --standalone`;
  const child = spawn("script", ["-qfec", command, "/dev/null"], { cwd: directory, env: { ...environment, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "ignore"] });
  const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    output += text;
    for (const [question, answer] of ANSWERS) if (text.includes(question)) child.stdin.write(answer);
  });
  const written = (): string => output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, " ").replace(/[^\x20-\x7e]+/g, " ").replace(/ +/g, " ");
  /** Calls `meanwhile` until `condition` holds, ending the terminal when it never does. */
  const until = async (condition: () => boolean, meanwhile: () => Promise<void>): Promise<void> => {
    const boundAt = Date.now() + BOUND_MILLISECONDS;
    while (!condition()) {
      if (child.exitCode !== null || Date.now() > boundAt) {
        child.kill();
        throw new Error(`OpenCode's terminal went no further: ${written()}`);
      }
      await meanwhile();
    }
  };
  const typed = async (keys: string, milliseconds: number): Promise<void> => {
    child.stdin.write(keys);
    await waited(milliseconds);
  };
  await until(() => NAMES_A_MODEL.test(written()), () => waited(50));
  return {
    picked: async (search) => {
      for (const text of ["/models", search]) {
        await typed(text, DIALOG_MILLISECONDS);
        await typed("\r", DIALOG_MILLISECONDS);
      }
      await typed(ESCAPE, DIALOG_MILLISECONDS);
    },
    prompted: async (text, isTaken) => {
      child.stdin.write(text);
      await until(isTaken, () => typed("\r", KEY_MILLISECONDS));
    },
    written,
    closed: () => {
      child.kill();
      return ended;
    },
  };
}
