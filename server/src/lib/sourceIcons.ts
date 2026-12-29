// Public website icons only. Never fetch a cited article or pass credentials,
// cookies, query strings, local addresses or proxy settings. Redirects are
// restricted to the same host or its exact www alias and revalidated.
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { publicIPv4 } from "./publicIPv4.js";

const MAX_BYTES = 128 * 1024;
const MAX_ENTRIES = 512;
const MAX_IN_FLIGHT = 6;

export function publicIconHost(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const host = input.toLowerCase();
  if (host.length > 253 || isIP(host) || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return null;
  if (/\.(?:local|localhost|internal|lan|home|test|invalid|example|onion|arpa)$/.test(host) || !/[a-z]/.test(host.split(".").at(-1)!)) return null;
  return host;
}

/** Only metadata link elements; never execute HTML or follow external origins. */
export function iconCandidate(html: string, host: string): string | null {
  for (const tag of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = new Map<string,string>();
    for (const match of tag[0].matchAll(/\b(rel|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) attrs.set(match[1].toLowerCase(), match[2]??match[3]??match[4]);
    const rel = attrs.get("rel")?.toLowerCase().split(/\s+/)??[];
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon")) continue;
    try {
      const href = attrs.get("href"); if (!href) continue;
      const url = new URL(href, `https://${host}/`);
      if (url.protocol === "https:" && url.hostname === host && !url.port && !url.username && !url.password && !url.search && !url.hash && url.pathname !== "/") return url.href;
    } catch { /* malformed link, use fallback */ }
  }
  return null;
}

type Resource = { type: string; data: Buffer; redirect?: string };
type Dependencies = { resolve?: (host:string)=>Promise<string[]>; request?: (url:string,ip:string)=>Promise<Resource|null> };
async function resolvePublic(host:string):Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([lookup(host,{all:true,family:4}).then(v=>v.map(x=>x.address)),new Promise<string[]>(resolve=>{timer=setTimeout(()=>resolve([]),2000);})]); }
  finally { if(timer)clearTimeout(timer); }
}
function requestPublic(raw:string,ip:string):Promise<Resource|null> {
  const url = new URL(raw);
  return new Promise(resolve=>{
    let completed = false;
    const finish = (value:Resource|null) => { if(completed)return; completed=true;clearTimeout(timer);resolve(value); };
    const req=httpsRequest({hostname:ip,port:443,servername:url.hostname,path:url.pathname,method:"GET",headers:{Host:url.hostname,Accept:"image/png,image/x-icon,image/vnd.microsoft.icon,image/jpeg,image/gif,image/webp,text/html;q=0.5","User-Agent":"TaskFlow/1.0"},agent:false},res=>{
      if([301,302,307,308].includes(res.statusCode??0)&&res.headers.location){res.destroy();finish({type:"",data:Buffer.alloc(0),redirect:res.headers.location});return;}
      if(res.statusCode!==200 || Number(res.headers["content-length"]??0)>MAX_BYTES){res.destroy();finish(null);return;}
      let size=0; const chunks:Buffer[]=[];
      res.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>MAX_BYTES){res.destroy();finish(null);}else chunks.push(chunk);});
      res.on("end",()=>finish({type:String(res.headers["content-type"]??"").split(";")[0].trim().toLowerCase(),data:Buffer.concat(chunks)}));
      res.on("error",()=>finish(null));
    });
    const timer=setTimeout(()=>{req.destroy();finish(null);},3000);
    req.on("error",()=>finish(null));req.end();
  });
}
function rasterIcon(resource:Resource|null):string|null {
  if(!resource || resource.data.length>MAX_BYTES)return null;
  const {type,data}=resource;
  const hex=data.subarray(0,8).toString("hex");
  const valid=(type==="image/png"&&hex==="89504e470d0a1a0a")||(["image/x-icon","image/vnd.microsoft.icon","image/ico","application/octet-stream"].includes(type)&&hex.startsWith("00000100"))||(["image/bmp","image/x-icon","image/vnd.microsoft.icon"].includes(type)&&hex.startsWith("424d"))||(type==="image/jpeg"&&hex.startsWith("ffd8ff"))||(type==="image/gif"&&/^GIF8[79]a$/.test(data.subarray(0,6).toString("ascii")))||(type==="image/webp"&&data.subarray(0,4).toString()==="RIFF"&&data.subarray(8,12).toString()==="WEBP");
  return valid?data.toString("base64"):null;
}
export async function loadSiteIcon(raw:string,deps:Dependencies={}):Promise<string|null> {
  const host=publicIconHost(raw);if(!host)return null;
  try {
    const addresses = new Map<string,string>();
    const ipFor=async(name:string)=>{
      const existing=addresses.get(name);if(existing)return existing;
      const ips=await(deps.resolve??resolvePublic)(name);
      if(!ips.length||ips.some(ip=>!publicIPv4(ip)))return null;
      addresses.set(name,ips[0]);return ips[0];
    };
    const originIP=await ipFor(host);if(!originIP)return null;
    const alias=host.startsWith("www.")?host.slice(4):`www.${host}`;
    const send=async(raw:string):Promise<Resource|null>=>{
      let url=new URL(raw);
      for(let hop=0;hop<2;hop++){
        if(url.protocol!=="https:"||url.port||url.username||url.password||url.search||url.hash||!publicIconHost(url.hostname)||(url.hostname!==host&&url.hostname!==alias))return null;
        const ip=await ipFor(url.hostname);if(!ip)return null;
        const res=await(deps.request??requestPublic)(url.href,ip);
        if(!res?.redirect)return res;
        url=new URL(res.redirect,url);
      }
      return null;
    };
    const standard=rasterIcon(await send(`https://${host}/favicon.ico`));if(standard)return standard;
    const page=await send(`https://${host}/`);
    if(page?.type!=="text/html")return null;
    const href=iconCandidate(page.data.toString("utf8"),host);
    return href?rasterIcon(await send(href)):null;
  } catch { return null; }
}
export class SiteIconCache {
  private entries=new Map<string,{value:string|null;until:number}>();
  private pending=new Map<string,Promise<string|null>>();
  constructor(private load=loadSiteIcon) {}
  async get(raw:unknown):Promise<string|null> {
    const host=publicIconHost(raw);if(!host)return null;
    const cached=this.entries.get(host);if(cached&&cached.until>Date.now())return cached.value;
    const pending=this.pending.get(host);if(pending)return pending;
    if(this.pending.size>=MAX_IN_FLIGHT)return null;
    const job=Promise.resolve().then(()=>this.load(host)).catch(()=>null).then(value=>{this.entries.delete(host);this.entries.set(host,{value,until:Date.now()+(value?86400000:300000)});while(this.entries.size>MAX_ENTRIES)this.entries.delete(this.entries.keys().next().value!);return value;}).finally(()=>this.pending.delete(host));
    this.pending.set(host,job);return job;
  }
}
