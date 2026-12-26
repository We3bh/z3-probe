import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { Z3HealthSnapshot } from "../../shared/contracts.ts";
import type { Z3Poller } from "../poller/z3Poller.ts";
import type { RingBufferStore } from "../store/ringBufferStore.ts";
import { decorateSnapshot } from "./requestSchemas.ts";

interface ActiveSseStreamHandle {
  close: () => Promise<void>;
  abort: () => void;
}

const DEFAULT_SSE_CLOSE_TIMEOUT_MS = 150;

export interface SseStreamPoolOptions {
  readonly store: RingBufferStore;
  readonly poller: Z3Poller;
  readonly maxSseClients: number;
  readonly sseHeartbeatMs: number;
  readonly publicReadonlyDemo: boolean;
}

export interface SseStreamPool {
  readonly handleStream: (c: Context) => Response | Promise<Response>;
  readonly closeAllStreams: (timeoutMs?: number) => Promise<void>;
  readonly getActiveSseClientCount: () => number;
}

export function createSseStreamPool(opts: SseStreamPoolOptions): SseStreamPool {
  let activeSseClients = 0;
  const activeStreamClosers = new Set<ActiveSseStreamHandle>();

  const handleStream = (c: Context): Response | Promise<Response> => {
    if (activeSseClients >= opts.maxSseClients) {
      c.header("Retry-After", "15");
      return c.json(
        {
          error: "Maximum concurrent SSE clients reached",
          code: "SSE_CAPACITY_EXCEEDED",
        },
        429,
      );
    }

    activeSseClients += 1;
    let slotReleased = false;

    return streamSSE(c, async (stream) => {
      let resolveClose!: () => void;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });

      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let onSnapshot: ((snap: Z3HealthSnapshot) => void) | null = null;
      let closePromise: Promise<void> | null = null;

      const cleanup = (): void => {
        if (slotReleased) return;
        slotReleased = true;
        activeSseClients = Math.max(0, activeSseClients - 1);
        activeStreamClosers.delete(streamHandle);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (onSnapshot) {
          opts.poller.off("snapshot", onSnapshot);
          onSnapshot = null;
        }
        c.req.raw.signal?.removeEventListener("abort", cleanup);
        resolveClose();
      };

      const forceClose = async (): Promise<void> => {
        cleanup();
        if (!closePromise) {
          closePromise = (async () => {
            try {
              if (!stream.closed) {
                await stream.close();
              }
            } catch {
              // Ignore already-closed / aborted stream errors
            }
          })();
        }
        await closePromise;
      };

      const forceAbort = (): void => {
        cleanup();
        try {
          if (!stream.aborted) {
            stream.abort();
          }
        } catch {
          // Ignore already-aborted stream errors
        }
      };

      const streamHandle: ActiveSseStreamHandle = {
        close: forceClose,
        abort: forceAbort,
      };

      activeStreamClosers.add(streamHandle);
      stream.onAbort(cleanup);
      c.req.raw.signal?.addEventListener("abort", cleanup, { once: true });
      if (c.req.raw.signal?.aborted) {
        cleanup();
        return;
      }

      try {
        const initial = opts.store.latest() ?? (await opts.poller.pollOnce().catch(() => null));
        if (initial && !slotReleased && !stream.aborted && !stream.closed) {
          const decorated = decorateSnapshot(initial, opts.publicReadonlyDemo);
          await stream.writeSSE({
            event: "snapshot",
            data: JSON.stringify(decorated),
            id: String(decorated.timestampMs),
          });
        }

        if (slotReleased || stream.aborted || stream.closed) {
          cleanup();
          return;
        }

        onSnapshot = (snap: Z3HealthSnapshot): void => {
          if (slotReleased || stream.aborted || stream.closed) return;
          const decorated = decorateSnapshot(snap, opts.publicReadonlyDemo);
          void stream
            .writeSSE({
              event: "snapshot",
              data: JSON.stringify(decorated),
              id: String(decorated.timestampMs),
            })
            .catch(() => cleanup());
        };
        opts.poller.on("snapshot", onSnapshot);

        heartbeatTimer = setInterval(() => {
          if (slotReleased || stream.aborted || stream.closed) {
            cleanup();
            return;
          }
          void stream
            .writeSSE({
              event: "heartbeat",
              data: JSON.stringify({ timestampSec: Math.floor(Date.now() / 1000) }),
            })
            .catch(() => cleanup());
        }, opts.sseHeartbeatMs);
        heartbeatTimer.unref?.();

        await closedPromise;
      } finally {
        cleanup();
      }
    });
  };

  const closeAllStreams = async (timeoutMs = DEFAULT_SSE_CLOSE_TIMEOUT_MS): Promise<void> => {
    const handles = [...activeStreamClosers];
    if (handles.length === 0) return;

    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_SSE_CLOSE_TIMEOUT_MS;
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const allClosed = Promise.allSettled(handles.map((handle) => handle.close()));

    try {
      await Promise.race([
        allClosed.then(() => undefined),
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            resolve();
          }, effectiveTimeoutMs);
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }

    if (timedOut) {
      for (const handle of handles) {
        handle.abort();
      }
    }
  };

  return {
    handleStream,
    closeAllStreams,
    getActiveSseClientCount: () => activeSseClients,
  };
}
