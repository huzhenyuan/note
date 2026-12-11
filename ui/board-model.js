import {uid,esc} from "./common.js";
export const linear=element=>["arrow","line","freedraw"].includes(element.type);
export const visible=scene=>scene.elements.filter(el=>!el.isDeleted);
export const byId=(scene,id)=>scene.elements.find(el=>el.id===id&&!el.isDeleted);
export const selectable=scene=>visible(scene).filter(el=>!(el.type==="text"&&el.containerId));
export const width=el=>Math.max(1,Math.abs(Number(el.width)||0));
export const height=el=>Math.max(1,Math.abs(Number(el.height)||0));
export const center=el=>({x:el.x+el.width/2,y:el.y+el.height/2});
export const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
export const boxOf=(a,b)=>({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)});
const point=(x,y)=>({x,y});

export const icons=[
  ["select","↖","选择","V / 1"],["rectangle","□","矩形","R / 2"],["diamond","◇","菱形","D / 3"],["ellipse","○","椭圆","O / 4"],
  ["arrow","→","箭头","A / 5"],["line","╱","线条","L / 6"],["freedraw","✎","自由书写","P / 7"],["text","T","文字","T / 8"],
  ["image","▧","插入图像","9"],["eraser","▱","橡皮","E / 0"],["hand","✥","抓手","H / 空格"],["frame","⛶","画框","F"],["stickynote","▤","便签","N"]
];

export function rotate(p,around,angle) {
  if(!angle)return p;
  const dx=p.x-around.x,dy=p.y-around.y,sin=Math.sin(angle),cos=Math.cos(angle);
  return point(around.x+dx*cos-dy*sin,around.y+dx*sin+dy*cos);
}

export function bounds(element,scene){
  const shape=scene?project(element,scene):element;
  const pos=center(shape);
  const corners=linear(shape)?(shape.points||[[0,0],[shape.width||0,shape.height||0]]).map(([x,y])=>point(shape.x+x,shape.y+y)):
    [point(shape.x,shape.y),point(shape.x+shape.width,shape.y),point(shape.x+shape.width,shape.y+shape.height),point(shape.x,shape.y+shape.height)];
  const points=corners.map(p=>rotate(p,pos,shape.angle));
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y);
  return boxOf(point(Math.min(...xs),Math.min(...ys)),point(Math.max(...xs),Math.max(...ys)));
}

export function unionBounds(elements,scene){
  if(!elements.length)return null;
  const boxes=elements.map(el=>bounds(el,scene));
  return boxOf(point(Math.min(...boxes.map(box=>box.x)),Math.min(...boxes.map(box=>box.y))),
    point(Math.max(...boxes.map(box=>box.x+box.width)),Math.max(...boxes.map(box=>box.y+box.height))));
}

function distanceToSegment(p,a,b){
  const dx=b.x-a.x,dy=b.y-a.y, len=dx*dx+dy*dy;
  const t=len?Math.min(1,Math.max(0,((p.x-a.x)*dx+(p.y-a.y)*dy)/len)):0;
  return distance(p,point(a.x+t*dx,a.y+t*dy));
}

export function hitElement(element,world,tolerance,scene){
  const el=scene?project(element,scene):element;
  const p=rotate(world,center(el),-el.angle);
  if(linear(el)){
    const pts=(el.points||[[0,0],[el.width,el.height]]).map(([x,y])=>point(el.x+x,el.y+y));
    return pts.some((a,index)=>index>0&&distanceToSegment(p,pts[index-1],a)<=tolerance+(el.strokeWidth||1)/2);
  }
  const w=width(el),h=height(el);
  const dx=Math.abs(p.x-el.x-w/2),dy=Math.abs(p.y-el.y-h/2);
  if(dx>w/2+tolerance||dy>h/2+tolerance)return false;
  if(el.type==="ellipse")return (dx/(w/2+tolerance))**2+(dy/(h/2+tolerance))**2<=1;
  if(el.type==="diamond")return dx/(w/2+tolerance)+dy/(h/2+tolerance)<=1;
  if(el.type==="frame"||el.type==="magicframe")return dx>=w/2-tolerance||dy>=h/2-tolerance;
  return true;
}

