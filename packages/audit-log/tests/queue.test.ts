import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditLog, HttpTransport, PrismaTransport, QueueTransport } from "../src/index";
import type { AuditEntry, AuditTransport } from "../src/index";

const entry = (n: number): AuditEntry => ({ id: String(n), action: "a" });

function batchTransport(fail: (call: number) => unknown = () => undefined) {
  const batches: string[][] = [];
  let calls = 0;
  const transport: AuditTransport = {
    send: () => Promise.reject(new Error("unused")),
    async sendBatch(entries) {
      const error = fail(++calls);
      if (error) throw error;
      batches.push(entries.map((e) => e.id!));
    },
  };
  return { transport, batches, calls: () => calls };
}

describe("QueueTransport", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("does not wait for the write, then writes at the interval", async () => {
    const { transport, batches } = batchTransport();
    const queue = new QueueTransport({ transport, flushIntervalMs: 100 });
    await queue.send(entry(1));
    await queue.send(entry(2));
    expect(batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(batches).toEqual([["1", "2"]]);
  });

  it("writes full batches at once", async () => {
    const { transport, batches } = batchTransport();
    const queue = new QueueTransport({ transport, batchSize: 2 });
    for (let n = 1; n <= 5; n++) await queue.send(entry(n));
    await queue.flush();
    expect(batches.flat()).toEqual(["1", "2", "3", "4", "5"]);
    expect(batches.every((b) => b.length <= 2)).toBe(true);
  });

  it("retries, then hands over the lost entries and carries on", async () => {
    const onError = vi.fn();
    const { transport, batches, calls } = batchTransport((n) => n <= 3 && new Error("down"));
    const queue = new QueueTransport({ transport, batchSize: 1, retryDelayMs: 10, onError });
    await queue.send(entry(1));
    await queue.send(entry(2));
    const flushed = queue.flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flushed;
    expect(calls()).toBe(4);
    expect(onError.mock.calls).toEqual([[expect.any(Error), [entry(1)]]]);
    expect(batches).toEqual([["2"]]);
  });

  it("does not retry permanent errors", async () => {
    const onError = vi.fn();
    const { transport, calls } = batchTransport(() =>
      Object.assign(new Error("HTTP 400"), { retryable: false }),
    );
    const queue = new QueueTransport({ transport, onError });
    await queue.send(entry(1));
    await queue.flush();
    expect(calls()).toBe(1);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("retries only the failed entries without sendBatch", async () => {
    const sent: string[] = [];
    let failed = false;
    const queue = new QueueTransport({
      retryDelayMs: 1,
      transport: {
        async send({ id }) {
          if (id === "2" && !failed) {
            failed = true;
            throw new Error("once");
          }
          sent.push(id!);
        },
      },
    });
    for (let n = 1; n <= 3; n++) await queue.send(entry(n));
    const flushed = queue.flush();
    await vi.advanceTimersByTimeAsync(10);
    await flushed;
    expect(sent).toEqual(["1", "3", "2"]);
  });

  it("refuses entries when full, counting those being written", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const queue = new QueueTransport({
      transport: { send: () => gate },
      batchSize: 1,
      maxQueueSize: 2,
    });
    await queue.send(entry(1));
    await vi.advanceTimersByTimeAsync(0);
    await queue.send(entry(2));
    const audit = createAuditLog({ transports: [queue] });
    await expect(audit.log({ action: "x" })).rejects.toThrow("queue is full");
    release();
    await queue.flush();
    await expect(queue.send(entry(3))).resolves.toBeUndefined();
    await queue.close();
  });

  it("never strands an entry queued while a run is ending", async () => {
    // Shifts the second entry by one microtask at a time across the end of the run.
    for (let ticks = 0; ticks < 40; ticks++) {
      const { transport, batches } = batchTransport();
      const queue = new QueueTransport({ transport, waitUntil: () => undefined });
      await queue.send(entry(1));
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      await queue.send(entry(2));
      await vi.advanceTimersByTimeAsync(0);
      expect(batches.flat()).toEqual(["1", "2"]);
    }
  });

  it("gives waitUntil a promise covering the write, and tolerates its absence", async () => {
    const { transport, batches } = batchTransport();
    const waitUntil = vi.fn();
    const queue = new QueueTransport({ transport, waitUntil });
    await queue.send(entry(1));
    await waitUntil.mock.calls[0]?.[0];
    expect(batches).toEqual([["1"]]);
    waitUntil.mockImplementation(() => {
      throw new Error("outside a request scope");
    });
    await queue.send(entry(2));
    await queue.flush();
    expect(batches).toEqual([["1"], ["2"]]);
  });

  it("audit.flush() covers calls that were not awaited; close() refuses new ones", async () => {
    const { transport, batches } = batchTransport();
    const audit = createAuditLog({
      transports: [new QueueTransport({ transport })],
      context: async () => ({ correlationId: "c" }),
    });
    void audit.log({ action: "a", id: "1" });
    await audit.flush();
    expect(batches).toEqual([["1"]]);
    void audit.log({ action: "a", id: "2" });
    await audit.close();
    expect(batches).toEqual([["1"], ["2"]]);
    await expect(audit.log({ action: "a" })).rejects.toThrow("closed");
  });

  it("batches through Prisma and HTTP only when asked", async () => {
    const create = vi.fn().mockResolvedValue({});
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    for (const batch of [false, true]) {
      const transport = new PrismaTransport({ model: { create, createMany }, batch });
      const queue = new QueueTransport({ transport });
      await queue.send(entry(1));
      await queue.send(entry(2));
      await queue.flush();
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect(createMany).toHaveBeenCalledOnce();
    expect(() => new PrismaTransport({ model: { create }, batch: true })).toThrow("createMany");

    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const http = new QueueTransport({ transport: new HttpTransport({ url: "u", batch: true }) });
    await http.send(entry(1));
    await http.send(entry(2));
    await http.flush();
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]).toMatchObject([
      "u",
      { body: JSON.stringify([entry(1), entry(2)]) },
    ]);
  });
});
