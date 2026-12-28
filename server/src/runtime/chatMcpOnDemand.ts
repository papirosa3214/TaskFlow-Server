import { Type } from "typebox";
import { Check } from "typebox/value";
import { connectGraft } from "./graftMcp.js";
import { connectWealthfolio, wealthfolioRoleAllowed } from "./wealthfolioMcp.js";
import { connectChangedetection, changedetectionRoleAllowed } from "./changedetectionMcp.js";
import { connectRea, reaRoleAllowed } from "./reaMcp.js";
import { connectDev21st, dev21stRoleAllowed } from "./dev21stMcp.js";
import { connectGortex } from "./gortexMcp.js";
import { connectKnowledge, knowledgeRoleAllowed } from "./knowledgeMcp.js";
import { connectRoleComposio } from "./composioRuntime.js";
import { roleComposioPolicy } from "./composioPolicy.js";
import type { Tool } from "./universalTaskflow.js";
import type { McpConnection } from "./mcpAdapter.js";
import { dropNullArguments } from "./refusalAutofix.js";
import {
  gatewayBrief,
  gatewayExpandedTokens,
  gatewayIssues,
  gatewaySchemaFields,
  gatewayTextScore,
  isMissingArgumentError,
  rankGatewayTools,
  type ExternalToolGateway,
  type GatewayExternalInput,
} from "./serverToolGateway.js";

type Service = { id:string; purpose:string; connect:()=>Promise<McpConnection> };
type Policy = {
  authorize:(name:string)=>boolean;
  invoke?:(tool:Tool,id:string,args:Record<string,unknown>,signal?:AbortSignal)=>ReturnType<Tool["execute"]>;
  timeoutMs?:number;
  /** Owner gate for explicitly connected MCP services, not legacy gateway. */
  ownerApprove?:(service:string,name:string,args:Record<string,unknown>,signal?:AbortSignal)=>Promise<boolean>;
};
const CATALOG="taskflow_integrations";
export const CALL_INTEGRATION_TOOL="taskflow_integration_call";
const result=(data:unknown,status?:string,extra?:Record<string,unknown>)=>({content:[{type:"text" as const,text:JSON.stringify(data)}],...(status?{details:{gateway:{status,...extra}}}:{})});
const nameSchema=Type.String({minLength:1,maxLength:160});

function remaining<T>(promise:Promise<T>,limit:number,signal?:AbortSignal):Promise<T>{
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const done=()=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);};
    const abort=()=>{done();reject(signal?.reason??new Error("Вызов отменён."));};
    const timer=setTimeout(()=>{done();reject(new Error("Интеграция не ответила вовремя."));},limit);
    signal?.addEventListener("abort",abort,{once:true});
    promise.then(value=>{done();resolve(value);},error=>{done();reject(error);});
  });
}

