import {it,expect} from 'vitest';
import {markdownSegmentsV1} from '../src/lib/chatV1/markdownSegmentsV1.js';
import {historyBlocksV1} from '../src/lib/chatV1/historyBlocksV1.js';
const start='\x60\x60\x60openui-swift\n';
const body='root = Col([Text("Привет")])';
const source=start+body+'\n```';
it('streams every prefix as an isolated text block without evaluating it',()=>{
 for(let i=start.length;i<=source.length;i++){
  const chunk=source.slice(0,i);
  expect(markdownSegmentsV1('До\n'+chunk)).toEqual([{kind:'text',markdown:'До'},{kind:'text',markdown:chunk}]);
 }
});
it('keeps standalone programs, text and widget indices in history',()=>{
 const full='До\n'+source+'\nПосле\n'+source+'\n```widget\n{"type":"checklist","items":[]}\n```';
 expect(historyBlocksV1(full)).toMatchObject([{content:'До'},{content:source},{content:'После'},{content:source},{type:'widget',widget_index:0}]);
});

import spec from '../src/lib/openui/openui-spec.json' with {type:'json'};
import {openUIInstruction} from '../src/lib/openUI.js';
it('uses the pinned SDK signatures for new iPhone responses',()=>{
 const prompt=openUIInstruction();
 expect(prompt).toContain('```openui-swift');
 expect(Object.keys(spec.components)).toHaveLength(50);
 for(const [name,component] of Object.entries(spec.components)) {
   if(name==="Card") expect(prompt).not.toContain(component.signature);
   else expect(prompt).toContain(component.signature);
 }
});

import {normalizePhoneOpenUIReply, inspectPhoneOpenUIReply, mayPublishPhoneOpenUIPreview, neutralizeBlockedPhoneCards, phoneOpenUIDemoMessage, phoneOpenUIFailedReply} from '../src/lib/phoneOpenUIReply.js';

it('rejects Swift-style named arguments rather than accepting a partially empty composition',()=>{
 const bad=inspectPhoneOpenUIReply(start+'root = Col([Title("Заголовок", size: "xl"), Table(columns: ["Шапка"], rows: [["Текст"]])])\n'+String.fromCharCode(96).repeat(3));
 expect(bad.errors).toContain('excess-args');
 expect(bad.programs).toHaveLength(1);
 expect(inspectPhoneOpenUIReply(phoneOpenUIFailedReply(start+bad.programs[0]+'\n```'))).toEqual({programs:[],errors:[]});
});

it('validates the working sprint demo and rejects unclosed and empty OpenUI programs',()=>{
 const good=inspectPhoneOpenUIReply(phoneOpenUIDemoMessage);
 expect(good.errors).toEqual([]);
 expect(good.programs).toHaveLength(1);
 expect(good.programs[0]).toContain('closed:40,opened:24');
 expect(good.programs[0]).toContain('Тёмная тема на iPad');
 expect(inspectPhoneOpenUIReply(start+'root = Col([Text("x")])').errors).toContain('unclosed-fence');
 expect(inspectPhoneOpenUIReply(start+'root = Col([])\n'+String.fromCharCode(96).repeat(3)).errors).toHaveLength(1);
});

const close = "\n"+String.fromCharCode(96).repeat(3);
const boxed = start+'root = Col([tile])\ntile = Card([Text("Фото и описание")], "outline")'+close;
const flat = start+'root = Col([Text("Card( здесь просто текст")])'+close;
it("blocks a nested Card in new replies and leaves historical rendering intact",()=>{
  expect(inspectPhoneOpenUIReply(boxed).errors).toContain("card-disabled");
  expect(inspectPhoneOpenUIReply(flat).errors).toEqual([]);
  expect(historyBlocksV1(boxed)).toMatchObject([{content:boxed}]);
});
it("waits for complete SDK blocks, suppresses new Card previews and keeps allowed designs",()=>{
  expect(mayPublishPhoneOpenUIPreview(flat.slice(0,-2))).toBe(false);
  expect(mayPublishPhoneOpenUIPreview(boxed)).toBe(false);
  expect(mayPublishPhoneOpenUIPreview(flat)).toBe(true);
  expect(mayPublishPhoneOpenUIPreview("Обычный ответ")).toBe(true);
  const safe=neutralizeBlockedPhoneCards("До\n"+boxed+"\nПосле");
  expect(safe).toBe("До\n"+boxed.replace("openui-swift","text")+"\nПосле");
  expect(neutralizeBlockedPhoneCards(flat)).toBe(flat);
});

it('accepts native MapKit markers and route inside the official OpenUI program',()=>{
 const good=inspectPhoneOpenUIReply(start+'root = Col([Map([{latitude:59.94,longitude:30.31,label:"Старт"}],[{latitude:59.94,longitude:30.31},{latitude:59.95,longitude:30.32}])])\n'+String.fromCharCode(96).repeat(3));
 expect(good.errors).toEqual([]);
});
it('does not accept marker coordinates or missing labels in the wrong shape',()=>{
 const bad=inspectPhoneOpenUIReply(start+'root = Col([Map([{latitude:"59.94",longitude:30.31}])])\n'+String.fromCharCode(96).repeat(3));
 expect(bad.errors).not.toEqual([]);
});

