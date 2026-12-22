import { installOpencode, OPENCODE_VERSIONS } from "./opencode-cli.js";

/** Installs every OpenCode the tests run, once, before any test file starts. */
export default function setup(): void {
  OPENCODE_VERSIONS.forEach(installOpencode);
}