/** Options are server-defined. Listing the providers is entirely local. */
// Code MCPs must not become an alternative host write/shell path around
// the Assistant's verified change package. Other services retain their
// existing role/mode authorization and are connected only by explicit name.
function scopedMcpAllowed(service:string,name:string):boolean{
 if(service==="gortex")return new Set(["gortex_analyze","gortex_capabilities","gortex_change","gortex_explore","gortex_pr","gortex_publish_review","gortex_read","gortex_recall","gortex_relations","gortex_remember","gortex_response","gortex_review","gortex_search","gortex_trace","gortex_workspace"]).has(name);
 if(service==="graft")return /^(?:graft_)?(?:read|search|find|list|lookup|explore|query|analyze|trace|relations|summary|symbols|context|inspect)(?:_[a-z0-9]+)*$/i.test(name)
  && !/write|edit|apply|delete|remove|purge|run|exec|shell|refresh|index|build|update/i.test(name);
 return true;
}
function needsOwnerDecision(service:string,name:string):boolean{
 if(!scopedMcpAllowed(service,name)||/delete|purge|remove/i.test(name))return true;
 if(service==="gortex"&&["gortex_change","gortex_pr","gortex_publish_review","gortex_workspace"].includes(name))return true;
 return /(?:^|_)(?:delete|purge|remove|write|edit|apply|exec|shell|refresh|index|build|update|create|commit|push|deploy|install|restart|start|stop|send|pay|transfer|purchase|publish)(?:_|$)/i.test(name);
}
export function createOnDemandMcp(services:Service[],policy:Policy,directOnly=false){
  const registry=new Map(services.map(service=>[service.id,service]));
  const opened=new Map<string,Promise<McpConnection>>();
  const connections=new Set<McpConnection>();
  let closed=false;
  async function get(service:string,signal?:AbortSignal) {
    signal?.throwIfAborted();
    if(closed)throw new Error("Ход уже завершён.");
    const spec=registry.get(service);
    if(!spec)throw new Error("Интеграция недоступна для этой роли.");
    let pending=opened.get(service);
    if(!pending) {
      // One in-flight connection attempt per service; a failed/timed-out
      // attempt is evicted so the next call this turn may retry connecting.
      const raw=Promise.resolve().then(()=>spec.connect());
      let expired=false;
      let attempt:Promise<McpConnection>;
      attempt=remaining(raw,policy.timeoutMs??8000).catch(error=>{
        expired=true;
        if(opened.get(service)===attempt)opened.delete(service);
        throw error;
      });
      pending=attempt;
      opened.set(service,pending);
      void raw.then(c=>{
        if(closed||expired) return c.close().catch(()=>{});
        connections.add(c);
      }).catch(()=>{});
    }
    const connection=await remaining(pending,policy.timeoutMs??8000,signal);
    signal?.throwIfAborted();
    if(closed)throw new Error("Ход уже завершён.");
    return connection.tools.filter(t=>t.name!==CATALOG && t.name!==CALL_INTEGRATION_TOOL && policy.authorize(t.name) && (!directOnly||!!policy.ownerApprove||scopedMcpAllowed(service,t.name)));
  }
  const externalServices=services.map(({id,purpose})=>({id,purpose}));
  const serviceChoices=(ids?:Set<string>)=>externalServices
    .filter(service=>!ids||ids.has(service.id))
    .map(service=>({kind:"service" as const,service:service.id,description:service.purpose,fields:"без полей",purpose:service.purpose}));
  const toolChoice=(service:string,tool:Tool)=>{
    const schema={kind:"mcp" as const,service,tool_name:tool.name,description:gatewayBrief(tool.description),fields:gatewaySchemaFields(tool.parameters),parameters:tool.parameters};
    return {kind:"mcp" as const,service,tool_name:tool.name,description:schema.description,fields:schema.fields,parameters:tool.parameters};
  };
  async function resolveGateway(input:GatewayExternalInput):Promise<any|undefined>{
    input.signal?.throwIfAborted();
    if(closed)throw new Error("Ход уже завершён.");
    const request=(input.request??"").trim();
    const askedName=(input.tool_name??"").trim();
    const tokens=gatewayExpandedTokens(`${request} ${askedName}`);
    let service=input.service?.trim();
    if(service){
      const canonical=services.find(candidate=>candidate.id.toLowerCase()===service!.toLowerCase())?.id;
      if(!canonical){
        return result({ok:false,status:"not_found",error:`Не нашёл интеграцию «${service}».`,services:externalServices,
          hint:"Укажи service из списка или сформулируй request словами."},"not_found");
      }
      service=canonical;
    }
    // Команду вида gortex_search или graft_... сервер относит к её интеграции.
    if(!service&&askedName){
      const expectedPrefix=askedName.toLowerCase();
      const prefixed=services.find(candidate=>expectedPrefix.startsWith(`${candidate.id.toLowerCase()}_`));
      if(prefixed)service=prefixed.id;
    }
    if(!service){
      const genericServiceWords=new Set(["поиск","search","find","найти","найди","искать","файл","файлы","файлов","проверить","проверь","показать","покажи","сервис","сервисы","команда","команды","инструмент","инструменты"]);
      const serviceTokens=tokens.filter(token=>!genericServiceWords.has(token));
      const idHits=services.filter(candidate=>serviceTokens.includes(candidate.id.toLowerCase())).map(candidate=>candidate.id);
      if(idHits.length===1)service=idHits[0];
      else if(idHits.length>1){
        return result({ok:false,status:"ambiguous",choices:serviceChoices(new Set(idHits)),
          hint:"Укажи service явно."},"ambiguous");
      }else{
        const purposeRanked=serviceTokens.length ? services
          .map(candidate=>({id:candidate.id,purpose:candidate.purpose,score:gatewayTextScore(`${candidate.id} ${candidate.purpose}`,serviceTokens)}))
          .filter(candidate=>candidate.score>0)
          .sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)) : [];
        // Выбор сервиса по назначению — только при достаточной оценке и
        // отрыве; одно случайное слово из описания не открывает интеграцию.
        const MIN_PURPOSE_SCORE=2,MIN_PURPOSE_GAP=2;
        if(purposeRanked.length===1&&purposeRanked[0].score>=MIN_PURPOSE_SCORE)service=purposeRanked[0].id;
        else if(purposeRanked.length>1&&purposeRanked[0].score>=MIN_PURPOSE_SCORE&&purposeRanked[0].score-purposeRanked[1].score>=MIN_PURPOSE_GAP)service=purposeRanked[0].id;
        else if(purposeRanked.length>1&&purposeRanked[0].score>=MIN_PURPOSE_SCORE){
          return result({ok:false,status:"ambiguous",choices:serviceChoices(new Set(purposeRanked.map(candidate=>candidate.id))),
            hint:"Уточни service или название сервиса в request."},"ambiguous");
        }else return undefined;
      }
    }
    if(!service)return undefined;
    // Только service без request/tool_name/arguments — каталог команд
    // сервиса (как taskflow_integrations с service), а не подбор команды.
    if(!askedName&&!request&&input.arguments===undefined){
      const list=await get(service,input.signal);
      return result({ok:true,status:"service_commands",service,choices:list.slice(0,40).map(tool=>{
        const card=toolChoice(service!,tool);return {kind:"mcp",service:card.service,tool_name:card.tool_name,description:card.description,fields:card.fields};
      }),hint:"Вызови taskflow_do с этим service, tool_name выбранной команды и arguments по её схеме."},"service_commands",{service});
    }
    const list=await get(service,input.signal);
    const exact=askedName?list.find(t=>t.name===askedName)??list.find(t=>t.name.toLowerCase()===askedName.toLowerCase()):undefined;
    if(askedName&&!exact){
      const nearby=rankGatewayTools(list,`${askedName} ${request}`).slice(0,3);
      if(nearby.length)return result({ok:false,status:"ambiguous",service,choices:nearby.map(({tool})=>{
        const card=toolChoice(service,tool);return {kind:"mcp",service:card.service,tool_name:card.tool_name,description:card.description,fields:card.fields};
      }),hint:"Уточни tool_name из списка и передай его аргументы в arguments."},"ambiguous",{service});
      return result({ok:false,status:"not_found",service,error:`Не нашёл команду «${askedName}» в интеграции «${service}».`,services:externalServices,
        hint:"Сформулируй request словами или проверь имя команды."},"not_found",{service});
    }
    let selected=exact;
    if(!selected){
      const ranked=rankGatewayTools(list,`${request} ${askedName}`);
      if(!ranked.length){
        return result({ok:false,status:"not_found",service,error:"Не нашёл подходящую команду в интеграции.",services:externalServices,
          hint:"Сформулируй request конкретнее."},"not_found",{service});
      }
      // Автовыбор команды — только сильная оценка с отрывом; слабый
      // единственный кандидат показываем как ambiguous, а не выполняем.
      const MIN_COMMAND_SCORE=5,MIN_COMMAND_GAP=2;
      if(ranked[0].score<MIN_COMMAND_SCORE||(ranked.length>1&&ranked[0].score-ranked[1].score<MIN_COMMAND_GAP)){
        return result({ok:false,status:"ambiguous",service,choices:ranked.slice(0,3).map(({tool})=>{
          const card=toolChoice(service,tool);return {kind:"mcp",service:card.service,tool_name:card.tool_name,description:card.description,fields:card.fields};
        }),hint:"Уточни tool_name из списка и передай его аргументы в arguments."},"ambiguous",{service});
      }
      selected=ranked[0].tool;
    }
    if(!policy.authorize(selected.name))throw new Error("Команда не разрешена.");
    const schemaCard={kind:"mcp" as const,service,tool_name:selected.name,description:gatewayBrief(selected.description),fields:gatewaySchemaFields(selected.parameters),parameters:selected.parameters};
    const argsProvided=input.arguments!==undefined;
    const rawInputArgs=input.arguments;
    // Поля с null/undefined обёртка операций отбрасывает сама; делаем то же
    // до Check, иначе шлюз отклоняет то, что операция приняла бы.
    const rawArgs=argsProvided&&rawInputArgs&&typeof rawInputArgs==="object"&&!Array.isArray(rawInputArgs)
      ? dropNullArguments(rawInputArgs as Record<string,unknown>).args
      : rawInputArgs;
    if(argsProvided&&(rawArgs===null||typeof rawArgs!=="object"||Array.isArray(rawArgs))){
      return result({ok:false,status:"needs_arguments",error:"arguments должны быть объектом с полями команды.",resolved:schemaCard,
        hint:"Повтори taskflow_do с service/tool_name и arguments по этой схеме."},"needs_arguments",{service,tool:selected.name});
    }
    if(argsProvided&&!Check(selected.parameters,rawArgs)){
      return result({ok:false,status:"needs_arguments",error:"Аргументы не соответствуют схеме.",issues:gatewayIssues(selected.parameters,rawArgs),resolved:schemaCard,
        hint:"Повтори taskflow_do с service/tool_name и arguments по этой схеме."},"needs_arguments",{service,tool:selected.name});
    }
    if(!argsProvided&&!Check(selected.parameters,{})){
      return result({ok:false,status:"needs_arguments",error:"Не хватает аргументов.",resolved:schemaCard,
        hint:"Повтори taskflow_do с service/tool_name и arguments по этой схеме."},"needs_arguments",{service,tool:selected.name});
    }
    const callArgs=argsProvided?rawArgs as Record<string,unknown>:{};
    let output:any;
    try{
      output=policy.invoke?await policy.invoke(selected,input.id,callArgs,input.signal):await selected.execute(input.id,callArgs,input.signal);
    }catch(error){
      const message=error instanceof Error?error.message:String(error);
      if(isMissingArgumentError(message)){
        return result({ok:false,status:"needs_arguments",error:message,resolved:schemaCard,
          hint:"Повтори taskflow_do с service/tool_name и arguments по этой схеме."},"needs_arguments",{service,tool:selected.name});
      }
      throw error;
    }
    if(output&&typeof output==="object")output.details={...(output.details??{}),gateway:{kind:"mcp",service,tool:selected.name}};
    return output;
  }
  const gateway:ExternalToolGateway={services:externalServices,resolve:directOnly?async()=>undefined:resolveGateway};
  const tools:Tool[]=[
    {
      name:CATALOG,
      description:directOnly?"Отдельные подключаемые MCP-сервисы. Без service — список; с service — команды выбранного MCP; tool_name — точная схема этой команды. Подключение только по запросу.":"Каталог интеграций (обычно не нужен: единый taskflow_do сам подбирает внешнюю команду по запросу). Без service — локальный список; с service — команды только выбранного сервиса. tool_name — полная схема одной команды.",
      parameters:Type.Object({service:Type.Optional(nameSchema),tool_name:Type.Optional(nameSchema)},{additionalProperties:false}),
      execute:async(_id,args,signal)=>{
        if(!args.service)return result({services:services.map(({id,purpose})=>({id,purpose}))});
        const list=await get(args.service,signal);
        if(args.tool_name){
          const selected=list.find(t=>t.name===args.tool_name);
          if(!selected)throw new Error("Эта команда не найдена или недоступна.");
          return result({service:args.service,name:selected.name,description:selected.description,parameters:selected.parameters});
        }
        return result({service:args.service,tools:list.slice(0,40).map(t=>({name:t.name,description:t.description.slice(0,150)})),total:list.length,
          note:"Команду вызывай через taskflow_integration_call. Чтобы увидеть все её поля, запроси точное имя в tool_name."});
      },
    },
    {
      name:CALL_INTEGRATION_TOOL,
      description:directOnly?"Вызвать конкретную команду подключённого MCP. Передай service, точное tool_name и arguments согласно схеме. Не используется для файлов или Bash.":"Выполнить названную команду одной интеграции. Предпочтительно использовать единый taskflow_do; этот вызов оставлен для совместимости.",
      parameters:Type.Object({service:nameSchema,tool_name:nameSchema,arguments:Type.Record(Type.String(),Type.Unknown())},{additionalProperties:false}),
      execute:async(id,args,signal)=>{
        if(!policy.authorize(args.tool_name))throw new Error("Команда не разрешена.");
        const list=await get(args.service,signal);
        const selected=list.find(t=>t.name===args.tool_name);
        if(!selected)throw new Error("Эта команда не найдена или недоступна.");
        const exactArgs=structuredClone(args.arguments) as Record<string,unknown>;
        if(!Check(selected.parameters,exactArgs))throw new Error("Аргументы команды не соответствуют схеме. Запроси её через taskflow_integrations.");
        if(directOnly&&policy.ownerApprove&&needsOwnerDecision(args.service,selected.name)){
         if(!await policy.ownerApprove(args.service,selected.name,exactArgs,signal))return result({status:"not_approved",hint:"Команда MCP не выполнена: владелец не подтвердил операцию."});
         signal?.throwIfAborted();
        }
        return policy.invoke ? policy.invoke(selected,id,exactArgs,signal) : selected.execute(id,exactArgs,signal);
      },
    },
  ];
  return {tools,gateway,close:async()=>{
    closed=true;
    opened.clear();
    await Promise.all([...connections].map(c=>c.close().catch(()=>{})));
    connections.clear();
  }};
}

