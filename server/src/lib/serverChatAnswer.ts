import {inspectPhoneOpenUIReply} from "./phoneOpenUIReply.js";

const source="https://www.formula1.com/en/results/2025/races/1268/italy/qualifying";
// Official qualifying classification, not the starting grid after penalties.
const rows=[
  ["Ферстаппен","VER",79.455,79.140,78.792],
  ["Норрис","NOR",79.517,79.293,78.869],
  ["Пиастри","PIA",79.711,79.286,78.982],
  ["Леклер","LEC",79.689,79.310,79.007],
  ["Хэмилтон","HAM",79.765,79.371,79.124],
  ["Расселл","RUS",79.414,79.287,79.157],
  ["Антонелли","ANT",79.747,79.245,79.200],
  ["Бортолето","BOR",79.688,79.323,79.390],
  ["Алонсо","ALO",79.658,79.362,79.424],
  ["Цунода","TSU",79.619,79.433,79.519],
] as const;
const fence=String.fromCharCode(96).repeat(3);
const time=(seconds:number)=>`${Math.floor(seconds/60)}:${(seconds%60).toFixed(3).padStart(6,"0")}`;
const pole=rows[0][4];
const chartData=(["Q1","Q2","Q3"] as const).map((segment,i)=>({segment,VER:rows[0][i+2],NOR:rows[1][i+2]}));
const table=rows.map(([driver,,,,q3],i)=>[String(i+1),driver,time(q3),i===0?"—":`+${(q3-pole).toFixed(3)}`]);
const program=[
  'root = Col([Title("Монца 2025 · Квалификация", "xl"), Caption("Подготовлено сервером · архив Formula 1"), Divider(), lead, graph, ranking], 12)',
  `lead = Col([Caption("ПОУЛ · МАКС ФЕРСТАППЕН"), Title(${JSON.stringify(time(pole))}, "2xl"), Text("Норрис отстал на 0,077 с")], 4)`,
  `graph = Col([Title("Ферстаппен и Норрис · Q1–Q3", "md"), Caption("Лучший круг в каждом сегменте, секунды"), Chart("line", ${JSON.stringify(chartData)}, "segment", ["VER","NOR"])], 6)`,
  `ranking = Col([Title("Первая десятка", "md"), Table(["№","Пилот","Q3","Отставание, с"], ${JSON.stringify(table)})], 6)`,
].join("\n");
const block=fence+"openui-swift\n"+program+"\n"+fence;
const checks=inspectPhoneOpenUIReply(block);
const monzaAnswer=checks.programs.length===1 && checks.errors.length===0
  ? block+"\n\n[Полный протокол Formula 1]("+source+")"
  : null;

const requestMonzaQualification=/^(?:(?:покажи|дай|выведи|назови)(?: мне)? )?(?:результаты )?(?:квалификаци(?:ю|я|и) (?:(?:в )?монц(?:е|ы|а)|monza) (?:в )?2025(?: году)?|(?:монца|monza) 2025\s*[:–—-]\s*квалификация)[?.!]?$/iu;

type ServerAnswerRule = {
  id:string;
  matches:(query:string)=>boolean;
  answer:()=>string|null;
};
const rules:readonly ServerAnswerRule[]=[
  {
    id:"event_results:f1:monza:2025:qualifying",
    matches:query=>requestMonzaQualification.test(query),
    answer:()=>monzaAnswer,
  },
];

/** Each read-only rule has an explicit data source and an independent output template. */
export function resolveServerChatAnswer(text:string):{ruleId:string;text:string}|null {
  if(text.length>160) return null;
  const normalized=text.trim().normalize("NFC").replace(/\s+/gu," ");
  for(const rule of rules){
    if(!rule.matches(normalized)) continue;
    const answer=rule.answer();
    return answer?{ruleId:rule.id,text:answer}:null;
  }
  return null;
}
