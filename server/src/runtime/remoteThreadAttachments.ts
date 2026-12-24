import path from "node:path";
import {promises as fs} from "node:fs";
import {createReadTool} from "@earendil-works/pi-coding-agent";
import db from "../db.js";
import {UPLOAD_DIR} from "../routes/attachments.js";
import {capToolResult} from "./toolResultArtifact.js";

/** Only an actual attachment of this exact thread may be read from the VM
 * through standard read while files of the selected project stay on Mac. */
export async function readRemoteThreadAttachment(input:{chatId:string;sessionId:string;args:Record<string,unknown>;signal:AbortSignal}){
 const {chatId,sessionId,args,signal}=input;
 const offset=args.offset??1,limit=args.limit??30;
 if(typeof args.path!=="string"||!Number.isSafeInteger(offset)||Number(offset)<1||!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>80)
  throw Error("read: offset от 1, limit 1–80.");
 const root=path.resolve(UPLOAD_DIR),absolute=path.resolve(args.path);
 if(absolute!==args.path||path.dirname(absolute)!==root)throw Error("Путь вне выбранной папки Mac и вложений этого треда.");
 const attachment=db.prepare(`SELECT a.stored_name,a.size FROM attachments a JOIN chat_messages m ON m.id=a.chat_message_id
  WHERE m.chat_id=? AND a.stored_name=?`).get(chatId,path.basename(absolute)) as {stored_name:string;size:number}|undefined;
 if(!attachment)throw Error("Файл не является вложением этого треда.");
 signal.throwIfAborted();
 const realRoot=await fs.realpath(root),realFile=await fs.realpath(absolute);
 if(realFile!==path.join(realRoot,attachment.stored_name))throw Error("Вложение недоступно.");
 const stat=await fs.lstat(absolute);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>15*1024*1024)throw Error("Вложение недоступно или слишком велико.");
 const result=await createReadTool(root).execute("remote-attachment",{path:absolute,offset:Number(offset),limit:Number(limit)},signal);
 const bounded=capToolResult(result,{maxChars:4000,tool:"read",scope:{role:"secretary",chatId,sessionId}});
 if(Buffer.byteLength(JSON.stringify(bounded))>350*1024)throw Error("Вложение возвращает слишком большой результат; используй меньший текстовый диапазон или уменьшенное изображение.");
 return bounded as Record<string,unknown>;
}
