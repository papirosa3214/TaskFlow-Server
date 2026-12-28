import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';

// Same credential as the owner MCP. Never forward the TaskFlow user's bearer
// or accept a caller-provided upstream token.
export async function readNotebookOwnerCredential():Promise<string>{
  const file=process.env.NOTEBOOK_MCP_OWNER_TOKEN_FILE??join(homedir(),'.config','notebook-lm-mcp','owner-token');
  const token=(await readFile(file,'utf8')).trim();
  if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Владелец базы знаний не настроен.');
  return token;
}
export function isOwnerLibraryPath(path:string):boolean{
  const pathname=path.split('?')[0];
  return pathname==='/api/library'||pathname.startsWith('/api/library/')||/^\/api\/notebooks\/[^/]+\/library\/[^/]+$/.test(pathname);
}