const candidates=new Set(["rectangle","diamond","ellipse","image","stickynote","text"]);
export function nearestBinding(scene,point,tolerance,omit){
  const target=[...selectable(scene)].reverse().find(el=>el.id!==omit&&candidates.has(el.type)&&hitElement(el,point,tolerance,scene));
  if(!target)return null;
  const middle=center(target);
  const local=rotate(point,middle,-target.angle);
  const dx=local.x-middle.x,dy=local.y-middle.y;
  const halfW=width(target)/2,halfH=height(target)/2;
  let t;
  if(target.type==="ellipse")t=1/Math.max(.001,Math.hypot(dx/halfW,dy/halfH));
  else if(target.type==="diamond")t=1/Math.max(.001,Math.abs(dx)/halfW+Math.abs(dy)/halfH);
  else t=1/Math.max(.001,Math.abs(dx)/halfW,Math.abs(dy)/halfH);
  const anchor=dx===0&&dy===0?[1,.5]:[.5+dx*t/(halfW*2),.5+dy*t/(halfH*2)];
  return {elementId:target.id,fixedPoint:anchor,mode:"orbit"};
}

function bindingPoint(binding,scene,other){
  const target=byId(scene,binding?.elementId);
  if(!target)return null;
  const fallback=(other?.x??target.x)>=target.x+target.width/2?[1,.5]:[0,.5];
  const [x,y]=Array.isArray(binding.fixedPoint)&&binding.fixedPoint.length===2?binding.fixedPoint:fallback;
  return rotate(point(target.x+target.width*x,target.y+target.height*y),center(target),target.angle);
}

export function project(element,scene){
  if(element.type==="text"&&element.containerId){
    const container=byId(scene,element.containerId);
    if(container){
      const el=linear(container)?project(container,scene):container;
      const pts=linear(el)?el.points:undefined;
      let c=center(el);
      if(pts?.length){
        const mid=(pts.length-1)/2,lo=pts[Math.floor(mid)],hi=pts[Math.ceil(mid)];
        c=point(el.x+(lo[0]+hi[0])/2,el.y+(lo[1]+hi[1])/2);
      }
      const wrapWidth=linear(el)?Math.max(80,width(element)):Math.max(24,width(el)-14);
      return {...element,x:c.x-wrapWidth/2,y:c.y-height(element)/2,width:wrapWidth,angle:linear(el)?0:el.angle,verticalAlign:"middle"};
    }
  }
  if(element.type!=="arrow"||(!element.startBinding&&!element.endBinding))return element;
  const original=element.points?.length>1?element.points:[[0,0],[element.width,element.height]];
  const end=original.at(-1);
  const oldStart=point(element.x+original[0][0],element.y+original[0][1]),oldEnd=point(element.x+end[0],element.y+end[1]);
  const start=bindingPoint(element.startBinding,scene,oldEnd)||oldStart;
  const finish=bindingPoint(element.endBinding,scene,oldStart)||oldEnd;
  const points=original.map(([dx,dy],i)=>{
    if(!i)return [0,0];
    if(i===original.length-1)return [finish.x-start.x,finish.y-start.y];
    return [element.x+dx-start.x,element.y+dy-start.y];
  });
  if(element.elbowed&&points.length===2){
    const x=(finish.x-start.x)/2;
    points.splice(1,0,[x,0],[x,finish.y-start.y]);
  }
  return {...element,x:start.x,y:start.y,width:finish.x-start.x,height:finish.y-start.y,points,angle:0};
}

