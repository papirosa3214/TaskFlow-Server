import { Type } from "typebox";
import { asRole } from "./inProcessRun.js";
import type { Tool } from "./universalTaskflow.js";
import { MAX_CARD_EVIDENCE } from "../resultVersions.js";

export const CARD_EVIDENCE_TOOL = "taskflow_result_evidence";
export function cardEvidenceTool(role: string, taskId: string): Tool {
  return {
    name: CARD_EVIDENCE_TOOL,
    description: "Доказательства текущей карточки. current — получить id актуального пакета и замечание. supplement — добавить только новые ссылки к точно указанной версии, не меняя результат и состояние задачи. Новый пакет не считается одобренным.",
    parameters: Type.Union([
      Type.Object({action:Type.Literal("current")},{additionalProperties:false}),
      Type.Object({action:Type.Literal("supplement"), version_id:Type.String({minLength:1,maxLength:80}),
        evidence:Type.Array(Type.String({minLength:1,maxLength:1000}),{minItems:1,maxItems:MAX_CARD_EVIDENCE})},{additionalProperties:false}),
    ]),
    execute: async (_id, p) => {
      const url = "/api/tasks/" + encodeURIComponent(taskId) + "/versions";
      if(p.action === "current"){
        const body = await asRole(role,"GET",url);
        const current = (body.versions ?? []).find((v:any)=>v.id===body.current_version_id);
        const review = current?.reviews?.at(-1);
        return {content:[{type:"text",text:JSON.stringify(current ? {
          version_id:current.id, evidence_count:current.evidence?.length ?? 0,
          ...(review ? {verdict:review.verdict,findings:review.findings} : {}),
        } : {version_id:null,reason:"Нет актуального результата этой ревизии. Сдай результат обычным путём."})}]};
      }
      const result = await asRole(role,"POST",url,{supplements_version_id:p.version_id,evidence:p.evidence});
      return {content:[{type:"text",text:JSON.stringify({version_id:result.version.id,
        evidence_count:result.version.evidence.length,
        ...(result.supplemented===true ? {review_required:true} : {unchanged:true})})}]};
    },
  };
}
