import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isOwner, isSecretary } from "../access.js";
import { authOrApiToken } from "../auth.js";
import { T3Adapter, type LaunchInput, type ConfigureThreadInput } from "../integrations/t3/adapter.js";
import { configuredT3Hosts, T3Error } from "../integrations/t3/transport.js";
import { actionableApprovals, approvalFingerprint, record, records, t3ApprovalProjected } from "../integrations/t3/approvals.js";

export const T3_ROUTE_PARAM_LIMIT=4096;
const token = { type: "string", minLength: 1, maxLength: 512, pattern: "\\S" };
const text = { ...token, maxLength: 120_000 };
const body = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  body: { type: "object", properties, required, additionalProperties: false },
});
const eventsQuery = {
  querystring: {
    type: "object", properties: { afterSequence: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } },
  },
};

type Host = { hostId: string };
type Thread = Host & { threadId: string };
type Cursor = { afterSequence?: number };

async function withClientSignal<T>(reply: FastifyReply, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const close = () => controller.abort();
  reply.raw.once("close", close);
  if (reply.raw.destroyed) close();
  try {
    return await run(controller.signal);
  } finally {
    reply.raw.off("close", close);
  }
}

function forward(reply: FastifyReply, events: (signal: AbortSignal) => AsyncIterable<unknown>) {
  const controller = new AbortController();
  const close = () => controller.abort();
  reply.raw.once("close", close);
  if (reply.raw.destroyed) close();
  async function* lines() {
    try {
      for await (const event of events(controller.signal)) yield JSON.stringify(event) + "\n";
    } catch (error) {
      if (!controller.signal.aborted) {
        const status = error instanceof T3Error ? error.status : 502;
        yield JSON.stringify({ kind: "disconnected", status }) + "\n";
      }
    } finally {
      controller.abort();
      reply.raw.off("close", close);
    }
  }
  return reply.header("Cache-Control", "no-store, no-transform")
    .type("application/x-ndjson").send(Readable.from(lines(), { objectMode: false }));
}

