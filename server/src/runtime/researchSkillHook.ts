import fs from "node:fs";
import path from "node:path";
import {roleHome} from "./roleHome.js";

export const RESEARCH_SKILL_NAME="deep-research";
export type ResearchTrigger={role:string;mode:string;request:string;compactOnly?:boolean;previousResearch?:boolean};

/** An explicit research assignment, not a greeting or a question about the agent.
 * Uses current-turn text only; continuity must come from the same chat. No LLM call. */
export function shouldLoadResearchSkill(input:ResearchTrigger):boolean {
  if(input.role!=="researcher" || input.compactOnly || !["work","deep_research"].includes(input.mode))return false;
  if(input.mode==="deep_research")return true;
  const text=input.request.trim().toLowerCase().slice(0,6000);
  if(!text)return false;
  const researchVerb=/(?:исследуй|исследуйте|исследовать|изучи|изучите|проанализируй|проанализируйте|сравни|сопоставь|проверь|перепроверь|найди|собери|подбери)/u;
  const investigation=/(?:исследован|исследуй|исследовать|первоисточник|источник|доказательств|гипотез|сравнительн|литератур|научн|рынок|конкурент|обзор практик)/u;
  const explicit=/(?:проведи|провести|проведите|сделай|сделать|подготовь|подготовить|начни|начать|продолжи|продолжить|углуби|доработай|выполни|выполнить)[\s\S]{0,90}исследован/u;
  const english=/(?:conduct|perform|carry out|do|start|continue)\s+(?:a\s+|an\s+|deep\s+|comprehensive\s+|the\s+){0,4}research\b|\bresearch\s+(?:the|how|why)\b/i;
  const simple=/^(?:что такое исследован|как (?:проводить|провести|устроен).*исследован|расскажи о своих инструментах|какие.*инструмент|привет[!., ]*$|спасибо[!., ]*$)/u;
  if(simple.test(text))return false;
  // The iOS starter sends a first-person task card ("Исследую ... Сопоставлю ...").
  const starter=/^(?:я\s+)?исследую(?:[\s:,.!]|$)/u;
  if(explicit.test(text)||english.test(text)||starter.test(text)||/^(?:пожалуйста,?\s*)?исследуй/u.test(text))return true;
  if(researchVerb.test(text)&&investigation.test(text))return true;
  return !!input.previousResearch && /(?:продолжай|доработай|перепроверь|углуби|проверь (?:отч[её]т|ссылки|источники)|переделай|дополни)/u.test(text);
}

export function loadResearchSkill(input:ResearchTrigger):{name:string;title:string;instruction:string}|null {
  if(!shouldLoadResearchSkill(input))return null;
  const base=path.join(roleHome("researcher").skills,RESEARCH_SKILL_NAME);
  const file=path.join(base,"SKILL.md");
  // No fallback to a different role, shared skill or archived copy.
  try {
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>32*1024)return null;
    const content=fs.readFileSync(file,"utf8").trim();
    if(!content||!/^---\s*\nname:\s*deep-research\s*\n/m.test(content))return null;
    return {name:RESEARCH_SKILL_NAME,title:"Глубокое исследование",instruction:
      "## Активированный сервером навык deep-research\nНавык уже загружен для этой исследовательской задачи. Не вызывай повторно taskflow_skills/taskflow_use_skill для deep-research. Базовая папка навыка: "+base+".\n\n"+content};
  }catch{return null;}
}

