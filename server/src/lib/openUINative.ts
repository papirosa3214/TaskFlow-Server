import {prepareNativeDisplay} from './openUIDisplay.js';
// UI evaluation only. Never invokes a tool, mutation, network provider or model.
import {createHash} from 'node:crypto';
import {chatBlocksCached} from './chatBlocks.js';
import {validate,parseRules,parseStructuredRules,createParser,createStore,evaluate,evaluateRoot,isElementNode,type ElementNode,type ASTNode,type EvaluationContext} from '@openuidev/lang-core';
import {nativeCatalog,nativeFunctions} from './openUICatalog.js';
export interface NativeNode {id:string;name:string;props:Record<string,any>;slots:Record<string,NativeNode[]>;bindings:Record<string,string>;events:string[]}
export interface NativeWidget {type:'openui';version:1;library:string;source_id:string;revision:number;root:NativeNode;program?:string}
export interface NativeEvent {node_id:string;event:'change'|'press';field?:string;value?:unknown}
export interface NativeCompilation {widget:NativeWidget|null;state:Record<string,unknown>;effects:Array<{type:string;[key:string]:unknown}>;errors:string[]}
const INPUTS=new Set(['Input','TextArea','Select','SegmentedControl','Slider','Checkbox','RadioGroup','DatePicker','Timer','Toggle','ChipFilter','SelectFilter','MultiSelectFilter','CompareToggle','PeriodPicker','DateRangeFilter','Map']);
const PRESSES=new Set(['Button','IconButton','Pressable','ListItem','FollowUpItem','SpotlightItem','Option','Pick']);
const own=(o:object,k:string)=>Object.prototype.hasOwnProperty.call(o,k);
const obj=(x:unknown):x is Record<string,any>=>!!x&&typeof x==='object'&&!Array.isArray(x);
export function nativeSourceID(library:string,program:string){return createHash('sha256').update(library+'\0'+program).digest('hex');}
export function nativeProgram(source:string):{library:string;program:string}|null {
 // Библиотека может содержать цифры: `f1`. Без них `// @library f1` не
 // распознавался, и блок уходил в старый путь «Lang → JSON TaskFlow».
 const match=/^\s*\/\/\s*@library\s+([a-z0-9-]+)[ \t]*\r?\n/.exec(source);
 return match?{library:match[1],program:source.slice(match[0].length)}:null;
}
export function compileNativeOpenUI(library:string,program:string,persisted:Record<string,unknown>={},event?:NativeEvent):NativeCompilation {
 const errors:string[]=[];const effects:NativeCompilation['effects']=[];let state:Record<string,unknown>={};
 try {
  if(typeof program!=='string'||program.length>48000)throw Error('OpenUI: программа слишком большая');
  if(JSON.stringify(persisted).length>100000)throw Error('OpenUI: состояние слишком большое');
  const catalog=nativeCatalog(library);const parser=createParser(catalog.schema,catalog.root);const parsed=parser.parse(program);
  errors.push(...parsed.meta.errors.filter(e=>e.severity!=='warning').map(e=>e.message));
  if(parsed.meta.incomplete||parsed.meta.unresolved.length)errors.push('OpenUI: незавершённая программа');
  if(parsed.queryStatements.length||parsed.mutationStatements.length)errors.push('OpenUI: Query/Mutation provider unsupported');
  if(!parsed.root&&!parsed.rootExpression)errors.push('OpenUI: нет root');
  if(errors.length)return {widget:null,state:{},effects:[],errors};
  const defaults=parsed.stateDeclarations;const store=createStore();
  const accepted=Object.fromEntries(Object.entries(persisted).filter(([k])=>own(defaults,k)));
  store.initialize(defaults,accepted);
  const ctx:EvaluationContext={getState:n=>store.get(n),resolveRef:()=>null,functions:nativeFunctions,reportError:e=>errors.push(e)};
  const evalCtx={ctx,library:{components:{}} as any,store};
  const raw=new Map<string,ElementNode>();
  function collect(value:unknown,depth=0){if(depth>32)throw Error('OpenUI: слишком глубокое дерево');if(isElementNode(value)){if(value.componentId)raw.set(value.componentId,value);Object.values(value.props).forEach(v=>collect(v,depth+1));}else if(Array.isArray(value))value.forEach(v=>collect(v,depth+1));else if(obj(value))Object.values(value).forEach(v=>collect(v,depth+1));}
  function collectAST(value:unknown,depth=0){
   if(depth>40)throw Error('OpenUI: слишком глубокое выражение');
   if(Array.isArray(value)){value.forEach(v=>collectAST(v,depth+1));return;}
   if(obj(value)){if(value.k==='Comp'&&value.componentId&&value.mappedProps)raw.set(value.componentId,{type:'element',typeName:value.name,componentId:value.componentId,props:value.mappedProps,partial:false} as ElementNode);Object.values(value).forEach(v=>collectAST(v,depth+1));}
  }
  collect(parsed.root);collectAST(parsed.root);collectAST(parsed.rootExpression);
  const nodes=new Map<string,{node:NativeNode;source:ElementNode}>();let count=0;
  function serialize(el:ElementNode,path:string,depth=0):NativeNode {
   if(depth>24||++count>500)throw Error('OpenUI: слишком сложное дерево');
   if(el.partial||!catalog.components[el.typeName])throw Error('OpenUI: неизвестный или незавершённый компонент');
   const node:NativeNode={id:path+':'+(el.componentId??el.typeName),name:el.typeName,props:{},slots:{},bindings:{},events:[]};
   const source=raw.get(el.componentId??'')??el;
   function value(v:any,key:string):any {
    if(isElementNode(v)){const child=serialize(v,path+'/'+key,depth+1);return {node:child};}
    if(Array.isArray(v))return v.map((x,i)=>value(x,key+'/'+i));
    if(obj(v)){
     if(typeof v.k==='string')throw Error('OpenUI: невычисленное выражение');
     if(Array.isArray(v.steps))return undefined; // server-owned action plan
     return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,value(x,key+'/'+k)]));
    }
    if(typeof v==='number'&&!Number.isFinite(v))throw Error('OpenUI: неконечное число');
    return v;
   }
   for(const [key,v]of Object.entries(el.props)){
    if(key==='action')continue;
    if(isElementNode(v)){node.slots[key]=[serialize(v,path+'/'+key,depth+1)];continue;}
    if(Array.isArray(v)&&v.some(isElementNode)){
     node.slots[key]=v.map((child,i)=>isElementNode(child)?serialize(child,path+'/'+key+'/'+i,depth+1):({id:path+'/'+key+'/'+i,name:'Text',props:{text:typeof child==='object'?JSON.stringify(child):String(child??'')},slots:{},bindings:{},events:[]}));
    }else node.props[key]=value(v,key);
   }
   if(INPUTS.has(node.name)){
    for(const key of ['value','checked','on','seconds','selected']){
     const binding=source.props[key];if(obj(binding)&&binding.k==='StateRef'&&own(defaults,binding.n))node.bindings[key]=binding.n;
    }
    if(!Object.keys(node.bindings).length){
     const key=node.name==='Checkbox'?'checked':node.name==='Toggle'?'on':node.name==='Timer'?'seconds':node.name==='Map'?'selected':'value';
     const target='_field:'+node.id+':'+key;
     const initial=node.props[key]??node.props.defaultValue??(key==='checked'||key==='on'?false:node.name==='Slider'?Number(node.props.min??0):'');
     defaults[target]=initial;
     if(store.get(target)===undefined)store.set(target,own(persisted,target)?persisted[target]:initial);
     node.bindings[key]=target;
    }
    for(const [key,target]of Object.entries(node.bindings))node.props[key]=store.get(target)??node.props[key]??null;
    node.events.push('change');
   }
   if(library==='dashboard'&&['Table','Heatmap','Cohorts'].includes(node.name)){
    for(const [key,initial]of Object.entries(node.name==='Table'?{search:typeof node.props.search==='string'?node.props.search:'',page:0}:{view:node.props.view??(node.name==='Cohorts'?'percent':'count')})){
     const target='_field:'+node.id+':'+key;defaults[target]=initial;
     if(store.get(target)===undefined)store.set(target,own(persisted,target)?persisted[target]:initial);
     node.props[key]=store.get(target);node.bindings[key]=target;
    }
    node.events.push('change');
   }
   prepareNativeDisplay(node,library);
   if(PRESSES.has(node.name))node.events.push('press');
   if(['Text','Markdown'].includes(node.name)&&typeof node.props.text==='string')node.props.text_blocks=chatBlocksCached(node.props.text);
   nodes.set(node.id,{node,source:el});return node;
  }
  function render(){count=0;nodes.clear();const root=evaluateRoot(parsed,evalCtx);if(!root)throw Error('OpenUI: root не является компонентом');return serialize(root,'root');}
  let root=render();
  if(event){
   const entry=nodes.get(event.node_id);if(!entry||!entry.node.events.includes(event.event)||entry.node.props.disabled===true)throw Error('OpenUI: событие недоступно');
   if(event.event==='change'){
    const field=event.field??Object.keys(entry.node.bindings)[0];const target=entry.node.bindings[field];if(!target)throw Error('OpenUI: поле не связано');
    const prior=store.get(target);const next=event.value;
    if(next!==null){
     const type=Array.isArray(prior)?(prior.length?typeof prior[0]:entry.node.name==='Slider'?'number':'string'):prior===null?(entry.node.name==='Slider'||entry.node.props.type==='number'?'number':'string'):typeof prior;
     if(Array.isArray(prior)?(!Array.isArray(next)||next.length>100||next.some(v=>typeof v!==type||(typeof v==='number'&&!Number.isFinite(v)))):typeof next!==type||typeof next==='object')throw Error('OpenUI: неверный тип поля');
    }
    if(typeof next==='number'&&!Number.isFinite(next))throw Error('OpenUI: неверное число');
    if(entry.node.name==='Slider'&&[next].flat().some(n=>typeof n!=='number'||n<Number(entry.node.props.min)||n>Number(entry.node.props.max)))throw Error('OpenUI: значение за пределами диапазона');
    store.set(target,next);
   }else{
    const forms=[...nodes.values()].filter(e=>e.node.name==='Form'&&event.node_id.startsWith(e.node.id.split(':')[0]+'/'));
    for(const form of forms){
     const prefix=form.node.id.split(':')[0]+'/';
     for(const {node:field}of nodes.values()){
      if(!field.id.startsWith(prefix)||!INPUTS.has(field.name))continue;
      const key=Object.keys(field.bindings)[0];const rules=typeof field.props.rules==='string'?parseRules(field.props.rules):parseStructuredRules(field.props.rules);
      const error=validate(field.props[key],rules);if(error)throw Error((field.props.label??field.props.name??field.name)+': '+error);
     }
    }
    const plan=entry.source.props.action as any;
    if(plan&&Array.isArray(plan.steps)){
     for(const step of plan.steps){
      if(step.type==='set'){if(!own(defaults,step.target))throw Error('OpenUI: неизвестная переменная');store.set(step.target,evaluate(step.valueAST as ASTNode,ctx));}
      else if(step.type==='reset'){for(const k of step.targets){if(!own(defaults,k))throw Error('OpenUI: неизвестная переменная');store.set(k,defaults[k]);}}
      else if(step.type==='continue_conversation')effects.push({type:step.type,message:String(step.message??''),context:step.context??null});
      else if(step.type==='open_url'){const url=new URL(step.url);if(!['http:','https:'].includes(url.protocol))throw Error('OpenUI: ссылка недоступна');effects.push({type:'open_url',url:url.href});}
      else if(step.type==='custom_action'&&step.name==='CopyToClipboard')effects.push({type:'copy',text:String(step.params.text??'')});
      else throw Error('OpenUI: action provider unsupported');
     }
    }else if(!plan)effects.push({type:'continue_conversation',message:String(entry.node.props.label??entry.node.props.title??entry.node.props.text??''),context:store.getSnapshot()});
    else throw Error('OpenUI: неизвестное действие');
   }
   root=render();
  }
  state=store.getSnapshot();store.dispose();
  for(const effect of effects)if(effect.type==='continue_conversation'&&effect.context){
   const context=JSON.stringify(effect.context);if(context.length>20000)throw Error('OpenUI: слишком большой контекст действия');
   effect.message=String(effect.message??'')+'\n\nДанные формы OpenUI:\n'+context;
  }
  if(errors.length)return {widget:null,state:{},effects:[],errors};
  const widget:NativeWidget={type:'openui',version:1,library,source_id:nativeSourceID(library,program),revision:0,root};
  if(JSON.stringify(widget,(_k,v)=>{if(typeof v==='number'&&!Number.isFinite(v))throw Error('OpenUI: неконечное число в отображении');return v;}).length>250000)throw Error('OpenUI: дерево слишком большое');
  return {widget,state,effects,errors};
 }catch(e){return {widget:null,state:{},effects:[],errors:[...errors,e instanceof Error?e.message:String(e)]};}
}
