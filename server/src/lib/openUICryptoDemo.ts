import icons from "./openui/crypto-demo-icons.json" with {type:"json"};

// Illustrative relative returns, not quotes. Each series starts at zero over the same period.
const curves = [
  {ticker:"BTC", color:"#FFB052", values:[0,.8,-.4,1.9,1.1,3.8,2.7]},
  {ticker:"ETH", color:"#A7BBFF", values:[0,-.7,.6,-1.7,-.8,-2.5,-1.6]},
  {ticker:"SOL", color:"#65F1CA", values:[0,1.8,1.2,3.4,2.3,5.2,6.1]},
] as const;
const arg=(v:unknown)=>JSON.stringify(v);
const n=(x:number)=>Number(x.toFixed(2));
const y=(pct:number)=>n(128-pct*12);
const x=(idx:number)=>42+idx*34;
const pct=(value:number)=>((value>0?"+":"")+value.toFixed(1)).replace(".",",")+"%";
function smooth(values:readonly number[]):string {
  // Horizontal cubic handles stay inside the range of their neighbouring values.
  return values.slice(1).reduce((s,val,i)=>{
    const a=x(i),b=x(i+1),d=n((b-a)*.4);
    return s+" C "+[n(a+d),y(values[i]),n(b-d),y(val),b,y(val)].join(" ");
  },"M "+x(0)+" "+y(values[0]));
}
const caption=(label:string,px:number,py:number,size:number,color:string,anchor:string="start",weight:string="normal")=>
  "SvgText("+[label,px,py,size,color,anchor,weight].map(arg).join(",")+")";
function coin(ticker:(typeof curves)[number]["ticker"], color:string, values:readonly number[]){
  const end=values[values.length-1], base=y(end), geometry=icons[ticker].join(",");
  const mark="G(["+geometry+"],"+arg("translate(260 "+n(base-8)+") scale(0.5)")+")";
  return [
    "Path("+arg(smooth(values))+",\"none\","+arg(color)+",2.5)",
    "Circle("+x(values.length-1)+","+base+",3.5,"+arg(color)+",\"#10151D\",1.1)",
    "Line(250,"+base+",256,"+base+","+arg(color)+",1)",
    mark,
    caption(ticker,281,base+5,12,"#F1F4F8","start","semibold"),
    caption(pct(end),348,base+5,12,color,"end","semibold"),
  ];
}
export const openUICryptoDemoProgram=[
  'root = Col([title, plot, note], 7)',
  'title = Text("Динамика за 7 дней", "md", null, "semibold")',
  'note = Text("Демо-данные · изменение от первого дня, не рыночные котировки", "xs", "muted")',
  'plot = Svg([panel, grid, btcCurve, btcDot, btcLink, btcIcon, btcName, btcValue, ethCurve, ethDot, ethLink, ethIcon, ethName, ethValue, solCurve, solDot, solLink, solIcon, solName, solValue], "0 0 360 201", "Демонстрационная динамика BTC плюс 2,7%, ETH минус 1,6%, SOL плюс 6,1%")',
  'panel = Rect(0,0,360,201,"#10151D","#28313D",1,1,16)',
  'grid = G(['+[8,4,0,-4].flatMap(level=>[
    "Line(37,"+y(level)+",248,"+y(level)+","+arg(level===0?"#455366":"#27303D")+",1)",
    caption(level>0?"+"+level+"%":level+"%",30,y(level)+4,10,"#A7B3C4","end"),
  ]).concat([caption("ДЕНЬ 1",42,192,9,"#A7B3C4"),caption("ДЕНЬ 7",246,192,9,"#A7B3C4","end")]).join(",")+'])',
  ...curves.flatMap(c=>coin(c.ticker,c.color,c.values).map((component,i)=>
    c.ticker.toLowerCase()+["Curve","Dot","Link","Icon","Name","Value"][i]+" = "+component)),
].join("\n");
export const openUICryptoDemoMessage=["```openui","// @library intelligent",openUICryptoDemoProgram,"```"].join("\n");