it('replaces rejected OpenUI with readable content and preserves neighboring blocks',()=>{
 const bad=start+'root = Col([Title("Факты", size: "xl"), Text("Меркурий."), Link("NASA", "https://science.nasa.gov/mercury/")])\n```';
 const original='Вступление\n\n'+bad+'\n\n'+source+'\n\n[ESA](https://www.esa.int/)';
 const fallback=phoneOpenUIFailedReply(original);
 expect(fallback).toContain('Вступление');
 expect(fallback).toContain('Меркурий.');
 expect(fallback).toContain('https://science.nasa.gov/mercury/');
 expect(fallback).toContain(source);
 expect(fallback).toContain('[ESA](https://www.esa.int/)');
 expect(phoneOpenUIFailedReply(original,'Переписанные факты.')).toContain('https://science.nasa.gov/mercury/');
 expect(fallback).not.toContain('size:');
 expect(inspectPhoneOpenUIReply(fallback).errors).toEqual([]);
});

it('uses recovered markdown once and suppresses unfinished OpenUI source',()=>{
 const original='Вступление\n\n'+start+'root = Col([Text("Обрыв")';
 const fallback=phoneOpenUIFailedReply(original,'Факты: [NASA](https://www.nasa.gov/)');
 expect(fallback).toBe('Вступление\n\nФакты: [NASA](https://www.nasa.gov/)');
 expect(phoneOpenUIFailedReply(start+'root =')).toBe('Не удалось показать OpenUI. Текст ответа восстановить не удалось.');
});

it('normalizes unambiguous title arguments and keeps literal text intact',()=>{
 const bad=start+'root = Col([Title("Факты", size: "xl"), Text("size: xl")])\n```';
 const fixed=start+'root = Col([Title("Факты", "xl"), Text("size: xl")])\n```';
 expect(normalizePhoneOpenUIReply(bad)).toBe(fixed);
 expect(inspectPhoneOpenUIReply(fixed).errors).toEqual([]);
 const ambiguous=bad.replace('size: "xl"','unknown: "xl"');
 expect(normalizePhoneOpenUIReply(ambiguous)).toBe(ambiguous);
 const stillWrong=bad.replace('Text("size: xl")','Unknown("size: xl")');
 expect(normalizePhoneOpenUIReply(stillWrong)).toBe(stillWrong);
});

it('uses a validated model repair in place of the bad widget and keeps its neighbors',()=>{
 const bad=start+'root = Col([Unknown("Ошибка")])\n```';
 const original='До\n\n'+bad+'\n\n'+source+'\n\n[ESA](https://www.esa.int/)';
 const repaired=source.replace('Привет','Исправлено');
 expect(phoneOpenUIFailedReply(original,repaired)).toBe(original.replace(bad,repaired));
 expect(phoneOpenUIFailedReply(original,bad)).toBe(original.replace(bad,''));
});

it('converts named table, chart and nested form arguments using Swift schema order',()=>{
 const fence=(program:string)=>start+program+'\n```';
 const cases=[
  ['root = Col([Table(rows: [[1]], columns: ["A"])])',
   'root = Col([Table(["A"], [[1]])])'],
  ['root = Col([Chart("line", series: ["value"], data: [{day: "Пн", value: 3}])])',
   'root = Col([Chart("line", [{day: "Пн", value: 3}], null, ["value"])])'],
  ['$name = ""\nroot = Col([Form(children: [Input(label: "Имя, (ID):", value: $name), Button(action: @ToAssistant("Имя", $name), label: "Отправить")])])',
   '$name = ""\nroot = Col([Form([Input($name, "Имя, (ID):"), Button("Отправить", @ToAssistant("Имя", $name))])])'],
 ];
 for(const [named,positional] of cases){
  expect(normalizePhoneOpenUIReply(fence(named))).toBe(fence(positional));
  expect(inspectPhoneOpenUIReply(fence(positional)).errors).toEqual([]);
 }
});

it('leaves invalid or ambiguous calls for model repair',()=>{
 const calls=[
  'Table(rows: [[1]], rows: [[2]], columns: ["A"])',
  'Table(rows: [[1]], ["A"])',
  'Table(rows: [[1]])',
  'Table(headers: ["A"], rows: [[1]])',
  'Chart(data: [], type: "imaginary")',
 ];
 for(const call of calls){
  const block=start+'root = Col(['+call+'])\n```';
  expect(normalizePhoneOpenUIReply(block)).toBe(block);
  expect(inspectPhoneOpenUIReply(block).errors.length).toBeGreaterThan(0);
 }
});