export async function registerT3Routes(app: FastifyInstance) {
  let hosts;
  try {
    hosts = configuredT3Hosts(process.env);
  } catch {
    app.log.error("Invalid TASKFLOW_T3_HOSTS configuration");
    return;
  }
  const adapters = new Map(hosts.map((host) => [host.id, new T3Adapter(host)]));
  const adapter = (id: string) => {
    const result = adapters.get(id);
    if (!result) throw new T3Error(404, "T3 host not configured");
    return result;
  };

  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof T3Error) return reply.code(error.status).send({ error: error.message });
      if (typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 400) {
        return reply.code(400).send({ error: "Invalid T3 request" });
      }
      return reply.code(502).send({ error: "T3 integration failed" });
    });
    routes.addHook("onRequest", authOrApiToken);
    routes.addHook("onRequest", async (request, reply) => {
      const { userId } = request as FastifyRequest & { userId: string };
      if (!isOwner(userId) || isSecretary(userId)) {
        return reply.code(403).send({ error: "T3 access is restricted to the owner" });
      }
      if (Object.values(record(request.params)).some(value => typeof value!=="string"||!value.trim()||value.length>T3_ROUTE_PARAM_LIMIT)) {
        return reply.code(400).send({error:"Invalid T3 identifier"});
      }
      reply.header("Cache-Control", "no-store");
    });

    routes.get("/hosts", async () => ({ hosts: hosts.map(({ id, label }) => ({ id, label })) }));
    // Shell projections identify pending threads; never scan every history.
    // A native Assistant question is already present in ownerInbox, so its
    // external duplicate is suppressed here, not in the actual T3 thread.
    routes.get("/approvals", async (_request, reply) => withClientSignal(reply, async signal => {
      const approvals: Array<Record<string, unknown>> = [];
      const unavailableHosts = new Set<string>();
      for (const host of hosts) {
        signal.throwIfAborted();
        const api = adapter(host.id);
        try {
          const shell = record(await api.shell(signal));
          const pending = records(shell.threads).filter(thread =>
            typeof thread.id === "string" && thread.pendingRuntimeRequest != null);
          for (let offset = 0; offset < pending.length; offset += 4) {
            signal.throwIfAborted();
            await Promise.all(pending.slice(offset, offset+4).map(async thread => {
              const threadId = String(thread.id);
              try {
                const snapshot = await api.snapshot(threadId, signal);
                for (const approval of actionableApprovals(snapshot.projection)) {
                  const {request,item,decisions}=approval;
                  const requestId = String(request.id);
                  if (t3ApprovalProjected(host.id, threadId, requestId)) continue;
                  approvals.push({hostId:host.id,hostLabel:host.label,threadId,threadTitle:thread.title,
                    requestId,request,item,decisions,fingerprint:approvalFingerprint(approval)});
                }
              } catch { unavailableHosts.add(host.id); }
            }));
          }
        } catch { unavailableHosts.add(host.id); }
      }
      signal.throwIfAborted();
      return { approvals, unavailableHosts:[...unavailableHosts] };
    }));

    routes.get<{ Params: Host }>("/hosts/:hostId/shell",
      async ({ params }) => adapter(params.hostId).shell());
    routes.get<{ Params: Host }>("/hosts/:hostId/providers",
      async ({ params }, reply) => withClientSignal(reply, async (signal) => ({
        providers: await adapter(params.hostId).providers(signal),
      })));
    routes.get<{ Params: Host; Querystring: Cursor }>("/hosts/:hostId/events", { schema: eventsQuery },
      async ({ params, query }, reply) => {
        const host = adapter(params.hostId);
        return forward(reply, (signal) => host.shellEvents(query.afterSequence, signal));
      });

    routes.get<{ Params: Thread }>("/hosts/:hostId/threads/:threadId",
      async ({ params }) => adapter(params.hostId).snapshot(params.threadId));
    routes.get<{ Params: Thread; Querystring: { cursor: string } }>("/hosts/:hostId/threads/:threadId/history", {
      schema: { querystring: { type: "object", required: ["cursor"], properties: { cursor: { ...token, maxLength: T3_ROUTE_PARAM_LIMIT } } } },
    }, async ({ params, query }) => adapter(params.hostId).history(params.threadId, query.cursor));
    routes.get<{ Params: Thread; Querystring: Cursor }>("/hosts/:hostId/threads/:threadId/events", { schema: eventsQuery },
      async ({ params, query }, reply) => {
        const host = adapter(params.hostId);
        return forward(reply, (signal) => host.events(params.threadId, query.afterSequence, signal));
      });

    routes.get<{ Params: Thread & { itemId: string } }>("/hosts/:hostId/threads/:threadId/items/:itemId/output",
      async ({ params }, reply) => {
        const host = adapter(params.hostId);
        return forward(reply, (signal) => host.commandOutput(params.threadId, params.itemId, signal));
      });

    routes.post<{ Params: Host; Body: LaunchInput }>("/hosts/:hostId/threads", {
      schema: body(
        { requestId: token, projectId: token, worktreePath: { ...token, maxLength: 4096 },
          title: token, providerInstanceId: token, model: token, text },
        ["requestId", "projectId", "title", "providerInstanceId", "model", "text"],
      ),
    }, async ({ params, body: input }, reply) => withClientSignal(reply, (signal) => adapter(params.hostId).launch(input, signal)));
    routes.post<{ Params: Thread; Body: { requestId: string; text: string } }>("/hosts/:hostId/threads/:threadId/messages",
      { schema: body({ requestId: token, text }) },
      async ({ params, body: input }, reply) => withClientSignal(reply,
        (signal) => adapter(params.hostId).send(params.threadId, input.requestId, input.text, signal)));
    routes.post<{ Params: Thread; Body: ConfigureThreadInput }>("/hosts/:hostId/threads/:threadId/configure",
      { schema: body({ requestId: token, expectedProviderInstanceId: token, expectedModel: token,
        providerInstanceId: token, model: token }),
        // Fastify may strip unknown properties during validation; reject them
        // beforehand so a caller cannot think permission-mode fields were accepted.
        preValidation: async (request, reply) => {
          const allowed = new Set(["requestId", "expectedProviderInstanceId", "expectedModel", "providerInstanceId", "model"]);
          if (Object.keys(record(request.body)).some(key => !allowed.has(key))) {
            return reply.code(400).send({ error: "Invalid T3 configuration field" });
          }
        } },
      async ({ params, body: input }, reply) => withClientSignal(reply,
        (signal) => adapter(params.hostId).configure(params.threadId, input, signal)));
    routes.post<{ Params: Thread; Body: { runId: string } }>("/hosts/:hostId/threads/:threadId/stop",
      { schema: body({ runId: {...token,maxLength:T3_ROUTE_PARAM_LIMIT} }) },
      async ({ params, body: input }, reply) => withClientSignal(reply,
        (signal) => adapter(params.hostId).stop(params.threadId, input.runId, signal)));
    routes.post<{ Params: Thread & { requestId: string }; Body: { decision: "accept" | "decline" | "cancel"; fingerprint:string } }>(
      "/hosts/:hostId/threads/:threadId/approvals/:requestId",
      { schema: body({ decision: { type: "string", enum: ["accept", "decline", "cancel"] },
        fingerprint:{type:"string",pattern:"^[a-f0-9]{64}$"} }) },
      async ({ params, body: input }, reply) => withClientSignal(reply,
        (signal) => adapter(params.hostId).respond(params.threadId, params.requestId, input.decision, signal, input.fingerprint)),
    );
  }, { prefix: "/api/t3" });
}
