import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Tool } from "./universalTaskflow.js";

const taskflow = (actions: Record<string,string>) =>
  Object.fromEntries(Object.entries(actions).map(([action,name]) => [action,"taskflow_"+name]));
const prefixed = (prefix:string, names:string) =>
  Object.fromEntries(names.split(" ").map(name=>[name,prefix+name]));

const families = {
  taskflow_plan:taskflow({read:"plan_read",create:"plan_create",propose:"plan_propose",edit:"plan_edit",approve:"plan_approve",decide:"plan_proposal_decide",ops:"plan_ops",request:"plan_request",from_subtasks:"plan_from_subtasks"}),
  taskflow_task:taskflow({get:"task",list:"tasks",daily:"task_daily",summary:"task_summary",mine:"my_tasks",project:"project_tasks",create:"create_task",labels:"labels",set_labels:"set_task_labels"}),
  taskflow_subtask:taskflow({add:"subtask_add",work:"subtask_work",done:"subtask_done",suggest:"suggest_subtasks"}),
  taskflow_slot:taskflow({get:"slot",status:"slot_status",snapshot:"slot_snapshot",restart:"slot_restart",reset:"slot_reset",cancel:"slot_cancel",node_run:"node_run"}),
  taskflow_review:taskflow({get:"review",result:"review_result",code:"review_code"}),
  taskflow_notify:taskflow({comment:"comment",ask_owner:"ask_owner",ask_user:"ask_user_question",owner:"notify_owner",owner_urgent:"notify_owner_urgent"}),
  taskflow_routine:{...prefixed("taskflow_routine_","create update pause resume run_now runs preview"),list:"taskflow_routines",get:"taskflow_routine_read"},
  taskflow_rule:taskflow({list:"rules",publish:"rule_publish",ack:"rule_acknowledge"}),
  taskflow_call:taskflow({consult:"consult",role:"delegate",role_steer:"delegate_steer"}),
  taskflow_mail:{...prefixed("taskflow_mail_","accounts trusted list read attachment draft archive spam"),send_owner:"taskflow_mail_send_to_owner"},
  things:prefixed("things_","today inbox upcoming anytime someday list search get show add update complete cancel reopen delete projects areas project_add project_update ui"),
  apple_reminders:prefixed("apple_reminders_","list create complete reschedule"),
  apple_calendar:prefixed("apple_calendar_","agenda create update"),
  taskflow_memory:taskflow({get:"memory",remember:"remember",recall:"recall"}),
  taskflow_kb:taskflow({search:"kb_search",rag:"rag_search",categorize:"kb_categorize"}),
  taskflow_doc:taskflow({list:"docs",read:"doc_read",write:"doc_write"}),
  taskflow_artifact:{read_session:"taskflow_session_artifact"},
  taskflow_skill:taskflow({use:"use_skill",list:"skills"}),
};

const supersededGroups = ["taskflow_tasks","taskflow_step","taskflow_plans","taskflow_knowledge"];

