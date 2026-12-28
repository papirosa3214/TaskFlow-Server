import {readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {connectHttpMcpTools,emptyMcpConnection,type McpConnection} from "./mcpAdapter.js";

/** Only the owner's Assistant gets owner-wide knowledge and may delegate research.
 * Other roles do not inherit the owner MCP credential by cloning or delegation.
 */
export const knowledgeRoleAllowed=(role:string):boolean=>role==="secretary";
const EXPECTED=new Set(["knowledge_search","knowledge_read","knowledge_research"]);

export async function connectKnowledge(role:string):Promise<McpConnection>{
  if(!knowledgeRoleAllowed(role))return emptyMcpConnection();
  const file=process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE??path.join(os.homedir(),".config","notebook-lm-mcp","owner-token");
  const token=(await readFile(file,"utf8")).trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw new Error("Не настроен ключ владельца базы знаний.");
  // One existing localhost MCP server; neither a new process per turn nor a
  // duplicate data/search backend. Secret never goes into tools/arguments.
  const connection=await connectHttpMcpTools({
    url:"http://127.0.0.1:8086/mcp",token,clientName:"taskflow-knowledge",
    toolPrefix:"",labelPrefix:"База знаний · ",source:"knowledge",
    connectTimeoutMs:7000,callTimeoutMs:30000,
    timeoutMessage:"MCP базы знаний не ответил.",
  });
  const names=new Set(connection.tools.map(t=>t.name));
  if(names.size!==EXPECTED.size||[...EXPECTED].some(n=>!names.has(n))){
    await connection.close();
    throw new Error("MCP базы знаний не соответствует контракту трёх инструментов.");
  }
  return connection;
}
