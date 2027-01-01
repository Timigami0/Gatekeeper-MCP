/**
 * Finds every stdio message that no handler of ours took, so that it is audited: stdio has no
 * bucket (SD2). The SDK refuses such messages in several places, so they are not predicted
 * here. Instead each delivery to a server is followed, and what the SDK answers or drops on
 * its own is watched on the wire. Calls that handlers took, and rows still being written here,
 * are kept until they settle, for shutdown to wait on. Nothing here writes to stdout.
 *
 * Exempt: a notification (a message with a method and no id), and a listing or discovery that
 * succeeded.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { deserializeMessage, type McpServer } from '@modelcontextprotocol/server';
import type { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { UNAUDITED_METHODS } from '../server.js';

interface Delivery {
  taken: boolean;
  succeeded: boolean;
}

type Record = (method: string | null, name: unknown) => Promise<unknown>;

interface Message {
  readonly id?: unknown;
  readonly method?: string;
  readonly params?: { readonly name?: unknown; readonly uri?: unknown };
  readonly result?: unknown;
  readonly error?: unknown;
}

/** What ReadBuffer says when input passes its limit; it then drops the input and closes. */
const OVERSIZED = 'ReadBuffer exceeded';
const LISTEN_ACKNOWLEDGED = 'notifications/subscriptions/acknowledged';

/** `refused` is called when the SDK has stopped reading: stdin will then never end. */
export function createStdioAudit(record: Record, refused: () => void) {
  const current = new AsyncLocalStorage<Delivery>();
  const pending = new Set<Promise<unknown>>();
  /** Holds `work` until it settles. Its failure is reported where it was started. */
  const follow = (work: Promise<unknown>): void => {
    const done = (): void => void pending.delete(settled);
    const settled: Promise<unknown> = work.then(done, done);
    pending.add(settled);
  };
  const note = (method: string | null = null, name: unknown = null): void => follow(record(method, name));

  /** A line the SDK skips or rejects without answering, and a response nobody asked for. */
  function inspect(line: string): void {
    try {
      if ('method' in deserializeMessage(line)) return;
    } catch {
      // Not JSON, or not one JSON-RPC message: a batch is neither.
    }
    note();
  }

  return {
    /** Called by a handler's pipeline: this delivery was taken, and `done` is its call. */
    taken(done: Promise<unknown>): void {
      follow(done);
      const delivery = current.getStore();
      if (delivery !== undefined) delivery.taken = true;
    },

    /** Follows every request delivered to this server instance. */
    watchServer(server: McpServer): McpServer {
      const connect = server.connect.bind(server);
      server.connect = async (channel) => {
        await connect(channel);
        const deliver = channel.onmessage!;
        channel.onmessage = (message, extra) => {
          const { id, method, params } = message as Message;
          if (id === undefined || method === undefined) return deliver(message, extra);
          const delivery: Delivery = { taken: false, succeeded: false };
          current.run(delivery, () => deliver(message, extra));
          // The SDK reaches a handler, or answers without one, in microtasks.
          setImmediate(() => {
            if (delivery.taken || (delivery.succeeded && UNAUDITED_METHODS.has(method))) return;
            note(method, params?.name ?? params?.uri);
          });
        };
      };
      return server;
    },

    /** Watches what the SDK reads, and what it answers without any server instance. */
    watchWire(transport: StdioServerTransport, input: NodeJS.ReadableStream): void {
      let partial = Buffer.alloc(0);
      /** A closed transport reads no more; what closed it for its size is already recorded. */
      let closed = false;
      const scan = (chunk: Buffer) => {
        if (closed) return;
        let rest = Buffer.concat([partial, chunk]);
        for (let end = rest.indexOf(10); end !== -1; end = rest.indexOf(10)) {
          inspect(rest.toString('utf8', 0, end).replace(/\r$/, ''));
          rest = rest.subarray(end + 1);
        }
        partial = Buffer.from(rest);
      };
      // A last line with no newline is never read by the SDK.
      input.once('end', () => {
        if (!closed && partial.length > 0) note();
        partial = Buffer.alloc(0);
      });

      const send = transport.send.bind(transport);
      transport.send = (message) => {
        const { method, result, error } = message as Message;
        const delivery = current.getStore();
        if (delivery !== undefined) {
          if (result !== undefined) delivery.succeeded = true;
        } else if (error !== undefined || method === LISTEN_ACKNOWLEDGED) {
          // Answered by the SDK's entry: no server, so no handler, saw it.
          note();
        }
        return send(message);
      };

      const close = transport.close.bind(transport);
      transport.close = () => {
        closed = true;
        // Before the transport decides whether anyone still reads the input.
        input.off('data', scan);
        return close();
      };

      const start = transport.start.bind(transport);
      transport.start = () => {
        const report = transport.onerror;
        transport.onerror = (error) => {
          report?.(error);
          if (error.message.startsWith(OVERSIZED)) {
            note();
            refused();
          }
        };
        const started = start();
        // After the transport's reader, so that an input it refuses is not also scanned.
        input.on('data', scan);
        return started;
      };
    },

    /** Resolves once every call has settled and every audit row that is due has been attempted. */
    async drained(): Promise<void> {
      do {
        // A delivery reaches its handler, or is noted, only after a turn of the event loop.
        await new Promise((resolve) => setImmediate(resolve));
        await Promise.all(pending);
      } while (pending.size > 0);
    },
  };
}
