import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServedRecord } from "../src/served-record.js";
import type { Routing } from "../src/services.js";

interface Answer {
  readonly unkept: string | null;
  readonly is_read: number;
}

const HELD: Answer = { unkept: "the file served.json cannot be used", is_read: 0 };
const READ: Answer = { unkept: null, is_read: 1 };
const FULL: Answer = { unkept: "the file served.json cannot be written", is_read: 1 };

/** A record whose calls into C each run until `next` ends the oldest one with what it answers. */
async function recordOver() {
  const ends: ((answered: Answer) => void)[] = [];
  const counts = { calls: 0, released: 0 };
  const warned: string[] = [];
  const keep_servers = (): Promise<Answer> => {
    counts.calls++;
    return new Promise((resolve) => ends.push(resolve));
  };
  const servers_open = async (): Promise<unknown> => ({ release: () => counts.released++ });
  const record = await ServedRecord.opened({ keep_servers, servers_open } as unknown as Routing, "served.json", (message) => warned.push(message));
  const next = async (answered: Answer): Promise<void> => {
    ends.shift()!(answered);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { record, counts, warned, next };
}

/** Whether it has settled by now, asked again as often as wanted. */
function watched(promise: Promise<void>): () => boolean {
  let hasSettled = false;
  void promise.then(() => (hasSettled = true));
  return () => hasSettled;
}

describe("the record of who served a model", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("lets a request go after two seconds when the disk never answers, and says so once", async () => {
    const { record, counts, warned } = await recordOver();
    const requests = [watched(record.read()), watched(record.read())];
    await vi.advanceTimersByTimeAsync(1999);
    expect(requests.map((hasSettled) => hasSettled())).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.map((hasSettled) => hasSettled())).toEqual([true, true]);
    void record.read();
    await vi.advanceTimersByTimeAsync(2000);
    expect(counts.calls).toBe(1);
    expect(warned).toEqual(["the file served.json was not read within 2000 ms, so it is not known which provider served a model before"]);
  });

  it("is read again for a request while it never was, and for none once it was", async () => {
    const { record, counts, warned, next } = await recordOver();
    await next(HELD);
    const first = watched(record.read());
    expect(counts.calls).toBe(2);
    await next(HELD);
    expect(first()).toBe(true);
    const second = watched(record.read());
    await next(READ);
    expect(second()).toBe(true);
    await record.read();
    expect(counts.calls).toBe(3);
    expect(warned).toEqual([HELD.unkept]);
  });

  it("is waited for by three requests in vain, and for a tenth of a second by each after them", async () => {
    const { record, counts, next } = await recordOver();
    await next(HELD);
    for (let request = 0; request < 3; request++) {
      const waiting = watched(record.read());
      await vi.advanceTimersByTimeAsync(0);
      expect(waiting()).toBe(false);
      await next(HELD);
      expect(waiting()).toBe(true);
    }
    const fourth = watched(record.read());
    await vi.advanceTimersByTimeAsync(99);
    expect(fourth()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(fourth()).toBe(true);
    const fifth = watched(record.read());
    await next(READ);
    expect(fifth()).toBe(true);
    expect(counts.calls).toBe(6);
  });

  it("lets a request go as soon as the reading that ran before it came through", async () => {
    const { record, next } = await recordOver();
    const request = watched(record.read());
    await next(READ);
    expect(request()).toBe(true);
  });

  it("tries a write that failed last once more at the stop", async () => {
    const { record, counts, next } = await recordOver();
    await next(FULL);
    const stop = watched(record.release(3000));
    await vi.advanceTimersByTimeAsync(0);
    expect(counts.calls).toBe(2);
    await next(FULL);
    expect(stop()).toBe(true);
    expect(counts).toEqual({ calls: 2, released: 1 });
  });

  it("writes nothing more at the stop when the last write went well", async () => {
    const { record, counts, next } = await recordOver();
    await next(READ);
    await record.release(3000);
    expect(counts).toEqual({ calls: 1, released: 1 });
  });

  it("holds a stop up for the time it is given in all, and stays whole for the call that still runs", async () => {
    const { record, counts, next } = await recordOver();
    record.keep();
    const stop = watched(record.release(3000));
    await vi.advanceTimersByTimeAsync(1000);
    await next(READ);
    await vi.advanceTimersByTimeAsync(1999);
    expect(stop()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop()).toBe(true);
    await next(FULL);
    expect(counts).toEqual({ calls: 2, released: 0 });
  });

  it("starts no call for what still waits when the stop's time is over", async () => {
    const { record, counts, next } = await recordOver();
    record.keep();
    const stop = record.release(3000);
    await vi.advanceTimersByTimeAsync(3000);
    await stop;
    await next(READ);
    expect(counts.calls).toBe(1);
  });
});
