import { carryPacedStream, pacedQueuingStrategy } from "./paced-stream";

/**
 * Relay a byte stream unchanged, emitting a caller-supplied keepalive frame whenever the
 * source has been silent for `idleMs` while the consumer is waiting.
 *
 * The keepalive is a wire-liveness signal, not output: a pull produces at most one, so a
 * stalled consumer never accumulates comments, and the clock resets on every relayed
 * chunk, so an active stream stays byte-identical. Source completion and cancellation
 * stop the timer; cancelling the output cancels the source reader.
 */
export type IdleKeepaliveTimers = {
  setTimeout: (handler: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};

export function withIdleKeepalive(
  source: ReadableStream<Uint8Array>,
  options: { idleMs: number; frame: Uint8Array; timers?: IdleKeepaliveTimers },
): ReadableStream<Uint8Array> {
  const { idleMs, frame } = options;
  const setTimer = options.timers?.setTimeout ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const clearTimer = options.timers?.clearTimeout
    ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const reader = source.getReader();
  // One upstream read outlives a keepalive: the same promise is awaited again on the
  // next pull instead of issuing a second read on the same reader.
  let pending: ReturnType<typeof reader.read> | undefined;
  let timer: unknown;
  let settled = false;
  const disarm = () => {
    if (timer === undefined) return;
    clearTimer(timer);
    timer = undefined;
  };
  const settle = () => {
    settled = true;
    disarm();
  };
  const output = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (settled) return;
      // Hold the resolved value locally: `pending` is reassigned after this pull, and the
      // race below must see the same read it awaited.
      const next = (pending ??= reader.read());
      if (!(idleMs > 0)) {
        const result = await next;
        pending = undefined;
        if (result.done) {
          settle();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
        return;
      }
      let idle = false;
      const expired = new Promise<void>(resolve => {
        timer = setTimer(() => {
          timer = undefined;
          idle = true;
          resolve();
        }, idleMs);
      });
      // A rejected read is handled below; it must not become an unhandled rejection here.
      await Promise.race([next.then(() => undefined, () => undefined), expired]);
      disarm();
      if (idle) {
        try {
          controller.enqueue(frame);
        } catch {
          settle();
        }
        return;
      }
      let result: Awaited<typeof next>;
      try {
        result = await next;
      } catch (error) {
        settle();
        throw error;
      }
      pending = undefined;
      if (result.done) {
        settle();
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      settle();
      try {
        await reader.cancel(reason);
      } catch {
        /* source teardown is best effort */
      }
    },
  }, pacedQueuingStrategy(source));
  return carryPacedStream(source, output);
}
