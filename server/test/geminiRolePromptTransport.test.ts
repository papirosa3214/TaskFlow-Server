import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/google-generative-ai";
import { expect, it, vi } from "vitest";
import { applyRoleFilePrompt, readRoleFilePrompt } from "../src/runtime/roleFilePrompt.js";

it("keeps all three role files separate from the user's text on the Gemini wire", async () => {
  const root = await mkdtemp(join(tmpdir(), "tf-gemini-role-"));
  const seen: Array<{path?: string; raw: string}> = [];
  const sink = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push({path:req.url, raw:Buffer.concat(chunks).toString("utf8")});
    res.writeHead(200, {"content-type": "text/event-stream"});
    res.end("data: "+JSON.stringify({
      candidates:[{index:0,finishReason:"STOP",content:{role:"model",parts:[{text:"Fixture complete."}]}}],
    })+"\n\n");
  });
  try {
    vi.stubEnv("TASKFLOW_ROLES_DIR", root);
    for(const key of ["GOOGLE_GENAI_USE_VERTEXAI","GOOGLE_GEMINI_BASE_URL","GOOGLE_VERTEX_BASE_URL"])vi.stubEnv(key, undefined);
    const role = join(root, "builder");
    await mkdir(role);
    const system = "Fixture system instructions", rules = "Fixture role instructions", agent = "Fixture agent instructions";
    const phrase = "Фраза владельца только в сообщении.";
    await Promise.all([
      writeFile(join(role, "SYSTEM.md"),system),
      writeFile(join(role, "ROLE.md"),rules),
      writeFile(join(role, "AGENTS.md"),agent),
    ]);
    const files = readRoleFilePrompt("builder");
    expect(files).not.toBeNull();
    const messages = applyRoleFilePrompt([
      {role:"system",sections:{preamble:"stale system text"},timestamp:0},
      {role:"user",content:phrase,timestamp:1},
    ], files!);
    sink.listen(0,"127.0.0.1");
    await once(sink,"listening");
    const address=sink.address();
    if(!address||typeof address==="string")throw new Error("Missing isolated loopback listener");
    const result = await streamSimple({
      id:"fixture-only", name:"Fixture only", provider:"google", api:"google-generative-ai",
      baseUrl:"http://127.0.0.1:"+address.port+"/v1beta", input:["text"],
      maxTokens:100, reasoning:false, contextWindow:8192, cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    }, normalizeContext({messages} as Parameters<typeof normalizeContext>[0]), {
      apiKey:"fixture-no-provider-secret", signal:AbortSignal.timeout(2500),
    }).result();
    expect(result.stopReason,result.errorMessage).toBe("stop");
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toMatch(/models\/fixture-only:streamGenerateContent/);
    const captured=JSON.parse(seen[0].raw);
    expect(captured.systemInstruction.parts).toEqual([{text:[system,rules,agent].join("\n\n")}]);
    expect(captured.contents).toEqual([{role:"user",parts:[{text:phrase}]}]);
    expect(seen[0].raw).not.toContain("stale system text");
  } finally {
    sink.closeAllConnections();
    if(sink.listening)await new Promise<void>(resolve=>sink.close(()=>resolve()));
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
});
