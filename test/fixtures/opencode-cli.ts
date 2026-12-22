import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPOSITORY = resolve(import.meta.dirname, "..", "..");
const INSTALLS = join(REPOSITORY, "node_modules", ".cache", "opencode");
const PLATFORM_NAMES: Readonly<Record<string, string>> = { win32: "windows", darwin: "darwin", linux: "linux" };

/** What `test/opencode-version.json` pins: the package a user installs, the oldest version supported and the newest tested. */
interface OpencodePins {
  readonly package: string;
  readonly version: string;
  readonly newest: string;
}

const PINS = JSON.parse(readFileSync(join(REPOSITORY, "test", "opencode-version.json"), "utf8")) as OpencodePins;

/** The OpenCode versions this system tests: the oldest supported everywhere, and the newest pinned on Linux too. */
export const OPENCODE_VERSIONS: readonly string[] = process.platform === "linux" ? [PINS.version, PINS.newest] : [PINS.version];

/**
 * `base` with each of `overrides` set, any variable of the same name in another case removed first.
 * @implNote Windows names variables case-insensitively, and a forked worker inherits them upper-cased, so a lower-case
 * `npm_config_cache` beside an inherited `NPM_CONFIG_CACHE` would lose to it.
 */
export function withVariables(base: NodeJS.ProcessEnv, overrides: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const replaced = new Set(Object.keys(overrides).map((name) => name.toLowerCase()));
  const kept = Object.entries(base).filter(([name]) => !replaced.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...overrides };
}

/** The package that holds OpenCode's binary for this system. */
function platformPackage(): string {
  return `cli-${PLATFORM_NAMES[process.platform] ?? process.platform}-${process.arch}`;
}

export function opencodeBinary(version: string): string {
  return join(INSTALLS, version, "node_modules", dirname(PINS.package), platformPackage(), "bin", process.platform === "win32" ? "opencode.exe" : "opencode");
}

function installed(command: string, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd: directory, env, stdio: "ignore", shell: true });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} answered ${code}`))));
  });
}

/**
 * Installs `version` of OpenCode under the repository's `node_modules`, once.
 * @implNote Only this system's package: OpenCode's own names every C library's as an optional dependency, over 1 GB on
 * Linux. npm's cache is moved beside it, so the install writes nothing in the real home. The install becomes visible by
 * a rename, so one that was cut off is never taken for whole. It does not block: a slow download would keep the test
 * worker from answering vitest, which then fails a green run.
 */
async function installOpencode(version: string): Promise<void> {
  if (existsSync(opencodeBinary(version))) return;
  mkdirSync(INSTALLS, { recursive: true });
  const partial = mkdtempSync(join(INSTALLS, "partial-"));
  try {
    writeFileSync(join(partial, "package.json"), JSON.stringify({ private: true }));
    const env = withVariables(process.env, { npm_config_cache: join(INSTALLS, "npm-cache"), npm_config_update_notifier: "false" });
    const named = `${dirname(PINS.package)}/${platformPackage()}@${version}`;
    await installed(`npm install --ignore-scripts --no-audit --no-fund ${JSON.stringify(named)}`, partial, env);
    rmSync(join(INSTALLS, version), { recursive: true, force: true });
    renameSync(partial, join(INSTALLS, version));
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  if (!existsSync(opencodeBinary(version))) throw new Error(`the install of ${PINS.package}@${version} left no ${opencodeBinary(version)}`);
}

/** Installs every OpenCode version this system tests, which a test file that runs one calls first. */
export async function installedOpencode(): Promise<void> {
  for (const version of OPENCODE_VERSIONS) await installOpencode(version);
}

export interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `binary` with `parameters` in `directory` under `env`, killed after `bound` milliseconds. */
function ran(binary: string, parameters: readonly string[], directory: string, env: NodeJS.ProcessEnv, bound: number): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, parameters, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const timer = setTimeout(() => child.kill(), bound);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}

/**
 * Runs OpenCode's `binary` with `parameters` on a private server, which ends with the run.
 * @implNote Without `--standalone` it would start or join the user's shared background server on its fixed port.
 */
export function ranOpencode(binary: string, parameters: readonly string[], directory: string, env: NodeJS.ProcessEnv, bound: number): Promise<Ran> {
  return ran(binary, ["--standalone", ...parameters], directory, env, bound);
}

/** An OpenCode server that lives on between runs, as the user's shared one does. */
export interface OpencodeServer {
  run(parameters: readonly string[], directory: string, bound: number): Promise<Ran>;
  stop(): Promise<void>;
  /** Ends the server as a crash does, with no word to its plugins. */
  kill(): Promise<void>;
}

/**
 * Starts OpenCode's shared server on a free port, with the environment `env` alone, whose `XDG_STATE_HOME` it is
 * registered in.
 * @implNote Never `opencode service start`, whose port is fixed, so it cannot meet one the user runs.
 */
export async function startedServer(binary: string, directory: string, env: NodeJS.ProcessEnv): Promise<OpencodeServer> {
  const server = spawn(binary, ["serve", "--service", "--port", "0"], { cwd: directory, env, stdio: ["ignore", "pipe", "ignore"] });
  const ended = new Promise<void>((resolve) => server.once("close", () => resolve()));
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    server.once("error", reject);
    void ended.then(() => reject(new Error(`OpenCode's server ended before it listened: ${output}`)));
    server.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const listening = /listening on (http:\/\/\S+)/.exec(output);
      if (listening !== null) resolve(listening[1]!);
    });
  });
  const { password } = JSON.parse(readFileSync(join(env.XDG_STATE_HOME!, "opencode", "service.json"), "utf8")) as { password: string };
  const secured = { ...env, OPENCODE_PASSWORD: password };
  return {
    run: (parameters, directory, bound) => ran(binary, ["--server", url, ...parameters], directory, secured, bound),
    stop: () => {
      server.kill();
      return ended;
    },
    kill: () => {
      server.kill("SIGKILL");
      return ended;
    },
  };
}

