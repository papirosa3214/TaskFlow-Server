import db from "../db.js";
import {getSetting} from "../lib/serverSettings.js";
import {selectEssenceForPrompt, normalizeEssence} from "../chat-core/context/essence.js";
import {buildEssenceUserPrompt, TRANSCRIPT_MESSAGE_CHARS} from "../chat-core/context/essencePrompt.js";
import {normalizeEssenceMatch, type CoveredEssenceTurn} from "./essenceProjection.js";

type Entry={id:string;createdAt:string;summary:string;covered:number;last:number;source:string};
type Row={id:number; messageId:string;text:string;authorId:string;owner:number;at:string};

/** The opt-in is a single chat. Use only notes actually present in this turn's
 * system prompt and recheck whole-batch input bounds, including legacy notes. */
export function loadCoveredEssence(chatId:string,role:string,roleId:string,systemPrompt:string):CoveredEssenceTurn[] {
  if(process.env.TASKFLOW_ESSENCE_PROJECTION_CHAT_ID!==chatId || role!=="secretary") return [];
  try {
    const limit=Number(getSetting("essence_prompt_entries"))||6;
    const maxChars=Number(getSetting("essence_prompt_max_chars"))||2500;
    const entries=(db.prepare(`SELECT id,created_at AS createdAt,summary,
      covered_through_rowid AS last,messages_covered AS covered,source FROM chat_essence
      WHERE chat_id=? AND role_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?`)
      .all(chatId,role,limit) as Entry[]).reverse();
    const read=db.prepare(`SELECT m.rowid AS id, m.id AS messageId, m.text, m.from_user_id AS authorId,
        CASE WHEN u.role='owner' THEN 1 ELSE 0 END AS owner, m.created_at AS at
      FROM chat_messages m LEFT JOIN users u ON u.id=m.from_user_id
      WHERE m.chat_id=? AND m.rowid<=? AND m.is_session_marker=0
        AND COALESCE(m.message_type,'') <> 'system' ORDER BY m.rowid DESC LIMIT ?`);
    const rowsById=new Map<number,Row>();
    for(const e of selectEssenceForPrompt(entries,{limit,maxChars})){
      const note=normalizeEssence(e.summary);
      if(e.source!=="turn" || !note || !systemPrompt.includes(note) || !e.last ||
        !Number.isInteger(e.covered) || e.covered<1 || e.covered>60) continue;
      const rows=(read.all(chatId,e.last,e.covered) as Row[]).reverse();
      if(rows.length!==e.covered || rows.at(-1)?.id!==e.last) continue;
      if(buildEssenceUserPrompt(rows.map(r=>({author:r.owner?"owner":"role",text:r.text}))).coveredMessages!==rows.length) continue;
      for(const row of rows) rowsById.set(row.id,row);
    }
    // A durable completed run ties the incoming envelope ID to the actual
    // saved reply. No guessing from approximate times or repeated text.
    const byMessage=new Map([...rowsById.values()].map(row=>[row.messageId,row]));
    const out:CoveredEssenceTurn[]=[];
    const utc=(iso:string)=>Date.parse(iso.includes("T")?iso:iso.replace(" ","T")+"Z");
    const drafts=db.prepare(`SELECT trigger_message_id AS incoming,reply_message_id AS reply FROM chat_live_drafts
      WHERE chat_id=? AND role_id=? AND status='saved' AND length(answer_text)>0 AND reply_message_id IS NOT NULL`)
      .all(chatId,roleId) as {incoming:string;reply:string}[];
    for(const draft of drafts) {
      const row=byMessage.get(draft.incoming),next=byMessage.get(draft.reply);
      if(!row?.owner || next?.authorId!==roleId || row.id>=next.id ||
        normalizeEssenceMatch(row.text).length>TRANSCRIPT_MESSAGE_CHARS ||
        normalizeEssenceMatch(next.text).length>TRANSCRIPT_MESSAGE_CHARS) continue;
      const from=utc(row.at),to=utc(next.at)+999;
      if(Number.isFinite(from)&&Number.isFinite(to))out.push({chatId,messageId:row.messageId,from,to});
    }
    return out;
  }catch{return [];}
}
