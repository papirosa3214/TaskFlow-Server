import { constants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openHermesGateway } from "./hermesNativeChat.js";

const MAX_DOCUMENT_BYTES = 128 * 1024;
type Skill = { skill_name: string; description: null };
type DocumentName = "AGENTS.md" | "SOUL.md" | "MEMORY.md" | "USER.md";
type Toolset = { name:string; enabled:boolean; label:string | null; tool_count:number | null };
type Integration = { name:string; transport:string | null; status:string; tool_count:number | null; needs_auth:boolean };
type Catalog = { skills:Skill[]; toolsets:Toolset[]; mcp:Integration[] };
const MCP_STATES = new Set(["connected","disabled","connecting","failed","lazy","configured"]);

export function projectHermesCapabilities(profile: unknown, runtime: unknown): Catalog {
  const shape = profile as { skills?:unknown; toolsets?:unknown; mcp_servers?:unknown };
  const states = (runtime as {servers?:unknown} | null)?.servers;
  const rows = new Map((Array.isArray(states) ? states : [])
    .filter(row => typeof row?.name === "string")
    .map(row => [row.name,row]));
  const configured = Array.isArray(shape?.mcp_servers) ? shape.mcp_servers : [];
  const mcp = configured.filter(row => typeof row?.name === "string").map(row => {
    const current = rows.get(row.name);
    const status = row.enabled === false ? "disabled"
      : current && MCP_STATES.has(current.status) ? current.status : "unknown";
    return {
      name:row.name, transport:typeof row.transport === "string" ? row.transport : null,
      status, tool_count:status === "connected" && Number.isInteger(current?.tools) ? current.tools : null,
      needs_auth:row.enabled !== false && current?.needs_auth === true,
    };
  });
  const toolsets = (Array.isArray(shape?.toolsets) ? shape.toolsets : [])
    .filter(row => typeof row?.name === "string")
    .map(row => ({name:row.name,enabled:row.enabled===true,
      label:typeof row.label==="string" ? row.label:null,tool_count:Number.isInteger(row.tool_count)?row.tool_count:null}));
  return {skills:projectHermesSkills(shape?.skills),toolsets,mcp};
}

export async function hermesProfileDocument(root: string, name: DocumentName): Promise<{name:string; text:string} | null> {
  const file = await fs.open(join(root,name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) return null;
    const buffer = Buffer.alloc(MAX_DOCUMENT_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const result = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    return offset > MAX_DOCUMENT_BYTES ? null : { name, text:buffer.subarray(0,offset).toString("utf8") };
  } finally { await file.close(); }
}

export function projectHermesSkills(input: unknown): Skill[] {
  if (!Array.isArray(input)) throw new Error("Гермес не вернул каталог навыков");
  const names = new Set<string>();
  for (const row of input) {
    if (row?.enabled === true && typeof row.name === "string" && row.name.trim()) names.add(row.name);
  }
  return [...names].sort((a,b) => a.localeCompare(b)).map(skill_name => ({ skill_name, description:null }));
}

async function nativeCatalog(): Promise<Catalog> {
  const ws = await openHermesGateway();
  return new Promise<Catalog>((resolve,reject) => {
    let profile: unknown;
    let runtime: unknown;
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (error || profile === undefined) reject(error ?? new Error("Гермес не вернул профиль"));
        else resolve(projectHermesCapabilities(profile,runtime));
      } catch (failure) { reject(failure); }
      ws.close();
    };
    const timer = setTimeout(() => finish(),5500);
    ws.addEventListener("error", () => finish(), {once:true});
    ws.addEventListener("close", () => finish(), {once:true});
    ws.addEventListener("open", () => {
      for (const [id,method,params] of [
        [1,"profiles.describe",{name:"default"}],
        [2,"mcp.servers.status",{profile:"default"}],
      ]) ws.send(JSON.stringify({jsonrpc:"2.0",id,method,params}));
    },{once:true});
    ws.addEventListener("message", event => {
      try {
        const response = JSON.parse(String(event.data));
        if (response.id === 1) {
          if (response.error) return finish(new Error("Не удалось прочитать профиль Гермеса"));
          profile = response.result;
        }
        if (response.id === 2) runtime = response.result ?? null;
        if (profile !== undefined && runtime !== undefined) finish();
      } catch { finish(new Error("Профиль Гермеса не читается")); }
    });
  });
}

let cached: { until:number; value:Catalog } | null = null;
let pending: Promise<Catalog> | null = null;
async function catalogForProfile(): Promise<Catalog> {
  if (cached && Date.now() < cached.until) return cached.value;
  pending ??= nativeCatalog().then(value => {
    cached = {until:Date.now()+15000,value};
    return value;
  }).finally(() => { pending = null; });
  return pending;
}

/** Reads the profile used by the local gateway. Never imports TaskFlow role files or grants new agent rights. */
export async function hermesTeamProfile<T extends {role:string;prompt:string;skills:Array<{skill_name:string;description:string|null}>}>(
  details: T, isOwner: boolean,
) {
  if (details.role !== "hermes" || !isOwner) return details;
  const root = join(homedir(),".hermes");
  const memoryRoot = join(root,"memories");
  const [agents,soul,memory,user,catalog] = await Promise.all([
    hermesProfileDocument(root,"AGENTS.md"),
    hermesProfileDocument(root,"SOUL.md"),
    hermesProfileDocument(memoryRoot,"MEMORY.md"),
    hermesProfileDocument(memoryRoot,"USER.md"),
    catalogForProfile().catch(() => null),
  ]);
  const documents = [agents,soul].filter(item => item !== null);
  const memoryDocuments = [memory,user].filter(item => item !== null);
  const integrated = catalog?.mcp ?? [];
  return {
    ...details,
    prompt:[...documents,...memoryDocuments].map(doc => "# "+doc.name+"\n\n"+doc.text).join("\n\n"),
    native_documents:documents,
    native_memory:memoryDocuments,
    native_integrations:integrated,
    native_toolsets:catalog?.toolsets ?? [],
    skills:catalog?.skills ?? [],
    integrations:{
      enabled:true,
      toolkits:integrated.map(item => ({
        slug:item.name,name:item.name,logo:null,
        description:item.needs_auth ? "Нужно войти в Гермесе" : ({
          connected:"Подключено",disabled:"Выключено",connecting:"Подключается",
          failed:"Ошибка подключения",lazy:"Запустится по запросу",configured:"Настроено, соединение не проверено",
          unknown:"Состояние неизвестно",
        } as Record<string,string>)[item.status],
        connected:item.status==="connected" ? true : item.status==="disabled" || item.status==="failed" ? false : null,
      })),
      connected_known:catalog !== null && integrated.every(item => ["connected","disabled","failed"].includes(item.status)),
      error:catalog === null ? "Шлюз Гермеса не вернул состояние" : null,
    },
    ...(catalog === null ? { native_skills_unavailable:true } : {}),
  };
}
export async function hermesContextDocuments(): Promise<Array<{name:string; text:string}>> {
  const root = join(homedir(),".hermes");
  const memoryRoot = join(root,"memories");
  const docs = await Promise.all([
    hermesProfileDocument(root,"AGENTS.md"),
    hermesProfileDocument(root,"SOUL.md"),
    hermesProfileDocument(memoryRoot,"MEMORY.md"),
    hermesProfileDocument(memoryRoot,"USER.md"),
  ]);
  return docs.filter((item): item is {name:string; text:string} => item !== null);
}