export function updateBindings(scene){
  const attached=new Map();
  for(const el of visible(scene)){
    if(el.type==="arrow")for(const property of ["startBinding","endBinding"]){
      if(el[property]&&!byId(scene,el[property].elementId))el[property]=null;
      const target=el[property]?.elementId;if(!target)continue;
      const items=attached.get(target)||[];
      if(!items.some(item=>item.id===el.id))items.push({id:el.id,type:"arrow"});
      attached.set(target,items);
    }
    if(el.type==="text"&&el.containerId){
      if(!byId(scene,el.containerId))el.containerId=null;
      else {
        const items=attached.get(el.containerId)||[];
        items.push({id:el.id,type:"text"});attached.set(el.containerId,items);
      }
    }
    if(el.frameId&&!byId(scene,el.frameId))el.frameId=null;
  }
  for(const el of visible(scene)){
    const projected=project(el,scene);
    if(el.type==="arrow"&&(el.startBinding||el.endBinding)||el.type==="text"&&el.containerId){
      for(const attr of ["x","y","width","height","angle"])el[attr]=projected[attr];
      if(el.type==="arrow")el.points=projected.points;
    }
    el.boundElements=attached.get(el.id)||null;
  }
}

export function newElement(type,x,y,style={}){
  const now=Date.now(), size=type==="text"?20:18;
  return {id:uid(),type,x,y,width:0,height:0,angle:0,strokeColor:"#242526",backgroundColor:type==="stickynote"?"#f9e49b":"transparent",
    fillStyle:"solid",strokeWidth:2,strokeStyle:type==="frame"?"dashed":"solid",roundness:null,roughness:1,opacity:100,
    groupIds:[],frameId:null,seed:Math.floor(Math.random()*2147483647),version:1,versionNonce:0,isDeleted:false,boundElements:null,
    updated:now,created:now,link:null,locked:false,...(type==="text"?{text:"",originalText:"",fontSize:size,fontFamily:5,textAlign:"left",
      verticalAlign:"top",containerId:null,lineHeight:1.25,autoResize:true}:{}),...(type==="arrow"?{startBinding:null,endBinding:null,startArrowhead:null,endArrowhead:"arrow",elbowed:false}:{}),
    ...(["arrow","line","freedraw"].includes(type)?{points:[[0,0]]}:{}),...style};
}

export function reconcileScene(source){
  if(!source||!Array.isArray(source.elements))throw Error("画板文件中缺少场景对象。");
  const scene={...source,files:source.files&&typeof source.files==="object"?source.files:{},appState:source.appState||{}};
  scene.elements=source.elements.filter(el=>el&&typeof el.id==="string"&&typeof el.type==="string").map(el=>({...el,
    x:Number.isFinite(el.x)?el.x:0,y:Number.isFinite(el.y)?el.y:0,width:Number.isFinite(el.width)?el.width:0,height:Number.isFinite(el.height)?el.height:0,
    angle:Number.isFinite(el.angle)?el.angle:0,strokeWidth:Number.isFinite(el.strokeWidth)?el.strokeWidth:2,
    fontSize:Number.isFinite(el.fontSize)?el.fontSize:20,
    groupIds:Array.isArray(el.groupIds)?el.groupIds:[]}));
  return scene;
}

export function version(element){
  element.version=(Number(element.version)||0)+1;
  element.versionNonce=Math.floor(Math.random()*2147483647);element.updated=Date.now();
}
export function groupMembers(scene,element){
  const group=element.groupIds?.at(-1);
  return group?selectable(scene).filter(el=>el.groupIds?.includes(group)&&!el.locked).map(el=>el.id):[element.id];
}
export function withChildren(scene,ids){
  const result=new Set(ids);
  let advanced=true;
  while(advanced){
    advanced=false;
    for(const el of visible(scene))if(!result.has(el.id)&&(result.has(el.containerId)||result.has(el.frameId))){result.add(el.id);advanced=true;}
  }
  return result;
}

export function duplicateElements(scene,ids,dx=22,dy=22){
  const selected=withChildren(scene,ids),copies=visible(scene).filter(el=>selected.has(el.id)).map(el=>structuredClone(el));
  const map=new Map(copies.map(el=>[el.id,uid()])),groups=new Map();
  for(const el of copies){
    el.id=map.get(el.id);el.x+=dx;el.y+=dy;delete el.index;
    el.frameId=map.get(el.frameId)||null;
    if(el.containerId)el.containerId=map.get(el.containerId)||null;
    for(const end of ["startBinding","endBinding"])if(el[end])el[end]=map.has(el[end].elementId)?{...el[end],elementId:map.get(el[end].elementId)}:null;
    el.groupIds=el.groupIds?.map(group=>{if(!groups.has(group))groups.set(group,uid());return groups.get(group);})||[];
    version(el);
  }
  scene.elements.push(...copies);updateBindings(scene);
  return ids.map(id=>map.get(id)).filter(Boolean);
}

