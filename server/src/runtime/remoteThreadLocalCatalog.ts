// Metadata only: the corresponding standard SDK operations execute on the
// selected host. Provider requests are generated from these server-owned
// definitions, never from a host-supplied tool or endpoint.
import {Type} from "typebox";
import {createEditTool,createWriteTool,createBashTool} from "@earendil-works/pi-coding-agent";
import type {Tool} from "@earendil-works/pi-ai";
export function remoteThreadLocalCatalog(root:string,readOnly:boolean,allowBash=true):Tool[]{
 const read={name:"read",label:"Чтение файла",description:"Читай только нужный диапазон. offset с 1, limit по умолчанию 30, максимум 80; если место неизвестно — grep. Не перечитывай неизменённый диапазон, уже видимый в контексте.",
  parameters:Type.Object({path:Type.String(),offset:Type.Optional(Type.Integer({minimum:1})),limit:Type.Optional(Type.Integer({minimum:1,maximum:80}))},{additionalProperties:false})};
 const grep={name:"grep",label:"Поиск по файлам",description:"Ищи в выбранной папке. По умолчанию 8 совпадений, максимум 50. Контекст по умолчанию 3 строки, максимум 5. Если вывода хватает, read не нужен.",
  parameters:Type.Object({pattern:Type.String({minLength:1,maxLength:2000}),path:Type.Optional(Type.String()),glob:Type.Optional(Type.String({maxLength:500})),ignoreCase:Type.Optional(Type.Boolean()),literal:Type.Optional(Type.Boolean()),limit:Type.Optional(Type.Integer({minimum:1,maximum:50})),context:Type.Optional(Type.Integer({minimum:0,maximum:5}))},{additionalProperties:false})};
 const scope={name:"taskflow_change_scope",label:"Согласование пакета",description:"Один пакет для защищённых файлов выбранной машины: propose с точными исходными диапазонами, затем штатные write/edit в изолированном пакете; apply проверит фактический diff и только после этого изменит оригиналы. По умолчанию необходимые дополнительные текстовые изменения в этой же области проверит локальная модель, без повторного вопроса. Обычные документы — без вопроса. При выключенных подтверждениях propose не нужен. cancel отменяет пакет.",
    parameters:Type.Object({action:Type.Union([Type.Literal("propose"),Type.Literal("apply"),Type.Literal("cancel")]),
     goal:Type.Optional(Type.String()),related:Type.Optional(Type.Boolean()),reason:Type.Optional(Type.String()),
     files:Type.Optional(Type.Array(Type.Object({path:Type.String(),type:Type.Union([Type.Literal("modify"),Type.Literal("create"),Type.Literal("delete")]),
      ranges:Type.Optional(Type.Array(Type.Object({start:Type.Integer({minimum:1}),end:Type.Integer({minimum:1})})))}),{maxItems:50}))},{additionalProperties:false})};
 const native=[...(allowBash?[createBashTool(root,{exposeSessionEnvironment:false})]:[]),...(!readOnly?[createWriteTool(root),createEditTool(root)]:[])];
 const tools=[read,grep,...native,...(!readOnly?[scope]:[])];
 return tools.map(({name,description,parameters})=>({name,description,parameters}));
}
