import {safeReviewDiagnostic} from "./chatReviewDiagnostics.js";

export type ChatToolReceipt = {
  tool:"bash"|"taskflow_host_bash";
  exitCode:number;
  changedFiles:number;
  command?:string;
  output?:string;
  outputHidden?:true;
  truncated?:true;
};

const sensitiveCommand = /(?:^|[\s\/])(?:\.env(?:[.\s/'"]|$)|\.ssh\/|\.gnupg\/|\/proc\/[^\s]+\/environ)|\b(?:printenv|env|secret-tool|security|keychain|vault|api[_-]?key|access[_-]?token|password|passwd|authorization|cookie|credentials?|session[_-]?string|api[_-]?hash|auth[_-]?key)\b|\.(?:pem|p12|pfx|key|session)\b|(?:^|\s)(?:-H|-u|--header|--user|--oauth2-bearer)(?:\s|=)/i;
const sensitiveOutput = /-----BEGIN [^-]+PRIVATE KEY-----|\b(?:sk|ghp|xox[abp])[-_][A-Za-z0-9_-]{8,}|\b(?:session[_-]?string|api[_-]?hash|auth[_-]?key|private[_-]?key)\s*["']?\s*[:=]/i;
function reviewExcerpt(text:unknown,max:number):string|undefined {
  if(typeof text!=="string")return;
  const raw=text.slice(0,12000).replace(/https?:\/\/[^\s"'<>,]+/ig,url=>{
    try {return "[узел "+new URL(url).hostname+"]";} catch {return "[адрес скрыт]";}
  });
  return safeReviewDiagnostic(raw,true)?.replace(/[A-Za-z0-9+/=_-]{40,}/g,"[скрыто]").slice(0,max);
}

type ShellResult = {
  structuredContent?:{exit_code?:unknown;output?:unknown;truncated?:unknown};
  details?:{taskflow_file_changes?:{files?:unknown[]}};
  isError?:boolean;
};

/** A completed shell result from the SDK, not a role-supplied status or intent.
 * No raw exception, file snapshot or full log is shared with the reviewer. */
export function shellReceipt(name:string,args:any,value:unknown):ChatToolReceipt|undefined {
  if(name!=="bash" && name!=="taskflow_host_bash")return;
  const p=name==="taskflow_host_bash"?args?.arguments:args;
  if(p?.background || p?.action!=null || p?.job_id!=null)return;
  const r=value as ShellResult;
  const data=r?.structuredContent;
  if(typeof data?.exit_code!=="number" || !Number.isInteger(data.exit_code) ||
      data.exit_code<0 || data.exit_code>255 || (r.isError && data.exit_code===0))return;
  const receipt:ChatToolReceipt={tool:name,exitCode:data.exit_code,
    changedFiles:Array.isArray(r.details?.taskflow_file_changes?.files)?r.details.taskflow_file_changes.files.length:0};
  if(typeof p?.command!=="string" || p.command.length>1500 || sensitiveCommand.test(p.command) ||
      (typeof data.output==="string" && sensitiveOutput.test(data.output))) {
    return {...receipt,outputHidden:true};
  }
  const command=reviewExcerpt(p.command,220);
  const output=reviewExcerpt(data.output,600);
  return {...receipt,...(command?{command}:{}),...(output?{output}:{}),
    ...(data.truncated===true || (typeof data.output==="string" && data.output.trim().length>600) ? {truncated:true} : {})};
}