export function chatMcpOnDemand(input:{role:string;mode:string;chatId:string;cwd?:string;restricted:boolean;directOnly?:boolean;remoteWorkspace?:boolean},policy:Policy){
  const {role,mode,chatId,cwd,restricted}=input;
  const services:Service[]=input.remoteWorkspace?[]:[{id:"graft",purpose:"Поиск по графу исходного кода",connect:()=>connectGraft(cwd)}];
  if(!restricted){
    if(knowledgeRoleAllowed(role))services.push({id:"knowledge",purpose:"База знаний: сначала поиск проверенных исследований, документации и источников NotebookLM; отдельный поиск заметок и отчётов только при недостатке материалов или явном запросе. Чтение по ссылке, запуск фонового исследования (результат по jobId).",connect:()=>connectKnowledge(role)});
    if(wealthfolioRoleAllowed(role))services.push({id:"wealthfolio",purpose:"Финансы и портфель",connect:()=>connectWealthfolio(role)});
    if(changedetectionRoleAllowed(role))services.push({id:"changedetection",purpose:"Наблюдение за страницами",connect:()=>connectChangedetection(role)});
    if(reaRoleAllowed(role))services.push({id:"rea",purpose:"Разбор бинарных файлов",connect:()=>connectRea(role)});
    if(dev21stRoleAllowed(role))services.push({id:"21st",purpose:"Библиотека компонентов интерфейса",connect:()=>connectDev21st(role)});
    if(!input.remoteWorkspace)services.push({id:"gortex",purpose:"Граф кода Gortex",connect:()=>connectGortex(role)});
    if(roleComposioPolicy(role).enabled)services.push({id:"composio",purpose:"Подключённые сервисы, например Todoist",connect:()=>connectRoleComposio(role,mode,chatId)});
  }
  return createOnDemandMcp(services,policy,input.directOnly);
}