export function textLines(ctx,text,maxWidth){
  const output=[];
  for(let part of String(text??"").split("\n")){
    if(!maxWidth){output.push(part);continue;}
    let line="";
    for(const token of part.match(/\p{Script=Han}|\s+|[^ \p{Script=Han}]+/gu)||[]){
      if(line&&ctx.measureText(line+token).width>maxWidth){output.push(line.trimEnd());line=token.trimStart();}
      else line+=token;
    }
    output.push(line);
  }
  return output;
}
export const fontName=el=>el.fontFamily===3?"Consolas, monospace":el.fontFamily===1?"'Segoe Print','Microsoft YaHei UI',sans-serif":"'Segoe UI','Microsoft YaHei UI',sans-serif";
const safeColor=value=>/^#[0-9a-f]{3,8}$/i.test(value||"")||value==="transparent"?value:"#242526";
export function boardBackground(scene){
  const color=scene.appState?.viewBackgroundColor;
  if(/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(color||"")&&!/^#(?:fff|ffffff)$/i.test(color))return color;
}

function boardStroke(el,scene,themeInk){
  const stroke=safeColor(el.strokeColor);
  const behind=el.containerId?byId(scene,el.containerId)?.backgroundColor:el.backgroundColor;
  return themeInk&&(!behind||behind==="transparent")&&/^#(?:242526|1e1e1e|0{3}|0{6})$/i.test(stroke)?themeInk(stroke):stroke;
}
const allowedRaster=data=>/^data:image\/(?:png|gif|jpe?g|webp);base64,[a-z0-9+/=]+$/i.test(data||"");
export function imageData(scene,el){const blob=scene.files?.[el.fileId]?.dataURL;return allowedRaster(blob)?blob:"";}

function drawLetter(ctx,el,stroke){
  const font=el.fontSize||20;
  ctx.font=font+"px "+fontName(el);
  const y=el.y+font*.54,lineSize=font*(el.lineHeight||1.25),align=el.textAlign||"left";
  const lines=textLines(ctx,el.text,el.containerId||!el.autoResize?width(el):null);
  const adjustment=el.verticalAlign==="middle"?(height(el)-lineSize*lines.length)/2:0;
  ctx.fillStyle=stroke;ctx.textBaseline="middle";ctx.textAlign=align;
  const x=el.x+(align==="center"?width(el)/2:align==="right"?width(el):0);
  lines.forEach((text,i)=>ctx.fillText(text,x,y+adjustment+lineSize*i));
}
function pointsFor(el){return el.points?.length?el.points:[[0,0],[el.width||0,el.height||0]];}
function arrowTips(ctx,element,points,start){
  const tip=start?element.startArrowhead:element.endArrowhead;
  if(!tip)return;
  const a=start?points[0]:points.at(-1),b=start?points[1]:points.at(-2);
  const angle=Math.atan2(a[1]-b[1],a[0]-b[0]),length=Math.max(8,element.strokeWidth*3.5||0);
  const x=element.x+a[0],y=element.y+a[1];
  ctx.beginPath();
  if(tip==="dot"||tip==="circle")ctx.arc(x,y,length/2.7,0,Math.PI*2);
  else if(tip==="bar"){
    ctx.moveTo(x-Math.sin(angle)*length*.6,y+Math.cos(angle)*length*.6);
    ctx.lineTo(x+Math.sin(angle)*length*.6,y-Math.cos(angle)*length*.6);
  }else{
    const left=point(x-length*Math.cos(angle-.53),y-length*Math.sin(angle-.53));
    const right=point(x-length*Math.cos(angle+.53),y-length*Math.sin(angle+.53));
    ctx.moveTo(left.x,left.y);ctx.lineTo(x,y);ctx.lineTo(right.x,right.y);
    if(tip==="triangle"||tip==="diamond")ctx.closePath();
  }
  ctx.stroke();
}
function shapePath(ctx,el){
  const {x,y}=el,w=width(el),h=height(el);
  if(el.type==="diamond"){
    ctx.moveTo(x+w/2,y);ctx.lineTo(x+w,y+h/2);ctx.lineTo(x+w/2,y+h);ctx.lineTo(x,y+h/2);ctx.closePath();
  }else if(el.type==="ellipse")ctx.ellipse(x+w/2,y+h/2,w/2,h/2,0,0,Math.PI*2);
  else if(el.roundness&&el.type==="rectangle")ctx.roundRect(x,y,w,h,Math.min(16,w/2,h/2));
  else ctx.rect(x,y,w,h);
}

export function drawBoardElement(ctx,original,scene,asset,themeInk){
  const el=project(original,scene),w=width(el),h=height(el),c=center(el);
  const background=safeColor(el.backgroundColor||"transparent");
  const stroke=boardStroke(el,scene,themeInk?()=>themeInk:null);
  ctx.save();
  if(el.angle){ctx.translate(c.x,c.y);ctx.rotate(el.angle);ctx.translate(-c.x,-c.y);}
  ctx.globalAlpha=Math.min(1,Math.max(0,(el.opacity??100)/100));
  ctx.strokeStyle=stroke;ctx.lineWidth=Math.max(.5,el.strokeWidth||1);ctx.lineCap="round";ctx.lineJoin="round";
  ctx.setLineDash(el.strokeStyle==="dashed"?[9,6]:el.strokeStyle==="dotted"?[2,5]:[]);
  if(el.type==="image"){
    const image=asset(imageData(scene,el),scene.files?.[el.fileId]?.path);
    if(image?.complete&&image.naturalWidth)ctx.drawImage(image,el.x,el.y,w,h);
    else{ctx.fillStyle="#edf0ea";ctx.fillRect(el.x,el.y,w,h);ctx.strokeRect(el.x,el.y,w,h);}
  }else if(el.type==="text"){drawLetter(ctx,el,stroke);}
  else if(linear(el)){
    const points=pointsFor(el);
    ctx.beginPath();ctx.moveTo(el.x+points[0][0],el.y+points[0][1]);
    for(const [dx,dy] of points.slice(1))ctx.lineTo(el.x+dx,el.y+dy);
    ctx.stroke();ctx.setLineDash([]);
    if(el.type==="arrow"&&points.length>1){arrowTips(ctx,el,points,true);arrowTips(ctx,el,points,false);}
  }else{
    ctx.beginPath();shapePath(ctx,el);
    if(background!=="transparent"){
      ctx.fillStyle=background;
      if(el.fillStyle==="solid"||!el.fillStyle)ctx.fill();
      else{
        ctx.save();ctx.clip();ctx.strokeStyle=background;ctx.setLineDash([]);ctx.lineWidth=1.4;ctx.beginPath();
        for(let step=-h;step<w+h;step+=8){
          ctx.moveTo(el.x+step,el.y);ctx.lineTo(el.x+step-h,el.y+h);
          if(el.fillStyle==="cross-hatch"){ctx.moveTo(el.x+step,el.y);ctx.lineTo(el.x+step+h,el.y+h);}
        }
        ctx.stroke();ctx.restore();ctx.beginPath();shapePath(ctx,el);
      }
    }
    ctx.stroke();
    if(el.type==="frame"||el.type==="magicframe"){
      ctx.font='14px "Segoe UI","Microsoft YaHei UI",sans-serif';
      ctx.fillStyle=stroke;ctx.fillText(String(el.name||"画框"),el.x+2,el.y-8);
    }
    if(el.text)drawLetter(ctx,{...el,textAlign:"center",verticalAlign:"middle",autoResize:false},stroke);
  }
  ctx.restore();
}

export function boardPreview(scene){
  const objects=visible(scene),box=unionBounds(objects,scene);
  if(!box)return "";
  const margin=12;
  const frame={x:box.x-margin,y:box.y-margin,width:box.width+margin*2,height:box.height+margin*2};
  return "data:image/svg+xml,"+encodeURIComponent(svgBoard(scene,objects,frame,{themed:true}));
}

export function svgBoard(scene,elements,box,{themed=false}={}){
  const background=themed&&boardBackground(scene);
  const themeInk=themed&&!background?stroke=>"var(--board-preview-ink,"+stroke+")":null;
  const body=elements.map(original=>{
    const el=project(original,scene),c=center(el),w=width(el),h=height(el);
    const stroke=boardStroke(el,scene,themeInk),fill=safeColor(el.backgroundColor||"transparent");
    const style='stroke="'+stroke+'" stroke-width="'+(el.strokeWidth||1)+'" fill="'+fill+'"'+(el.strokeStyle==="dashed"?' stroke-dasharray="9 6"':el.strokeStyle==="dotted"?' stroke-dasharray="2 5"':"");
    const wrapper=svg=>'<g opacity="'+(el.opacity??100)/100+'"'+(el.angle?' transform="rotate('+(el.angle*180/Math.PI)+' '+c.x+' '+c.y+')"':"")+'>'+svg+'</g>';
    const label=(value,x,y,anchor="middle")=>'<text x="'+x+'" y="'+y+'" text-anchor="'+anchor+'" fill="'+stroke+'" font-size="'+(el.fontSize||18)+'" font-family="sans-serif">'+
      String(value).split("\n").map((line,i)=>'<tspan x="'+x+'" dy="'+(i?(el.fontSize||18)*1.25:0)+'">'+esc(line)+'</tspan>').join("")+'</text>';
    if(el.type==="image"){
      const data=imageData(scene,el);
      return data?wrapper('<image x="'+el.x+'" y="'+el.y+'" width="'+w+'" height="'+h+'" href="'+data+'"/>'):"";
    }
    if(el.type==="text")return wrapper(label(el.text,el.textAlign==="center"?c.x:el.textAlign==="right"?el.x+w:el.x,el.y+(el.fontSize||18),(el.textAlign==="center"?"middle":el.textAlign==="right"?"end":"start")));
    if(linear(el)){
      const points=pointsFor(el).map(([x,y])=>(el.x+x)+","+(el.y+y)).join(" ");
      const tips=(el.type==="arrow"&&el.endArrowhead?' marker-end="url(#arrowhead)"':"")+(el.type==="arrow"&&el.startArrowhead?' marker-start="url(#arrowhead)"':"");
      return wrapper('<polyline points="'+points+'" stroke="'+stroke+'" stroke-width="'+(el.strokeWidth||1)+'" fill="none"'+tips+'/>');
    }
    let shape;
    if(el.type==="ellipse")shape='<ellipse cx="'+c.x+'" cy="'+c.y+'" rx="'+(w/2)+'" ry="'+(h/2)+'" '+style+'/>';
    else if(el.type==="diamond")shape='<polygon points="'+c.x+','+el.y+' '+(el.x+w)+','+c.y+' '+c.x+','+(el.y+h)+' '+el.x+','+c.y+'" '+style+'/>';
    else shape='<rect x="'+el.x+'" y="'+el.y+'" width="'+w+'" height="'+h+'" rx="'+(el.roundness?8:0)+'" '+style+'/>';
    return wrapper(shape+(el.text?label(el.text,c.x,c.y):""));
  }).join("");
  const theme=themeInk?'<style>@media (prefers-color-scheme: dark){:root{--board-preview-ink:#efeee8}}</style>':"";
  const paper=background?'<rect x="'+box.x+'" y="'+box.y+'" width="'+box.width+'" height="'+box.height+'" fill="'+background+'"/>':"";
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+Math.ceil(box.width)+'" height="'+Math.ceil(box.height)+'" viewBox="'+[box.x,box.y,box.width,box.height].join(" ")+'"><defs><marker id="arrowhead" orient="auto-start-reverse" markerWidth="8" markerHeight="8" refX="6" refY="4"><path d="M0 1 L6 4 L0 7" fill="none" stroke="context-stroke"/></marker></defs>'+theme+paper+body+'</svg>';
}

