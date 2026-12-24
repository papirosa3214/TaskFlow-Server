import { openHermesGateway } from "./hermesNativeChat.js";

type Choice = { id:string; title:string; provider:string; providerSlug:string; modelId:string; available:boolean };
type Catalog = {current:string|null; models:Choice[]};
const configuredLocal = () => process.env.TASKFLOW_HERMES_PILOT_OLLAMA_MODEL?.trim() || null;

export function projectHermesModels(data: unknown, local: string | null): Catalog {
  const shape = data as {providers?:unknown; provider?:unknown; model?:unknown} | null;
  const models = new Map<string,Choice>();
  const add = (providerSlug:string, provider:string, modelId:string) => {
    const id = "hermes:" + providerSlug + "/" + modelId;
    if (/^[\w.:\/-]{1,120}$/.test(id)) models.set(id,{id,title:modelId,provider,providerSlug,modelId,available:true});
    return models.has(id) ? id : null;
  };
  const localId = local ? add("local-ollama","Ollama",local) : null;
  for (const row of Array.isArray(shape?.providers) ? shape.providers : []) {
    if (row?.authenticated !== true || typeof row.slug !== "string" ||
        row.slug === "local-ollama" || !/^[\w.-]+$/.test(row.slug) || !Array.isArray(row.models)) continue;
    const unavailable = new Set(Array.isArray(row.unavailable_models) ? row.unavailable_models : []);
    for (const id of row.models) if (typeof id === "string" && id && !unavailable.has(id))
      add(row.slug,typeof row.name === "string" && row.name ? row.name : row.slug,id);
  }
  const currentNative = typeof shape?.provider==="string" && typeof shape.model==="string"
    ? ["hermes:"+shape.provider+"/"+shape.model,"hermes:"+shape.provider.replace(/^custom:/,"")+"/"+shape.model].find(id=>models.has(id))
    : undefined;
  return {current:localId ?? currentNative ?? null,models:[...models.values()]};
}

async function nativeOptions(): Promise<unknown> {
  const ws = await openHermesGateway();
  return new Promise((resolve,reject) => {
    let ended = false;
    const finish = (data?:unknown) => {
      if (ended) return;
      ended = true; clearTimeout(timer);
      if (data === undefined) reject(new Error("Гермес не вернул каталог моделей"));
      else resolve(data);
      ws.close();
    };
    const timer=setTimeout(()=>finish(),5500);
    ws.addEventListener("error",()=>finish(),{once:true});
    ws.addEventListener("close",()=>finish(),{once:true});
    ws.addEventListener("open",()=>ws.send(JSON.stringify({
      jsonrpc:"2.0",id:1,method:"model.options",params:{profile:"default",explicit_only:true,include_unconfigured:false,refresh:false},
    })),{once:true});
    ws.addEventListener("message",event=>{
      try { const result=JSON.parse(String(event.data)); if(result.id===1)finish(result.result); }
      catch { finish(); }
    });
  });
}
let cache: {until:number; data:Catalog} | undefined;
let pending: Promise<Catalog> | undefined;
export async function hermesNativeModels(): Promise<Catalog> {
  if(cache && cache.until>Date.now())return cache.data;
  pending ??= nativeOptions().then(data=>{
    const catalog=projectHermesModels(data,configuredLocal());
    cache={until:Date.now()+15000,data:catalog};
    return catalog;
  }).catch(()=>projectHermesModels(null,configuredLocal())).finally(()=>{pending=undefined;});
  return pending;
}
// Preserve a saved ACP choice only when the exact provider and model are
// still available. A similarly named model at another provider is not a match.
export function nativeHermesChoiceId(choice: string): string {
  const legacy = /^custom:([\w.-]+):(.+)$/.exec(choice);
  return legacy ? "hermes:" + legacy[1] + "/" + legacy[2] : choice;
}
export async function resolveHermesModelSelection(choice: string | undefined): Promise<{model:string; provider:string} | undefined> {
  if(!choice) return undefined;
  if(choice === (configuredLocal() ? "hermes:local-ollama/"+configuredLocal() : null)) return undefined;
  const selected = nativeHermesChoiceId(choice);
  const found=(await hermesNativeModels()).models.find(row=>row.id===selected);
  if(!found || found.providerSlug==="local-ollama") throw new Error("Выбранная модель недоступна в каталоге Гермеса");
  return {model:found.modelId,provider:found.providerSlug};
}
