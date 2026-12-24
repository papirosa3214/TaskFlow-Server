import {Type} from "typebox";
import {promises as fs,constants} from "node:fs";
import path from "node:path";
import {listRoleSkills} from "./instructionResources.js";
import type {Tool} from "./universalTaskflow.js";

const privateName=(part:string)=>part.startsWith(".")||part==="node_modules"||/^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(part);
const text=(value:unknown)=>({content:[{type:"text" as const,text:JSON.stringify(value)}]});
/** Read-only access to the selected installed skill's auxiliary resources.
 * No general VM filesystem, execution, copying secrets, or silent local
 * provider calls. The canonical skill files remain on TaskFlow. */
export function remoteSkillResources(role:string):Tool{
 return {name:"taskflow_skill_resource",
  description:"Дополнительные файлы установленного навыка на сервере. Передай имя из taskflow_skills, action=list или read, path относительно каталога навыка; прочитай только нужные строки. Не исполняет скрипты на сервере и не читает произвольные пути.",
  parameters:Type.Object({name:Type.String({minLength:1,maxLength:160}),action:Type.Union([Type.Literal("list"),Type.Literal("read")]),path:Type.Optional(Type.String({maxLength:1000})),offset:Type.Optional(Type.Integer({minimum:1})),limit:Type.Optional(Type.Integer({minimum:1,maximum:80}))},{additionalProperties:false}),
  async execute(_id,args,signal){
   signal?.throwIfAborted();
   const skill=(await listRoleSkills(role)).find(item=>item.name===args.name);
   if(!skill)throw Error("Укажи точное имя установленного навыка из taskflow_skills.");
   const root=await fs.realpath(skill.baseDir),relative:string=typeof args.path==="string"?args.path:(args.action==="read"?"SKILL.md":".");
   if(path.isAbsolute(relative)||relative.includes("\0")||relative.split("/").some(part=>part===".."||part!=="."&&privateName(part)))throw Error("Путь должен находиться внутри каталога навыка.");
   const file=path.resolve(root,relative);
   if(file!==root&&!file.startsWith(root+path.sep)||await fs.realpath(file)!==file)throw Error("Ссылки за пределы навыка не допускаются.");
   if(args.action==="list"){
    const rows=(await fs.readdir(file,{withFileTypes:true})).filter(e=>!privateName(e.name)&&!e.isSymbolicLink()&&(e.isDirectory()||e.isFile())).slice(0,100);
    return text({name:skill.name,path:relative,entries:rows.map(e=>({path:path.join(relative,e.name),kind:e.isDirectory()?"directory":"file"}))});
   }
   let content:string;
   if(relative==="SKILL.md")content=skill.content;
   else{
    const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
     const stat=await handle.stat();
     if(!stat.isFile()||stat.size>512*1024)throw Error("Нужен обычный текстовый файл навыка до 512 КБ.");
     const bytes=Buffer.alloc(stat.size+1);
     let count=0;
     while(count<bytes.length){
      signal?.throwIfAborted();
      const page=await handle.read(bytes,count,bytes.length-count,count);
      if(!page.bytesRead)break;count+=page.bytesRead;
     }
     const after=await handle.stat();
     if(count!==stat.size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||await fs.realpath(file)!==file)throw Error("Файл навыка изменился во время чтения.");
     content=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,count));
     if(content.includes("\0"))throw Error("Двоичный ресурс не читается как текст.");
    }finally{await handle.close();}
   }
   const offset=args.offset??1,limit=args.limit??30,lines=content.split(/\r?\n/);
   const answer=lines.slice(offset-1,offset-1+limit).map((line,i)=>String(offset+i)+": "+line).join("\n");
   return text({name:skill.name,path:relative,offset,lines:answer.slice(0,3300),next_offset:offset+limit<=lines.length?offset+limit:null,truncated:answer.length>3300});
  }
 };
}