export function assistantToolFamilies(tools: readonly Tool[]): { groups:Tool[]; visible:Set<string> } {
  const available = new Map(tools.map(tool=>[tool.name,tool]));
  const visible = new Set(available.keys());
  const groups: Tool[] = [];
  for (const name of supersededGroups) visible.delete(name);

  for (const [family,mapping] of Object.entries(families)) {
    const actions = new Map<string,Tool>();
    for (const [action,name] of Object.entries(mapping)) {
      const tool = available.get(name);
      const existingGroup = tool?.parameters?.properties?.action && tool.parameters.properties.args;
      if (tool && !existingGroup) {
        actions.set(action,tool);
        // The authorized read operation stays visible without the grouped tool;
        // existing sessions may still call memory/recall through the group.
        if (!assistantChatStarterNames.includes(name)) visible.delete(name);
      }
    }
    const ownRestart = family === "taskflow_slot" ? available.get("taskflow_restart_own_slot") : undefined;
    if (ownRestart) {
      if (!actions.has("restart")) actions.set("restart",ownRestart);
      visible.delete(ownRestart.name);
    }
    if (!actions.size) continue;
    const former = [...actions].find(([,tool])=>tool.name===family);
    const definition = [...actions].map(([action,tool])=>{
      const required = new Set<string>(tool.parameters?.required ?? []);
      const fields = Object.keys(tool.parameters?.properties ?? {}).map(key=>required.has(key)?key:key+"?");
      return action+": "+fields.join(", ");
    });
    const actionSchema = Type.Union([...actions.keys()].map(action=>Type.Literal(action)));
    groups.push({
      name:family,description:definition.join("\n")+
        (ownRestart ? "\nrestart: без role — собственный слот, с role — явно указанный слот." : ""),
      parameters:Type.Object({
        action:former ? Type.Optional(actionSchema) : actionSchema,
        args:Type.Optional(Type.Object({},{additionalProperties:true})),
      },{additionalProperties:true}),
      async execute(id,input,signal,onUpdate){
        const {action=former?.[0],args,...fields}=input ?? {};
        const values = {...fields,...args};
        const tool = action==="restart" && ownRestart && values.role===undefined ? ownRestart : actions.get(action);
        if (!tool || !Check(tool.parameters,values)) throw Error("Недоступное действие или неверные аргументы: "+String(action));
        return tool.execute(id,values,signal,onUpdate);
      },
    });
    visible.add(family);
  }
  const team=available.get("taskflow_team");
  const teamActions=team?.parameters?.properties?.action?.anyOf;
  if (team && Array.isArray(teamActions) && available.has("taskflow_runtime")) {
    const actions=teamActions.filter(action=>action.const!=="runtime");
    if (actions.length && actions.length<teamActions.length) groups.push({
      ...team,description:team.description.replace(/### runtime\n[\s\S]*?(?=\n\n### |$)/u,""),
      parameters:{...team.parameters,properties:{...team.parameters.properties,action:Type.Union(actions)}},
      async execute(id,input,signal,onUpdate){
        if (input?.action==="runtime") throw Error("Используй taskflow_runtime.");
        return team.execute(id,input,signal,onUpdate);
      },
    });
  }
  const single = available.get("read");
  const batch = available.get("read_many");
  if (single && batch) {
    groups.push({
      ...single,name:"read",description:"Один файл или фрагмент — path или file_id + offset/limit. Несколько известных файлов — paths."+(available.has("taskflow_script")?" Для связанных чтений, поиска и подсчёта — taskflow_script (Code Mode), один вызов.":""),
      parameters:Type.Object({
        ...Object.fromEntries(Object.entries(single.parameters?.properties ?? {}).map(([key,schema])=>[key,Type.Optional(schema as any)])),
        paths:Type.Optional(Type.Array(Type.String({minLength:1}),{minItems:1,maxItems:30})),
      }),
      async execute(id,input,signal,onUpdate){
        const paths: string[] | undefined = input?.paths;
        if (!paths) {
          if (!Check(single.parameters,input)) throw Error("Укажи paths либо параметры одного файла.");
          return single.execute(id,input,signal,onUpdate);
        }
        if (paths.length === 1) {
          const { offset, limit } = (input ?? {}) as { offset?: number; limit?: number };
          return single.execute(id,{path:paths[0],...(offset!==undefined?{offset}:{}),...(limit!==undefined?{limit}:{})},signal,onUpdate);
        }
        return batch.execute(id,{files:paths.map(path=>({path}))},signal,onUpdate);
      },
    });
    visible.delete("read_many");
  }
  const preview=available.get("taskflow_chats_cleanup_preview");
  const cleanup=available.get("taskflow_chats_cleanup");
  if (preview && cleanup) {
    groups.push({
      name:cleanup.name,description:"Посмотреть предстоящую уборку чатов или исполнить её. dry_run=true — только просмотр.",
      parameters:Type.Object({dry_run:Type.Boolean()},{additionalProperties:true}),
      async execute(id,{dry_run,...args},signal,onUpdate){
        const tool=dry_run ? preview : cleanup;
        if (!Check(tool.parameters,args)) throw Error("Неверные аргументы уборки чатов.");
        return tool.execute(id,args,signal,onUpdate);
      },
    });
    visible.delete(preview.name);
  }
  return {groups,visible};
}

const assistantChatStarterNames=["taskflow_recall","taskflow_ask_user_question","taskflow_project_run","taskflow_diagnose","taskflow_logs","taskflow_do"];
export function assistantChatReadStarter(catalog: {visible:ReadonlySet<string>}):string[] {
  return assistantChatStarterNames.filter(name=>catalog.visible.has(name));
}