/** The processes running `binary` now, by command line, so a server a run left behind shows. */
export function processesOf(binary: string): string[] {
  const listed =
    process.platform === "win32"
      ? execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process opencode -ErrorAction SilentlyContinue | ForEach-Object Path; exit 0"], { encoding: "utf8" })
      : execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8" });
  return listed.split(/\r?\n/).filter((line) => line.toLowerCase().includes(binary.toLowerCase()));
}

/** `env` without any variable naming a credential OpenCode would read on its own, which a run must not have. */
export function withoutCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/_API_KEY$|_AUTH_TOKEN$/i.test(name)));
}

/**
 * The variables that keep OpenCode, its Bun and npm inside `base`, out of the real home and off the network: only the
 * machine itself is reached, everything else through a proxy that is not there.
 */
export function isolatedEnvironment(base: string, configDirectory: string): Record<string, string> {
  const home = join(base, "user");
  const nowhere = "http://127.0.0.1:9";
  return {
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_DIR: configDirectory,
    XDG_CONFIG_HOME: join(base, "xdg", "config"),
    XDG_DATA_HOME: join(base, "xdg", "data"),
    XDG_CACHE_HOME: join(base, "xdg", "cache"),
    XDG_STATE_HOME: join(base, "xdg", "state"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(base, "tmp"),
    TMP: join(base, "tmp"),
    TMPDIR: join(base, "tmp"),
    npm_config_cache: join(base, "npm-cache"),
    HTTP_PROXY: nowhere,
    HTTPS_PROXY: nowhere,
    NO_PROXY: "127.0.0.1,localhost",
  };
}

/** Makes the folders `environment` names that OpenCode expects to be there, and `more`. */
export function madeFolders(environment: Readonly<Record<string, string>>, more: readonly string[]): void {
  for (const folder of [environment.TEMP!, environment.APPDATA!, environment.LOCALAPPDATA!, ...more]) mkdirSync(folder, { recursive: true });
}
