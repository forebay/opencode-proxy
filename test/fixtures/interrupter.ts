/**
 * An OpenCode plugin that interrupts the session it sees running once `record` holds a call to the provider and, when
 * `head` is set, the reply's first text reached OpenCode.
 */
export function interrupterSource(record: string, head: boolean): string {
  return `import { existsSync, readFileSync } from "node:fs";
const called = () => existsSync(${JSON.stringify(record)}) && readFileSync(${JSON.stringify(record)}, "utf8").includes("handled");
export default {
  id: "interrupter",
  setup(ctx) {
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [${head ? '"session.text.delta"' : '"session.execution.started"'}] })) {
        while (!called()) await new Promise((resolve) => setTimeout(resolve, 50));
        await ctx.session.interrupt({ sessionID: event.data.sessionID });
        return;
      }
    })();
  },
};
`;
}
