import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** The model of the user's own provider, and what it answers. */
export const OWN_MODEL = "own/m";
export const OWN_ANSWER = "served by the user's own provider";

/** A whole Anthropic stream whose one text is `text`. */
export function anthropicStream(text: string): string {
  const events: readonly (readonly [string, object])[] = [
    ["message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", {}],
  ];
  return events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join("");
}

export interface OwnProvider {
  /** What `opencode.json` holds for it. */
  readonly config: object;
  close(): Promise<void>;
}

/** A provider the user configured in `opencode.json`, whose server on this machine answers every request at once. */
export async function ownProvider(): Promise<OwnProvider> {
  const server = createServer((request, response) => {
    request.resume().on("end", () => response.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicStream(OWN_ANSWER)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const settings = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "the user's own key" };
  const models = { m: { name: "m", limit: { context: 200000, output: 8000 } } };
  return {
    config: { providers: { own: { name: "own", package: "@opencode/ai/providers/anthropic-compatible", settings, models } } },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
