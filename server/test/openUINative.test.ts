import {describe,it,expect} from 'vitest';
import {compileNativeOpenUI} from '../src/lib/openUINative.js';
import {compileOpenUI,retireLegacyOpenUIFences} from '../src/lib/openUI.js';
const program='$city = "Москва"\nroot = Col([Input($city,"Город"),Text($city)])';
describe('server evaluated native OpenUI',()=>{
 it('keeps canonical props and resolves state only on server',()=>{
  const r=compileNativeOpenUI('intelligent',program);
  expect(r.errors).toEqual([]);expect(r.widget?.type).toBe('openui');
  expect(r.widget?.root.slots.children[0].props.value).toBe('Москва');
  expect(r.widget?.root.slots.children[0].bindings.value).toBe('$city');
  expect(JSON.stringify(r.widget)).not.toContain('StateRef');
 });
 it('updates bound state and dependent text',()=>{
  const first=compileNativeOpenUI('intelligent',program);
  const node=first.widget!.root.slots.children[0];
  const next=compileNativeOpenUI('intelligent',program,first.state,{node_id:node.id,event:'change',value:'Казань'});
  expect(next.errors).toEqual([]);expect(next.widget!.root.slots.children[1].props.text).toBe('Казань');
 });
 it('runs Set actions on the server without shipping the action AST',()=>{
  const p='$n = 1\nroot = Col([Button("Ещё", @Set($n, $n+1)),Text($n)])';
  const r=compileNativeOpenUI('intelligent',p);expect(r.errors).toEqual([]);
  const next=compileNativeOpenUI('intelligent',p,r.state,{node_id:r.widget!.root.slots.children[0].id,event:'press'});
  expect(next.errors).toEqual([]);expect(next.state.$n).toBe(2);expect(JSON.stringify(next.widget)).not.toContain('valueAST');
 });
 it('gives two instances of one declaration different identities',()=>{
  const r=compileNativeOpenUI('intelligent','root = Col([a,a])\na = Input("", "Имя")');
  expect(r.errors).toEqual([]);const a=r.widget!.root.slots.children;
  expect(a[0].id).not.toBe(a[1].id);
 });
 it.each(['root = Col([Unknown("x")])','root = Col([Text("x")]','q = Query("delete",{})\nroot = Col([Text("x")])'])('rejects invalid/incomplete or unsupported programs',p=>{
  const r=compileNativeOpenUI('intelligent',p);expect(r.widget).toBeNull();expect(r.errors.length).toBeGreaterThan(0);
 });
 it('rejects unknown node and input value type',()=>{
  const r=compileNativeOpenUI('intelligent',program);
  expect(compileNativeOpenUI('intelligent',program,r.state,{node_id:'missing',event:'press'}).errors.length).toBeGreaterThan(0);
  expect(compileNativeOpenUI('intelligent',program,r.state,{node_id:r.widget!.root.slots.children[0].id,event:'change',value:{hack:true}}).errors.length).toBeGreaterThan(0);
 });
 it('opts in explicitly and leaves old static state prohibition intact',()=>{
  expect(compileOpenUI('// @library intelligent\n'+program).widgets[0]?.type).toBe('openui');
  expect(compileOpenUI(program).widgets).toEqual([]);
  const fence='```openui\n// @library intelligent\n'+program+'\n```';
  expect(retireLegacyOpenUIFences(fence)).toBe(fence.replace("openui","text")); // retired chat programs stay inspectable as code
 });
 it('evaluates the official library functions',()=>{
  const r=compileNativeOpenUI('intelligent','root = Col([Text(@Join(["A","B"], ", "))])');
  expect(r.errors).toEqual([]);expect(r.widget!.root.slots.children[0].props.text).toBe('A, B');
 });
 it('keeps unbound input drafts on server and validates a required form on press',()=>{
  const p='root = Col([Form([Input("", "Имя", null, null, {required:true}), Button("Отправить")])])';
  const a=compileNativeOpenUI('intelligent',p);expect(a.errors).toEqual([]);
  const fields=a.widget!.root.slots.children[0].slots.children;
  expect(compileNativeOpenUI('intelligent',p,a.state,{node_id:fields[1].id,event:'press'}).errors.length).toBeGreaterThan(0);
  const b=compileNativeOpenUI('intelligent',p,a.state,{node_id:fields[0].id,event:'change',value:'Владелец'});
  expect(b.errors).toEqual([]);expect(b.widget!.root.slots.children[0].slots.children[0].props.value).toBe('Владелец');
  expect(compileNativeOpenUI('intelligent',p,b.state,{node_id:fields[1].id,event:'press'}).errors).toEqual([]);
 });

 it('keeps state bindings in runtime Each templates',()=>{
  const p='$v = "A"\nroot = Col(@Each([1,2],"item",Input($v,"Имя")))';
  const a=compileNativeOpenUI('intelligent',p);expect(a.errors).toEqual([]);
  const b=compileNativeOpenUI('intelligent',p,a.state,{node_id:a.widget!.root.slots.children[0].id,event:'change',value:'B'});
  expect(b.errors).toEqual([]);expect(b.state.$v).toBe('B');expect(b.widget!.root.slots.children[1].props.value).toBe('B');
 });
 it('accepts native AppLess range arrays and rejects wrong element types',()=>{
  const p='$range = [20,80]\nroot = Slider("price","continuous",0,100,1,null,"Цена",null,$range)';
  const a=compileNativeOpenUI('appless',p);expect(a.errors).toEqual([]);
  const event={node_id:a.widget!.root.id,event:'change' as const,value:[30,70]};
  expect(compileNativeOpenUI('appless',p,a.state,event).state.$range).toEqual([30,70]);
  expect(compileNativeOpenUI('appless',p,a.state,{...event,value:["bad"]}).widget).toBeNull();
 });
 it('keeps submitted field values in a server prepared conversation message',()=>{
  const p='$name = "Владелец"\nroot = Form([Input($name,"Имя"),Button("Продолжить")])';
  const a=compileNativeOpenUI('intelligent',p);const b=compileNativeOpenUI('intelligent',p,a.state,{node_id:a.widget!.root.slots.children[1].id,event:'press'});
  expect(b.errors).toEqual([]);expect(b.effects[0].message).toContain('Владелец');
 });

});
