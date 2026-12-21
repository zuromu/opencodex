import { describe, expect, test } from "bun:test";
import { withIdleKeepalive, type IdleKeepaliveTimers } from "../../src/lib/idle-keepalive";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function manualTimers() {
  const handlers: Array<{ run: () => void; cleared: boolean }> = [];
  const timers: IdleKeepaliveTimers = {
    setTimeout: handler => {
      handlers.push({ run: handler, cleared: false });
      return handlers.length - 1;
    },
    clearTimeout: id => {
      const handler = handlers[id as number];
      if (handler) handler.cleared = true;
    },
  };
  return {
    timers,
    handlers,
    fire: (id: number) => {
      const handler = handlers[id];
      if (handler && !handler.cleared) handler.run();
    },
  };
}

function controlledSource() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelReason: unknown;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel(reason) {
      cancelReason = reason;
    },
  });
  return {
    stream,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    cancelReason: () => cancelReason,
  };
}

async function readText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const { done, value } = await reader.read();
  return done ? null : decoder.decode(value);
}

describe("withIdleKeepalive", () => {
  test("relays source bytes unchanged while the source is active", async () => {
    const source = controlledSource();
    const { timers, handlers } = manualTimers();
    const stream = withIdleKeepalive(source.stream, { idleMs: 1_000, frame: encoder.encode(": k\n\n"), timers });
    const reader = stream.getReader();

    source.push("a");
    expect(await readText(reader)).toBe("a");
    source.push("b");
    expect(await readText(reader)).toBe("b");

    // Every pull armed one timer and the arriving bytes disarmed it again; the
    // last one stays armed because the stream keeps one pull in flight.
    expect(handlers.length).toBeGreaterThanOrEqual(2);
    expect(handlers.slice(0, -1).every(handler => handler.cleared)).toBe(true);
    source.close();
    expect(await readText(reader)).toBeNull();
    expect(handlers.every(handler => handler.cleared)).toBe(true);
  });

  test("emits the keepalive frame after an idle pull and still delivers the pending read", async () => {
    const source = controlledSource();
    const { timers, handlers, fire } = manualTimers();
    const stream = withIdleKeepalive(source.stream, { idleMs: 1_000, frame: encoder.encode(": k\n\n"), timers });
    const reader = stream.getReader();

    const pending = readText(reader);
    await Bun.sleep(2);
    expect(handlers).toHaveLength(1);
    fire(0);
    expect(await pending).toBe(": k\n\n");

    source.push("late");
    expect(await readText(reader)).toBe("late");
    source.close();
    expect(await readText(reader)).toBeNull();
  });

  test("cancelling the output cancels the source and disarms the timer", async () => {
    const source = controlledSource();
    const { timers, handlers } = manualTimers();
    const stream = withIdleKeepalive(source.stream, { idleMs: 1_000, frame: encoder.encode(": k\n\n"), timers });
    const reader = stream.getReader();

    const pending = readText(reader);
    await Bun.sleep(2);
    expect(handlers).toHaveLength(1);
    await reader.cancel("client gone");

    expect(source.cancelReason()).toBe("client gone");
    expect(handlers[0]!.cleared).toBe(true);
    await pending.catch(() => {});
  });
});
