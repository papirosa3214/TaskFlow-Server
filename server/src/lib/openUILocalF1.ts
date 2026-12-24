import {execFile} from "node:child_process";
import {constants} from "node:fs";
import {access} from "node:fs/promises";
import {dirname,join} from "node:path";
import {promisify} from "node:util";
import {generateSystemPrompt} from "@openuidev/lang-core";
import {nativeCatalog} from "./openUICatalog.js";
import {compileNativeOpenUI, type NativeNode} from "./openUINative.js";
import {prepareNativeDisplay} from "./openUIDisplay.js";
import monza from "./openui/f1-monza-2025-pilot.json" with {type:"json"};

const session="2025 Monza qualifying", drivers=["LEC","NOR"], top=6;
const names=["Stack","TextContent","HeadToHeadBars","RankedBars"] as const;
const components=Object.fromEntries(names.map(name=>[name,nativeCatalog("f1").components[name]]));
const prompt=generateSystemPrompt({library:{id:"f1",root:"Stack",components},promptOptions:{
  toolCalls:false,bindings:false,inlineMode:false,
  additionalRules:["Output only raw OpenUI Lang. Use a short heading, comparison and ranking in that order. Never supply chart data; the server provides it."],
}});
const quoted=(text:string)=>JSON.stringify(text);
const grammar=[
  'root ::= '+quoted('root = Stack([heading, comparison, ranking], "column", ')+' gap '+quoted(')\nheading = TextContent(')+' heading '+quoted(', "h1")\ncomparison = HeadToHeadBars('+JSON.stringify(drivers)+', '+quoted(session)+', "Леклер и Норрис")\nranking = RankedBars('+quoted(session)+', "gap to pole", "Отставание от поула", '+top+')')+' "\\n"?',
  'heading ::= '+['Квалификация в Монце','Монца: сравнение пилотов'].map(s=>quoted(quoted(s))).join(' | '),
  'gap ::= '+['s','m'].map(s=>quoted(quoted(s))).join(' | '),
].join('\n');

export class F1PilotError extends Error {
  constructor(public status:number,message:string){super(message);}
}
let busy=false;
export async function generateF1Pilot(){
  if(busy)throw new F1PilotError(409,"Предпросмотр F1 уже выполняется.");
  busy=true;
  try {
    const binary=process.env.TASKFLOW_OPENUI_LOCAL_BINARY;
    const model=process.env.TASKFLOW_OPENUI_LOCAL_MODEL;
    if(!binary||!model)throw new F1PilotError(503,"Локальная модель OpenUI не настроена.");
    try{await Promise.all([access(binary,constants.X_OK),access(model,constants.R_OK)]);}
    catch{throw new F1PilotError(503,"Локальная модель OpenUI недоступна.");}
    let stdout:string;
    try{
      ({stdout}=await promisify(execFile)(join("/usr/bin","nice"),["-n","10",binary,"-m",model,
        "-ngl","0","-t","2","-tb","2","-c","2048","-n","220","-no-cnv","--no-display-prompt","--simple-io",
        "--no-warmup","--temp","0","--grammar",grammar,"-p",
        "<|im_start|>system\n"+prompt+"<|im_end|>\n<|im_start|>user\nCompare LEC and NOR in 2025 Monza qualifying. Follow with the six gaps to pole.<|im_end|>\n<|im_start|>assistant\n"],
        {env:{LANG:"C.UTF-8",LD_LIBRARY_PATH:dirname(binary)},timeout:12_000,maxBuffer:160_000,killSignal:"SIGKILL"}));
    } catch {throw new F1PilotError(503,"Локальная модель OpenUI не закончила генерацию.");}
    const program=stdout.replace(/\s*\[end of text\]\s*$/,"").trim();
    const result=compileNativeOpenUI("f1",program);
    const expected=validLayout(result.widget?.root);
    if(!result.widget||!expected)throw new F1PilotError(422,"Локальная модель вернула неподдерживаемый экран.");
    applyF1PilotSnapshot(expected);
    return {text:'```openui\n// @library f1\n'+program+'\n```',widget:result.widget,state:result.state};
  } finally {busy=false;}
}

function validLayout(root?:NativeNode):NativeNode[]|undefined {
  const [heading,comparison,ranking,...rest]=root?.slots.children??[];
  if(root?.name!=="Stack"||root.props.direction!=="column"||!["s","m"].includes(root.props.gap)
    ||rest.length||heading?.name!=="TextContent"||comparison?.name!=="HeadToHeadBars"||ranking?.name!=="RankedBars")return;
  if(comparison.props.session!==session||JSON.stringify(comparison.props.drivers)!==JSON.stringify(drivers)
    ||ranking.props.session!==session||ranking.props.measure!=="gap to pole"||ranking.props.top!==top
    ||[comparison,ranking].some(n=>n.props.data!==undefined))return;
  return [comparison,ranking];
}

/** Verified OpenF1 results for this one fixed, completed qualifying session. */
function applyF1PilotSnapshot([comparison, ranking]: NativeNode[]): void {
  for (const [node, data] of [[comparison, monza.comparison], [ranking, monza.ranking]] as const) {
    node.props.data=structuredClone(data);
    node.props.session_label=monza.sessionLabel;
    delete node.props.provider_error;
    prepareNativeDisplay(node,"f1");
    if (!Array.isArray(node.props.chart_points) || !node.props.chart_points.length)
      throw new F1PilotError(502,"Не удалось подготовить сохранённые результаты Монцы.");
  }
}
