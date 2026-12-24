import http from "node:http";
import { pathToFileURL } from "node:url";

const allowed = new Map([
  ["/api/runtime/chatgpt-plan/status", "GET"],
  ["/api/runtime/chatgpt-plan/start", "POST"],
  ["/api/runtime/chatgpt-plan/finish", "POST"],
]);
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function forward(url, init) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {method:init.method,headers:init.headers,signal:init.signal}, incoming => {
      if (!String(incoming.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        incoming.resume(); reject(new Error("invalid upstream")); return;
      }
      const chunks = [];
      let seen = 0;
      incoming.on("data", chunk => {
        seen += chunk.length;
        if (seen > 16384) { req.destroy(new Error("upstream too large")); return; }
        chunks.push(chunk);
      });
      incoming.once("error", reject);
      incoming.once("end", () => resolve({status:incoming.statusCode,body:Buffer.concat(chunks)}));
    });
    req.once("error", reject);
    req.end(init.body);
  });
}

/** Narrow loopback upstream for Tailscale Serve. It cannot reach other
 * TaskFlow endpoints, and forwards neither cookies nor caller proxy headers. */
export function createPlanProxy(host, upstream = "http://127.0.0.1:3001", send = forward) {
  if (!/^[a-z0-9.-]+\.ts\.net(?::\d{1,5})?$/.test(host ?? "")) throw new Error("Missing private TaskFlow HTTPS host");
  return http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const fail = (status, error) => { res.statusCode=status; res.end(JSON.stringify({error})); };
    if (!loopback.has(req.socket.remoteAddress) || req.headers.host !== host || req.headers["x-forwarded-proto"] !== "https")
      return fail(404,"chatgpt_plan_unavailable");
    if (allowed.get(req.url) !== req.method) return fail(404,"not_found");
    if (!/^Bearer [^\s]+$/i.test(req.headers.authorization ?? "")) return fail(401,"owner_login_required");
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) return fail(413,"payload_too_large");
        chunks.push(chunk);
      }
      const result = await send(upstream + req.url, {
        method:req.method, body:req.method === "POST" ? Buffer.concat(chunks) : undefined,
        headers:{Host:host,"x-forwarded-proto":"https",Authorization:req.headers.authorization,"Content-Type":"application/json"},
        signal:AbortSignal.timeout(27_000),redirect:"error",
      });
      res.statusCode=result.status;
      res.end(result.body);
    } catch { if (!res.headersSent) fail(502,"chatgpt_plan_upstream_unavailable"); else res.end(); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.TASKFLOW_CHATGPT_PLAN_TLS_HOST;
  const port = Number(process.env.TASKFLOW_CHATGPT_PLAN_PROXY_PORT ?? 18457);
  createPlanProxy(host).listen(port,"127.0.0.1");
}
