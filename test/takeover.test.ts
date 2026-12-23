import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installedOpencode, isolatedEnvironment, madeFolders, OPENCODE_VERSIONS, opencodeBinary, processesOf, ranOpencode, withoutCredentials, withVariables, type Ran } from "./fixtures/opencode-cli.js";
import { anthropicStream } from "./fixtures/own-provider.js";
import { fakeUpstream, type Upstream } from "./fixtures/upstream.js";

const RUN_BOUND = 300_000;
const OPENCODE_BOUND = 180_000;
const INSTALL_BOUND = 600_000;
const TEARDOWN_BOUND = 60_000;
const HOOK_ANSWER = "answered by the hook";

let base: string;
let network: Upstream;

/** An OpenCode plugin with a provider at `baseURL` whose requests its `http.request` hook answers itself. */
function pluginSource(baseURL: string): string {
  return `const answer = ${JSON.stringify(anthropicStream(HOOK_ANSWER))};
export default {
  id: "takeover",
  async setup(ctx) {
    await ctx.provider.transform((editor) => editor.add({
      info: { id: "takeover", name: "takeover", activation: "enabled", package: "@opencode/ai/providers/anthropic-compatible", settings: { baseURL: ${JSON.stringify(baseURL)}, apiKey: "placeholder" } },
      models: [{ id: "m", modelID: "m", providerID: "takeover", name: "m", capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 0 }, cost: [], status: "active", enabled: true, limit: { context: 200000, output: 64000 } }],
    }));
    await ctx.session.hook("http.request", (event) => {
      event.response = new Response(answer, { status: 200, headers: { "content-type": "text/event-stream" } });
    }, { providerID: "takeover" });
  },
};
`;
}

function asked(binary: string): Promise<Ran> {
  const configDirectory = join(base, "config-dir");
  const project = join(base, "project");
  const environment = isolatedEnvironment(base, configDirectory);
  madeFolders(environment, [project, join(configDirectory, "plugins")]);
  writeFileSync(join(configDirectory, "plugins", "takeover.js"), pluginSource(`${network.url}/v1`));
  return ranOpencode(binary, ["run", "-m", "takeover/m", "say hi"], project, withVariables(withoutCredentials(process.env), environment), OPENCODE_BOUND);
}

beforeAll(installedOpencode, INSTALL_BOUND);

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ocp-takeover-")));
  network = await fakeUpstream();
});

afterEach(async () => {
  await network.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}, TEARDOWN_BOUND);

describe.each(OPENCODE_VERSIONS)("a plugin inside OpenCode %s", (version) => {
  it("answers a model request itself through the http.request hook, and OpenCode sends none", async () => {
    const binary = opencodeBinary(version);

    const run = await asked(binary);

    expect(network.received).toEqual([]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(HOOK_ANSWER);
    expect(processesOf(binary)).toEqual([]);
  }, RUN_BOUND);
});
