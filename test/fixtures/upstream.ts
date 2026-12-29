import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";

export interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface Upstream {
  readonly url: string;
  readonly received: Received[];
  /** Has `answer` write each reply from now on. */
  answersWith(answer: (response: ServerResponse, request: Received) => void): void;
  close(): Promise<void>;
}

/**
 * A local upstream that records each request and answers 200 with `x-upstream: fake` and a JSON body naming the path,
 * gzip-compressed with its content-encoding and content-length when `gzip` is set and the request does not ask for it plain.
 */
export function fakeUpstream(gzip = false): Promise<Upstream> {
  const received: Received[] = [];
  let answers: ((response: ServerResponse, request: Received) => void) | undefined;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const asked = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
      received.push(asked);
      if (answers !== undefined) {
        answers(response, asked);
        return;
      }
      const body = Buffer.from(JSON.stringify({ upstream: request.url }));
      if (!gzip || request.headers["accept-encoding"] === "identity") {
        response.writeHead(200, { "content-type": "application/json", "x-upstream": "fake" });
        response.end(body);
        return;
      }
      const compressed = gzipSync(body);
      response.writeHead(200, { "content-type": "application/json", "x-upstream": "fake", "content-encoding": "gzip", "content-length": String(compressed.length) });
      response.end(compressed);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        received,
        answersWith: (answer) => void (answers = answer),
        close: () => new Promise((closed) => {
          server.close(() => closed());
          server.closeAllConnections();
        }),
      });
    });
  });
}
