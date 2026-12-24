import type { FastifyReply, FastifyRequest } from "fastify";
import db from "../db.js";
import { authOrApiToken } from "../auth.js";
import { touchActive } from "../activeAgent.js";
import { bridgeUserFor, runRequiresBridgeToken, EXTERNAL_BRIDGE_TOKEN_PREFIX } from "./runToolRegistry.js";

/** Only the two injected MCP bridges may use this ephemeral capability.
 * It is not a JWT / API token and cannot authenticate any other route.
 * Both bridge instances receive a new unguessable token for each turn. */
export async function authRunBridgeOrApi(req: FastifyRequest, reply: FastifyReply) {
  const token = typeof req.headers.authorization === "string" ? req.headers.authorization.match(/^Bearer (.+)$/i)?.[1] : undefined;
  const routeRun = (req.params as {runId?: unknown} | undefined)?.runId;
  const runId = routeRun ?? req.headers["x-taskflow-run-id"];
  if (!token?.startsWith(EXTERNAL_BRIDGE_TOKEN_PREFIX)) {
    if ((typeof routeRun === "string" && runRequiresBridgeToken(routeRun)) ||
        (routeRun === undefined && req.headers["x-taskflow-run-id"] !== undefined))
      return reply.code(401).send({error:"нужен пропуск текущего запуска"});
    return authOrApiToken(req, reply);
  }
  const userId = typeof runId === "string" ? bridgeUserFor(runId, token) : null;
  const user = userId ? db.prepare("SELECT archived FROM users WHERE id=?").get(userId) as {archived:number|null}|undefined : undefined;
  if (!userId || !user || user.archived) return reply.code(401).send({error:"запуск завершён или пропуск не соответствует запуску"});
  (req as any).userId = userId;
  (req as any).runBridgeAuthorization = {runId, token};
  touchActive(userId, req.method, req.url);
}

// Mail handlers mutate synchronously. Check the same grant immediately before
// accessing mail, not just in the async preHandler (the turn could have ended).
export function runBridgeStillActive(req: FastifyRequest, reply: FastifyReply): boolean {
  const grant = (req as any).runBridgeAuthorization as {runId:string;token:string}|undefined;
  const routeRun = (req.params as {runId?:unknown}|undefined)?.runId;
  if (grant ? bridgeUserFor(grant.runId, grant.token) === (req as any).userId :
      !(typeof routeRun === "string" && runRequiresBridgeToken(routeRun))) return true;
  reply.code(401).send({error:"запуск завершён"});
  return false;
}
