import f1 from './openui/f1-data.json' with {type:'json'};
import atlas from './openui/atlas-names.json' with {type:'json'};
// Presentation projections computed on the server, shared by live UI and the gallery.
import {formatValue,computeDelta,deltaTone} from './openui/format.js';
import type {NativeNode} from './openUINative.js';
const finite=(x:unknown):x is number=>typeof x==='number'&&Number.isFinite(x);
const list=(x:any):any[]=>Array.isArray(x)?x:[];
const label=(x:any)=>x==null?'':String(x);
const object=(x:any):x is Record<string,any>=>!!x&&typeof x==='object'&&!Array.isArray(x);
export function prepareNativeDisplay(node:NativeNode,library:string):void {
 const p=node.props,n=node.name;const points:any[]=[];
 const add=(x:any,y:any,series='',extra:any={})=>{if(finite(y))points.push({id:node.id+'/point/'+points.length,x:label(x),y,series,display:formatValue(y,p.format),...extra});};
 const series=(labels:any[],items:NativeNode[],fallback='line')=>{
  for(const item of items){let segment=0;list(item.props.values).forEach((value,i)=>{if(!finite(value)){segment++;return;}add(labels[i]??i,value,label(item.props.name??item.props.category),{mark:item.props.mark??fallback,segment:item.id+'/'+segment,low:item.props.lows?.[i],high:item.props.highs?.[i]});});}
 };
 if(n==='Chart'&&library==='intelligent'){
  const rows=list(p.data),keys=Object.keys(rows[0]??{});p.x??=keys.find(k=>typeof rows[0][k]==='string')??keys[0];
  p.series??=keys.filter(k=>k!==p.x&&rows.some(r=>finite(r[k])));
  rows.forEach((row,i)=>list(p.series).forEach(key=>add(row[p.x]??i,row[key],key,{numeric_x:finite(row[p.x])?row[p.x]:i,segment:key})));
 }
 if(library==='dashboard'){
  if(['Kpi','Stat','KeyValue','Goal'].includes(n)){
   p.display_value=formatValue(p.value,p.format);
   if(finite(p.value)&&finite(p.previous)){const delta=computeDelta(p.value,p.previous,p.format);if(delta){p.delta_text=delta.text;p.delta_tone=deltaTone(delta.direction,p.goodWhen);}}
   if(n==='Goal'){p.ratio=finite(p.target)&&p.target!==0?Number(p.value)/p.target:0;p.display_target=formatValue(p.target,p.format);}
   for(const child of node.slots.chart??[]){child.props.value=p.value;child.props.format=p.format;if(child.name==='Progress')child.props.ratio=child.props.target!==0?Number(p.value)/child.props.target:0;}
  }
  if(n==='TimeSeries'||n==='Bars'){p.type=n==='Bars'?'bar':p.type??'line';series(list(p.labels),node.slots.series??[],p.type);}
  if(n==='Trend'){p.type='line';p.height=48;list(p.values).forEach((y,i)=>add(i,y,'',{segment:'trend'}));}
  if(n==='SmallMultiples'){
   for(const child of node.slots.series??[]){const c:any={...child,props:{...child.props,type:p.type??'line',format:p.format,labels:p.labels},slots:{series:[child]}};prepareNativeDisplay({...c,name:'TimeSeries'},library);child.props.chart_points=c.props.chart_points;child.props.type=c.props.type;}
  }
  if(['Donut','SegmentedBar','Split','Treemap','Waterfall','Funnel','Leaderboard','Goal'].includes(n)){
   const values=list(p.values),labels=list(p.labels);let cumulative=0,angle=0;const max=Math.max(0,...values.filter(finite));
   values.forEach((value,i)=>{
    const extra:any={};if(n==='Waterfall'&&finite(value)){extra.low=cumulative;cumulative+=value;extra.high=cumulative;}
    if(finite(value)){extra.angle_start=angle;angle+=Math.max(value,0);extra.angle_end=angle;extra.ratio=max?Math.max(value,0)/max:0;extra.next_ratio=max?Math.max(Number(values[i+1]??value),0)/max:0;}
    add(labels[i]??i,value,'',extra);
   });
   if(n==='Donut')p.type='donut';else if(n==='Waterfall')p.type='waterfall';else p.type='bar';
   if(n==='Leaderboard')p.orientation='horizontal';
  }
  if(n==='Dumbbell')list(p.labels).forEach((x,i)=>add(x,p.after?.[i],p.afterLabel??'After',{low:p.before?.[i],high:p.after?.[i],display_before:formatValue(p.before?.[i],p.format)}));
  if(n==='Intervals')list(p.labels).forEach((x,i)=>add(x,p.estimates?.[i],'',{low:p.lows?.[i],high:p.highs?.[i]}));
  if(n==='Distribution')list(p.labels).forEach((x,i)=>add(x,p.medians?.[i],'',{low:p.mins?.[i],high:p.maxes?.[i],q1:p.q1s?.[i],q3:p.q3s?.[i]}));
  if(n==='Scatter')list(p.labels).forEach((x,i)=>add(x,p.ys?.[i],p.groups?.[i]??'',{numeric_x:p.xs?.[i],size:p.sizes?.[i]}));
  if(['Dumbbell','Intervals','Distribution'].includes(n)){p.type=n==='Distribution'?'distribution':'interval';p.orientation='horizontal';}
  if(n==='Scatter')p.type='scatter';
  if(n==='Heatmap'||n==='Cohorts'||n==='StatusTimeline'){
   const rows=list(n==='Cohorts'?p.cohorts:p.rows??p.labels),columns=list(p.columns??p.periods),values=list(p.values??p.states);
   const magnitude=Math.max(0,...values.filter(finite).map(Math.abs));
   p.grid_columns=columns;p.grid_rows=rows;
   p.grid_cells=rows.flatMap((row,r)=>columns.map((col,c)=>{const index=r*columns.length+c;let value=values[index]??null;
    if(n==='Cohorts'&&p.view==='people'&&finite(value)&&finite(p.sizes?.[r]))value=Math.round(value*p.sizes[r]);
    const rowValues=values.slice(r*columns.length,(r+1)*columns.length).filter(finite);const total=rowValues.reduce((a,b)=>a+b,0);
    if(n==='Heatmap'&&p.view==='row'&&finite(value))value=total?value/total:0;
    return {id:node.id+'/cell/'+index,row:label(row),column:label(col),value,intensity:n==='StatusTimeline'?1:finite(value)&&magnitude?Math.abs(value)/magnitude:0.08,tone:n==='StatusTimeline'?label(value):finite(value)&&value<Number(p.midpoint??0)?'danger':'info',display:n==='StatusTimeline'?label(value):formatValue(value,n==='Cohorts'&&p.view!=='people'?'ratio':p.format)};
   }));
  }
  if(n==='Table'){
   const columns=node.slots.columns??[],count=Math.max(0,...columns.map(c=>list(c.props.values).length));
   let rows=Array.from({length:count},(_,r)=>({id:node.id+'/row/'+r,cells:columns.map(c=>({id:c.id+'/cell/'+r,kind:c.props.kind??'text',value:c.props.values?.[r]??null,display:formatValue(c.props.values?.[r],c.props.format),ratio:finite(c.props.values?.[r])?Math.abs(c.props.values[r])/Math.max(1,...list(c.props.values).filter(finite).map(Math.abs)):0,format:c.props.format,tones:c.props.tones??{}}))}));
   const search=label(p.search).toLocaleLowerCase();if(search)rows=rows.filter(r=>r.cells.some(c=>label(c.display).toLocaleLowerCase().includes(search)));
   const size=Math.max(1,Math.min(Number(p.pageSize??20),100)),pages=Math.max(1,Math.ceil(rows.length/size)),page=Math.min(Math.max(Math.trunc(Number(p.page??0)),0),pages-1);
   p.table_count=rows.length;p.table_pages=pages;p.table_page=page;p.table_rows=rows.slice(page*size,(page+1)*size);
   if(p.totals)p.table_totals=columns.map(c=>{
    const values=list(c.props.values).filter(finite);const total=c.props.total==='average'?(values.length?values.reduce((a,b)=>a+b,0)/values.length:null):c.props.total==='sum'?values.reduce((a,b)=>a+b,0):null;
    return formatValue(total,c.props.format);
   });
  }

  if(n==='SegmentedBar'||n==='Split'){
   const values=list(p.values),total=values.filter(finite).reduce((a,b)=>a+Math.max(b,0),0),palette=['blue','green','purple','orange','pink'];
   p.segments=values.map((value,i)=>({label:p.labels?.[i]??i,ratio:finite(value)&&total?Math.max(value,0)/total:0,display:formatValue(value,p.format),color:palette[i%palette.length]}));
  }
  if(n==='Treemap'){
   const total=list(p.values).filter(finite).reduce((a,b)=>a+Math.max(b,0),0),palette=['blue','green','purple','orange','pink'];
   let items=list(p.values).map((value,i)=>({label:p.labels?.[i]??i,area:finite(value)&&total?Math.max(value,0)/total:0,color:palette[(p.groups?list(p.groups).indexOf(p.groups[i]):i)%palette.length]})).filter(x=>x.area>0).sort((a,b)=>b.area-a.area);
   const rects:any[]=[];let x=0,y=0,width=1,height=1;
   const worst=(row:typeof items,side:number)=>{const a=row.map(x=>x.area),sum=a.reduce((a,b)=>a+b,0);return Math.max(side*side*Math.max(...a)/(sum*sum),sum*sum/(side*side*Math.min(...a)));};
   while(items.length&&width>0&&height>0){const side=Math.min(width,height),row=[items.shift()!];while(items.length&&worst([...row,items[0]],side)<=worst(row,side))row.push(items.shift()!);const area=row.reduce((a,b)=>a+b.area,0);
    if(width>=height){const w=area/height;let dy=y;for(const item of row){const h=item.area/w;rects.push({...item,x,y:dy,width:w,height:h});dy+=h;}x+=w;width-=w;}
    else{const h=area/width;let dx=x;for(const item of row){const w=item.area/h;rects.push({...item,x:dx,y,width:w,height:h});dx+=w;}y+=h;height-=h;}
   }
   p.treemap_rects=rects;
  }
  if(n==='GeoMap'){
   const region=p.region as 'world'|'us',aliases=atlas.aliases[region] as Record<string,string>,names=new Set(atlas.names[region]),max=Math.max(0,...list(p.values).filter(finite).map(Math.abs));
   const normalize=(s:string)=>s.toLowerCase().replace(/[^a-z]/g,'');p.unmatched_labels=[];
   p.map_regions=list(p.labels).flatMap((text,i)=>{const name=aliases[normalize(label(text))]??label(text);if(!names.has(name)){p.unmatched_labels.push(text);return [];}return [{id:node.id+'/'+i,name,label:text,value:p.values?.[i],display:formatValue(p.values?.[i],p.format),intensity:finite(p.values?.[i])&&max?Math.abs(p.values[i])/max:0}];});
  }
  if(n==='PointMap')p.map_points=list(p.labels).map((text,i)=>({id:node.id+'/'+i,label:text,lat:p.lats?.[i],lng:p.lons?.[i],value:p.values?.[i],display:formatValue(p.values?.[i],p.format)})).filter(x=>finite(x.lat)&&finite(x.lng));
  if(n==='Flow'){
   const from=list(p.from),to=list(p.to),values=list(p.values);const names=[...new Set([...from,...to].map(label))];
   const edges=from.map((source,i)=>({source:label(source),target:label(to[i]),value:values[i]})).filter(e=>finite(e.value)&&e.value>0);
   const levels=new Map(names.map(name=>[name,0]));for(let pass=0;pass<names.length;pass++){let changed=false;for(const e of edges){const level=(levels.get(e.source)??0)+1;if((levels.get(e.target)??0)<level){levels.set(e.target,level);changed=true;}}if(!changed)break;if(pass===names.length-1)throw Error('Flow: циклический граф');}
   const maxLevel=Math.max(1,...levels.values());const nodes=names.map(name=>({id:name,label:name,level:levels.get(name)??0,value:Math.max(edges.filter(e=>e.source===name).reduce((a,e)=>a+e.value,0),edges.filter(e=>e.target===name).reduce((a,e)=>a+e.value,0)),x:0,y:0,height:0}));
   for(let level=0;level<=maxLevel;level++){const group=nodes.filter(n=>n.level===level),total=group.reduce((a,n)=>a+n.value,0);let y=0;for(const n of group){n.x=n.level/maxLevel*.92;n.y=y;n.height=total?n.value/total*.8:0;y+=n.height+.02;}}
   p.flow_nodes=nodes;p.flow_edges=edges.map((e,i)=>({id:node.id+'/edge/'+i,...e}));
  }
 }
 if(library==='appless'){
  if(['BarChart','HorizontalBarChart','LineChart','AreaChart','PieChart'].includes(n)){
   p.type=n==='PieChart'?'pie':n==='AreaChart'?'area':n==='LineChart'?'line':'bar';if(n==='HorizontalBarChart')p.orientation='horizontal';
   const childSeries=node.slots.series??[];series(list(p.labels??p.xAxis),childSeries,p.type);
   if(!childSeries.length){const rows=list(p.data);rows.forEach((row,i)=>add(row.label??row.name??i,row.value??row.y,''));}
  }
 }
 if(library==='f1'&&['GapChart','RaceTrace','LapTimes','RankedBars','HeadToHeadBars','StintBar','ChampionshipProgress','Sparkline'].includes(n)){
  p.type=n==='RankedBars'||n==='HeadToHeadBars'||n==='StintBar'?'bar':'line';const data=list(p.data);
  if(n==='Sparkline')data.forEach((y,i)=>add(p.labels?.[i]??i,y,p.driver??'',{segment:p.driver??''}));
  else if(n!=='Sparkline'&&data.some(row=>object(row)&&Array.isArray(row.values))){
   // Официальная форма data из каталога f1: [{label, values:[a,b], better}].
   const drivers=list(p.drivers).map(label);
   data.forEach(row=>{
    const at=row?.label??row?.name??'';
    list(row?.values).forEach((value,k)=>{if(finite(value))add(at,value,drivers[k]??String(k),{segment:drivers[k]??String(k),better:row?.better??null});});
   });
  }
  else if(n!=='Sparkline'&&data.some(row=>object(row)&&Object.keys(row).some(k=>!['lap','round','race','circuit','code','stint','compound','lapStart','lapEnd','laps','value','label','display'].includes(k)&&finite(row[k])))){
   // Широкие строки инструментов демо: {lap|round, CODE: значение, CODE_note}.
   const notes=new Set(data.flatMap(row=>Object.keys(row).filter(k=>k.endsWith('_note'))));
   const codes=[...new Set(data.flatMap(row=>Object.keys(row).filter(k=>k!=='lap'&&k!=='round'&&k!=='race'&&k!=='circuit'&&!notes.has(k)&&data.some(r=>finite(r[k])))))];
   data.forEach(row=>{const x=row.lap??row.round??'';for(const code of codes){const value=row[code];if(finite(value))add(x,value,code,{segment:code,note:row[code+'_note']??null});}});
  }
  else data.forEach((row,i)=>{const driver=row.code??row.driver??row.driver_number??'';const x=row.lap_number??row.round??row.date??row.label??i;const y=row.value??row.gap_to_leader??row.lap_duration??row.points??row.gap??null;add(x,y,label(driver),{segment:label(driver)});});
  if(n==='StintBar')data.forEach(row=>{const laps=finite(row.laps)?row.laps:finite(row.lapEnd)&&finite(row.lapStart)?row.lapEnd-row.lapStart+1:null;if(finite(laps))add(label(row.code),laps,label(row.compound??''),{segment:label(row.code),stint_lap_start:row.lapStart??null,stint_lap_end:row.lapEnd??null,compound:row.compound??null});});
  if(!data.length)p.provider_error='Нет готовых данных; провайдер OpenF1 не подключён';
 }

 if(library==='f1'){
  const fold=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]/g,'');
  const q=fold(label(p.driver??''));const driver=f1.drivers.find(d=>String(d.number)===q)||f1.drivers.find(d=>fold(d.acronym)===q)||f1.drivers.find(d=>fold(d.lastName)===q||fold(d.fullName)===q);
  if(driver){p.driver_name=driver.fullName;p.driver_number=driver.number;p.driver_acronym=driver.acronym;p.team_name=driver.team;p.team_colour=driver.teamColour;p.asset_url=driver.headshotUrl;}
  if(p.team){const aliases:Record<string,string>={redbull:'Red Bull Racing',haas:'Haas F1 Team',rb:'Racing Bulls',vcarb:'Racing Bulls',sauber:'Audi',kicksauber:'Audi'};const key=fold(label(p.team));const team=Object.keys(f1.teams).find(t=>fold(t)===key)??aliases[key];
   if(team){p.team_name=team;p.team_colour=(f1.teams as Record<string,string>)[team];if(n==='TeamLogo'){const slug=team.toLowerCase().replace(/[^a-z0-9]/g,'');p.asset_url=`https://media.formula1.com/image/upload/f_png/v1740000001/common/f1/2026/${slug}/2026${slug}logo.svg`;}}
  }
  if(n==='CountryFlag'){const code=label(p.country).toUpperCase();if(/^[A-Z]{2}$/.test(code))p.country_flag=String.fromCodePoint(...[...code].map(c=>127397+c.charCodeAt(0)));}
  if(n==='CircuitMap'){
   const q=fold(label(p.circuit).replace(/grand prix|\bgp\b/gi,''));const circuit=f1.circuits.find(c=>c.id===p.circuit)||f1.circuits.find(c=>[c.location,c.grandPrix.replace(/ Grand Prix$/,''),c.name].some(v=>fold(v)===q))||(q.length>2?f1.circuits.find(c=>[c.location,c.grandPrix,c.name].some(v=>fold(v).includes(q))):undefined);
   if(circuit){const xy=circuit.coordinates;const xs=xy.map(c=>c[0]),ys=xy.map(c=>c[1]),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);p.circuit_name=circuit.name;p.track_points=xy.map(c=>[.05+(c[0]-minX)/Math.max(maxX-minX,.000001)*.9,.05+(maxY-c[1])/Math.max(maxY-minY,.000001)*.9]);}
  }
  if(n==='LineChart'||n==='BarChart'){p.type=n==='BarChart'?'bar':'line';p.stacked=p.variant==='stacked';p.curve=p.variant==='natural'?'smooth':p.variant==='step'?'step':'linear';series(list(p.labels),node.slots.series??[],p.type);}
 }
 if(library==='hntimes'&&n==='ThreadMap'){
  const comments=list(p.comments),maxDepth=Math.max(1,...comments.map(c=>Number(c.depth)||0)),maxHours=Math.max(1,...comments.map(c=>Number(c.hours)||0));p.thread_nodes=comments.map((c,i)=>({...c,x:.03+(Number(c.hours)||0)/maxHours*.94,y:.05+(Number(c.depth)||0)/maxDepth*.9}));
 }
 if(points.length){
  if(points.length>2000)throw Error('OpenUI: слишком много точек графика');
  p.chart_points=points;
 }
}
