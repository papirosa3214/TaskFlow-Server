import { on, once } from "node:events";
import { WebSocket } from "ws";

const protocol = "2";
const timeoutMs = 15_000;
// T3 writes an idle heartbeat every 20 seconds.
const streamIdleMs = 45_000;

export type T3Host = { id: string; label: string; origin: URL; bearer: () => string | undefined };

export class T3Error extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new T3Error(502, "Invalid T3 response");
  }
  return value as Record<string, unknown>;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new T3Error(502, "Invalid T3 list");
  return value;
}

export function configuredT3Hosts(env: NodeJS.ProcessEnv): T3Host[] {
  const raw: unknown = JSON.parse(env.TASKFLOW_T3_HOSTS ?? "[]");
  const seen = new Set<string>();
  return list(raw).map((entry) => {
    const { id, label, url, bearerEnv } = object(entry);
    if (typeof id !== "string" || !id.trim() || seen.has(id) ||
        typeof label !== "string" || !label.trim() ||
        typeof url !== "string" ||
        typeof bearerEnv !== "string" || !/^TASKFLOW_T3_[A-Z0-9_]+$/.test(bearerEnv) ||
        bearerEnv === "TASKFLOW_T3_HOSTS") {
      throw new Error("Invalid TASKFLOW_T3_HOSTS entry");
    }
    const origin = new URL(url);
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname);
    if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
        origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      throw new Error("T3 origin must use HTTPS or loopback HTTP");
    }
    seen.add(id);
    return { id, label, origin, bearer: () => env[bearerEnv] };
  });
}

export class T3Transport {
  constructor(private readonly host: T3Host) {}

  private async json(path: string, method: "GET" | "POST", signal?: AbortSignal, authenticated = true) {
    const bearer = authenticated ? this.host.bearer()?.trim() : undefined;
    if (authenticated && !bearer) throw new T3Error(503, "T3 environment session is unavailable");
    let response: Response;
    try {
      response = await fetch(new URL(path, this.host.origin), {
        method,
        headers: {
          "x-t3-orchestration-protocol": protocol,
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
    } catch {
      throw new T3Error(503, "T3 host is unavailable");
    }
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel();
      if (status === 401 || status === 403) throw new T3Error(403, "T3 session lacks access");
      if (status === 404) throw new T3Error(404, "T3 resource is unavailable");
      if (status === 400) throw new T3Error(400, "T3 rejected the request");
      throw new T3Error(502, "T3 HTTP request failed");
    }
    try {
      return await response.json() as unknown;
    } catch {
      throw new T3Error(502, "Invalid T3 HTTP response");
    }
  }

  private async verifyHost(signal?: AbortSignal) {
    const info = object(await this.json("/.well-known/t3/environment", "GET", signal, false));
    if (info.environmentId !== this.host.id ||
        String(info.orchestrationProtocolVersion) !== protocol ||
        info.serverVersion !== "0.1.16") {
      throw new T3Error(502, "T3 host identity or version differs from configuration");
    }
  }

  async get(path: string, signal?: AbortSignal) {
    await this.verifyHost(signal);
    return this.json(path, "GET", signal);
  }

  async call(tag: string, payload: object, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(timeoutMs);
    for await (const response of this.exchange(tag, payload, signal ? AbortSignal.any([signal, deadline]) : deadline)) {
      if (response._tag === "Exit") return response.value;
      throw new T3Error(502, "Unexpected T3 RPC stream");
    }
    throw new T3Error(502, "Missing T3 RPC result");
  }

  async *stream(tag: string, payload: object, signal: AbortSignal) {
    for await (const response of this.exchange(tag, payload, signal)) {
      if (response._tag === "Chunk") yield* response.values;
    }
  }

  // The host runs Effect RPC with JSON messages over /ws. One RPC per socket
  // keeps acknowledgement, cancellation and credential lifetime tied to its caller.
  private async *exchange(tag: string, payload: object, signal: AbortSignal) {
    const opening = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    await this.verifyHost(opening);
    const ticket = object(await this.json("/api/auth/websocket-ticket/rpc", "POST", opening)).ticket;
    if (typeof ticket !== "string" || !ticket) throw new T3Error(502, "Invalid T3 WebSocket ticket");

    const url = new URL("/ws", this.host.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", protocol);
    url.searchParams.set("wsTicket", ticket);
    if (opening.aborted) throw new T3Error(503, "T3 WebSocket disconnected");
    const options = { followRedirects: false, closeTimeout: 1_000 };
    const socket = new WebSocket(url, options);
    // A socket error can also arrive between the open/read listeners or during teardown.
    socket.on("error", () => {});
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    const terminate = () => socket.terminate();
    signal.addEventListener("abort", terminate, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    try {
      await once(socket, "open", { signal: opening });
      const messages = on(socket, "message", {
        close: ["close"], highWaterMark: 1, lowWaterMark: 1,
      });
      const send = (frame: object) => new Promise<void>((resolve, reject) => {
        socket.send(JSON.stringify(frame), (error) => error ? reject(error) : resolve());
      });
      try {
        idle = setTimeout(terminate, streamIdleMs);
        await send({ _tag: "Request", id: "1", tag, payload, headers: [] });
        for await (const [data, binary] of messages) {
          signal.throwIfAborted();
          clearTimeout(idle);
          idle = setTimeout(terminate, streamIdleMs);
          if (binary || !Buffer.isBuffer(data)) throw new T3Error(502, "Invalid T3 RPC frame");
          const decoded: unknown = JSON.parse(data.toString("utf8"));
          for (const raw of Array.isArray(decoded) ? decoded : [decoded]) {
            const frame = object(raw);
            if (frame._tag === "Pong") continue;
            if (frame.requestId !== "1" && frame.requestId !== 1) {
              throw new T3Error(502, "Invalid T3 RPC response");
            }
            if (frame._tag === "Chunk") {
              yield { _tag: "Chunk" as const, values: list(frame.values) };
              await send({ _tag: "Ack", requestId: "1" });
            } else if (frame._tag === "Exit") {
              const exit = object(frame.exit);
              if (exit._tag === "Failure") {
                const denied = list(exit.cause).map(object).some((cause) =>
                  cause._tag === "Fail" && object(cause.error)._tag === "EnvironmentAuthorizationError");
                if (denied) throw new T3Error(403, "T3 session lacks access");
                throw new T3Error(409, "T3 rejected the operation");
              }
              if (exit._tag !== "Success") throw new T3Error(502, "Invalid T3 RPC exit");
              yield { _tag: "Exit" as const, value: exit.value };
              return;
            } else {
              throw new T3Error(502, "Invalid T3 RPC response");
            }
          }
        }
      } finally {
        await messages.return?.();
      }
      throw new T3Error(503, "T3 WebSocket disconnected");
    } catch (error) {
      if (error instanceof T3Error) throw error;
      throw new T3Error(503, "T3 WebSocket disconnected");
    } finally {
      clearTimeout(idle);
      signal.removeEventListener("abort", terminate);
      if (socket.readyState === WebSocket.CONNECTING) terminate();
      if (socket.readyState === WebSocket.OPEN) {
        socket.resume();
        socket.close(1000);
      }
      await closed;
    }
  }
}
