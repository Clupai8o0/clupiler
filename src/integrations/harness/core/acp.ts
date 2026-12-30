import {
  JsonRpcClient,
  type JsonRpcHandlers,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./jsonRpc";

export type { JsonRpcMessage };

export type AcpHandlers = {
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (
    id: number,
    method: string,
    params: unknown,
  ) => void | Promise<void>;
};

/** The phone apps keep a request's number in 32 bits. A larger one makes the whole chat unreadable there. */
const MAX_REQUEST_ID = 2 ** 31 - 1;

/** ACP JSON-RPC client — thin wrapper preserving the Cursor numeric-id API. */
export class AcpClient {
  private readonly rpc: JsonRpcClient;
  private readonly requestIds = new Map<number, JsonRpcId>();
  private nextLocalId = 2 ** 30;

  constructor(
    sessionId: string,
    private readonly handlers: AcpHandlers,
  ) {
    const rpcHandlers: JsonRpcHandlers = {
      onNotification: (method, params) =>
        this.handlers.onNotification?.(method, params),
      onRequest: (id, method, params) => {
        if (!this.handlers.onRequest) {
          void this.rpc.respondError(id, { code: -32601, message: "Method not found" })
            .catch(() => undefined);
          return;
        }
        // Keep a whole number that fits, unless an outstanding request already uses it.
        let local = id;
        if (typeof local !== "number" || !Number.isInteger(local) ||
          Math.abs(local) > MAX_REQUEST_ID || this.requestIds.has(local)) {
          while (this.requestIds.has(this.nextLocalId)) {
            this.nextLocalId++;
          }
          local = this.nextLocalId++;
        }
        this.requestIds.set(local, id);
        void this.handlers.onRequest(local, method, params);
      },
    };
    this.rpc = new JsonRpcClient(sessionId, rpcHandlers, {
      includeJsonrpc: true,
      label: "acp",
    });
  }

  pushLine(line: string) {
    this.rpc.pushLine(line);
  }

  close(error?: Error) {
    this.requestIds.clear();
    this.rpc.close(error);
  }

  rejectPending(error?: Error) {
    this.rpc.rejectPending(error);
  }

  request<T>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    return this.rpc.request<T>(method, params, timeoutMs);
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.rpc.notify(method, params);
  }

  private takeRequestId(id: number): JsonRpcId {
    const original = this.requestIds.get(id);
    this.requestIds.delete(id);
    return original ?? id;
  }

  respond(id: number, result: unknown): Promise<void> {
    return this.rpc.respond(this.takeRequestId(id), result);
  }

  respondError(
    id: number,
    error: { code: number; message: string; data?: unknown },
  ): Promise<void> {
    return this.rpc.respondError(this.takeRequestId(id), error);
  }
}
