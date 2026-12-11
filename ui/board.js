import {$,$$,esc,icon,uid} from "./common.js";
import {linear,visible,byId,selectable,width,height,center,distance,boxOf,rotate,bounds,unionBounds,hitElement,nearestBinding,project,newElement,updateBindings,
  reconcileScene,groupMembers,withChildren,duplicateElements,version,drawBoardElement,svgBoard,fontName,textLines,icons,imageData,boardBackground} from "./board-model.js";

const colors=["#242526","#c33b37","#20744a","#2469ad","#7856a9","#e8842d","#ffffff"];
const fills=["transparent","#f4aeaa","#b5dfc4","#bad7f4","#d9c6f2","#f9e49b","#ffffff"];
const toolKeys=new Map(icons.flatMap(([value,,,keys])=>keys.split(" / ").map(key=>[key.toLowerCase(),value])));
const keyControl=(action,html,value="",title="",className="icon")=>'<button type="button" class="'+className+'" data-board="'+action+'" data-value="'+esc(value)+'"'+(title?' aria-label="'+esc(title)+'" title="'+esc(title)+'"':"")+'>'+html+'</button>';
const menuItem=(action,title,value="")=>keyControl(action,esc(title),value,title,"menu-row");
const clamp=(v,min,max)=>Math.min(max,Math.max(v,min));
const point=(x,y)=>({x,y});
const palette=(type,items,active)=>'<div class="board-swatches">'+items.map(item=>keyControl("style",'<span class="board-swatch'+(item==="transparent"?" transparent":"")+'" style="--swatch:'+item+'"></span>',JSON.stringify([type,item]),type==="strokeColor"?"描边 "+item:item==="transparent"?"透明背景":"背景 "+item,"swatch-control "+(active===item?"on":""))).join("")+'</div>';
const choices=(type,items,active)=>'<div class="board-choices">'+items.map(([value,label])=>keyControl("style",esc(label),JSON.stringify([type,value]),label,"text-button "+(JSON.stringify(active)===JSON.stringify(value)?"on":""))).join("")+'</div>';

export function mountBoardEditor(host,draft,actions){
  let scene=draft.model;
  const ui=draft.board;
  ui.tool??="select";ui.zoom??=1;ui.pan??=null;ui.selection??=[];ui.undo??=[];ui.redo??=[];ui.style??={};
  let gesture=null,textEditor=null,menu=null,holdSpace=false,hover=null,framePending=0,pointerWorld=null;
  const images=new Map();
  host.innerHTML='<div class="board-stage board-live"><canvas aria-label="画板画布" tabindex="0"></canvas><div class="board-tools" aria-label="画板工具"></div>'+
    '<div class="board-props" aria-label="画板对象属性" hidden></div><div class="board-footer" aria-label="缩放与历史"></div>'+
    '<div class="board-extra"></div><div class="board-main-menu">'+keyControl("board-menu","☰","","画板菜单")+'</div><div class="board-top-right">'+
      (actions.done?keyControl("done","返回正文","","返回正文","secondary"):"")+
      keyControl("help","?","","快捷键帮助")+'</div><button data-board="save" class="board-save"></button></div>';
  const stage=$(".board-stage",host),canvas=$("canvas",stage),ctx=canvas.getContext("2d");
  const picked=()=>ui.selection.map(id=>byId(scene,id)).filter(Boolean);
  const screen=p=>point(p.x*ui.zoom+ui.pan.x,p.y*ui.zoom+ui.pan.y);
  const world=p=>point((p.x-ui.pan.x)/ui.zoom,(p.y-ui.pan.y)/ui.zoom);
  const relative=event=>{const rect=canvas.getBoundingClientRect();return point(event.clientX-rect.left,event.clientY-rect.top);};
  const asset=(data,path)=>{
    if(!data&&!path)return null;
    const key=data||"path:"+path;
    if(!images.has(key)){
      const image=new Image();
      image.onload=paint;
      images.set(key,image);
      if(data){image.src=data;image.ready=image.decode().catch(()=>{});}
      else if(actions.asset)image.ready=actions.asset(path).then(async bytes=>{
        const blob=new Blob([bytes instanceof ArrayBuffer?bytes:new Uint8Array(bytes)]);
        const local=URL.createObjectURL(blob);
        try{image.src=local;await image.decode();}finally{URL.revokeObjectURL(local);}
      }).catch(()=>{});
    }
    return images.get(key);
  };
  function saveBefore(){
    return JSON.stringify(scene);
  }
  function record(before){
    const after=JSON.stringify(scene);
    if(before===after)return;
    ui.undo.push(before);if(ui.undo.length>80)ui.undo.shift();
    ui.redo.length=0;draft.model=scene;actions.change(scene);chrome();paint();
  }
  function mutate(fn){
    const before=saveBefore();fn();updateBindings(scene);record(before);
  }
  function history(redo=false){
    const from=redo?ui.redo:ui.undo,to=redo?ui.undo:ui.redo;
    if(!from.length)return;
    to.push(saveBefore());scene=reconcileScene(JSON.parse(from.pop()));
    ui.selection=ui.selection.filter(id=>byId(scene,id));draft.model=scene;actions.change(scene);chrome();paint();
  }
  function saveState(){
    const button=$(".board-save",host);
    if(!button)return;
    button.hidden=!draft.error&&!draft.dirty&&!draft.saved;
    button.textContent=draft.error?"保存失败 · 处理":draft.pending?"正在保存…":draft.dirty?"有未保存的修改":"已保存";
    button.classList.toggle("error",Boolean(draft.error));
  }
  function selection(ids){
    ui.selection=[...new Set(ids)].filter(id=>byId(scene,id));chrome();paint();
  }
  function fit(elements=selectable(scene)){
    const size={x:canvas.clientWidth,y:canvas.clientHeight},box=unionBounds(elements,scene);
    if(!box){ui.pan={x:0,y:0};ui.zoom=1;return;}
    const margin=Math.min(90,Math.min(size.x,size.y)*.2);
    ui.zoom=clamp(Math.min((size.x-margin*2)/Math.max(box.width,80),(size.y-margin*2)/Math.max(box.height,80)),.12,1.4);
    ui.pan=point(size.x/2-(box.x+box.width/2)*ui.zoom,size.y/2-(box.y+box.height/2)*ui.zoom);
  }
  function zoomTo(factor,at=point(canvas.clientWidth/2,canvas.clientHeight/2)){
    if(!ui.pan)return;
    const pivot=world(at);ui.zoom=clamp(factor,.08,6);
    ui.pan=point(at.x-pivot.x*ui.zoom,at.y-pivot.y*ui.zoom);
    $(".board-zoom-value",host).textContent=Math.round(ui.zoom*100)+"%";
    paint();
  }
  function transformHandle(location){
    const group=picked().filter(el=>!el.locked),box=unionBounds(group,scene);
    if(!box||!group.length)return null;
    const a=screen(point(box.x,box.y)),b=screen(point(box.x+box.width,box.y+box.height));
    if(group.length===1&&group[0].type==="arrow"){
      const shape=project(group[0],scene),pts=shape.points||[[0,0],[shape.width,shape.height]];
      const ends=[pts[0],pts.at(-1)].map(([dx,dy])=>screen(point(shape.x+dx,shape.y+dy)));
      const i=ends.findIndex(p=>distance(location,p)<10);
      if(i!==-1)return {kind:"endpoint",tip:i,box};
    }
    const handles=[point(a.x,a.y),point(b.x,a.y),point(a.x,b.y),point(b.x,b.y),point((a.x+b.x)/2,a.y-22)];
    const i=handles.findIndex(p=>distance(location,p)<9);
    if(i<0)return null;
    return {kind:i===4?"rotate":"resize",handle:i,box};
  }

  function paint(){
    if(!canvas.isConnected||!ui.pan)return;
    if(framePending)return;
    framePending=requestAnimationFrame(()=>{
      framePending=0;
      if(!canvas.isConnected)return;
      const dpr=window.devicePixelRatio||1,w=Math.round(canvas.clientWidth*dpr),h=Math.round(canvas.clientHeight*dpr);
      if(canvas.width!==w)canvas.width=w;
      if(canvas.height!==h)canvas.height=h;
      ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w/dpr,h/dpr);
      const style=getComputedStyle(stage),bg=boardBackground(scene);
      const themeInk=!bg&&style.colorScheme==="dark"?style.color:undefined;
      if(bg){ctx.fillStyle=bg;ctx.fillRect(0,0,w/dpr,h/dpr);}
      if(ui.grid){
        const step=Math.max(5,20*ui.zoom);
        ctx.fillStyle=style.borderTopColor;
        for(let x=((ui.pan.x%step)+step)%step;x<canvas.clientWidth;x+=step)for(let y=((ui.pan.y%step)+step)%step;y<canvas.clientHeight;y+=step)ctx.fillRect(x,y,1,1);
      }
      ctx.translate(ui.pan.x,ui.pan.y);ctx.scale(ui.zoom,ui.zoom);
      for(const el of visible(scene)){
        if(textEditor?.element===el)continue;
        drawBoardElement(ctx,el,scene,asset,themeInk);
      }
      if(gesture?.shape&&!gesture.kind.includes("endpoint"))drawBoardElement(ctx,gesture.shape,scene,asset,themeInk);
      const set=picked();
      if(set.length&&!gesture?.shape){
        const b=unionBounds(set,scene);
        if(b)selectionBounds(b,set);
      }
      if(gesture?.kind==="marquee"){
        const rect=boxOf(gesture.world,gesture.hit);
        ctx.fillStyle="#8ca9e52b";ctx.strokeStyle="#5982ce";ctx.lineWidth=1/ui.zoom;
        ctx.fillRect(rect.x,rect.y,rect.width,rect.height);ctx.strokeRect(rect.x,rect.y,rect.width,rect.height);
      }
      if(hover){
        const target=byId(scene,hover.elementId);
        if(target){
          const b=bounds(target);
          ctx.strokeStyle="#76a471";ctx.lineWidth=3/ui.zoom;
          ctx.strokeRect(b.x-3,b.y-3,b.width+6,b.height+6);
        }
      }
    });
  }
  function selectionBounds(box,selected){
    const d=1/ui.zoom,size=7*d;
    ctx.save();ctx.lineWidth=d;ctx.strokeStyle="#557bc5";ctx.fillStyle="#fff";
    ctx.strokeRect(box.x-d*3,box.y-d*3,box.width+d*6,box.height+d*6);
    if(!selected.every(el=>el.locked)){
      const points=[point(box.x,box.y),point(box.x+box.width,box.y),point(box.x,box.y+box.height),point(box.x+box.width,box.y+box.height)];
      for(const p of points){ctx.fillRect(p.x-size/2,p.y-size/2,size,size);ctx.strokeRect(p.x-size/2,p.y-size/2,size,size);}
      const rotate=point(box.x+box.width/2,box.y-22*d);
      ctx.beginPath();ctx.moveTo(rotate.x,box.y);ctx.lineTo(rotate.x,rotate.y);ctx.stroke();
      ctx.beginPath();ctx.arc(rotate.x,rotate.y,size*.6,0,Math.PI*2);ctx.fill();ctx.stroke();
      if(selected.length===1&&selected[0].type==="arrow"){
        const el=project(selected[0],scene),pts=el.points||[[0,0],[el.width,el.height]];
        for(const [x,y] of [pts[0],pts.at(-1)]){ctx.beginPath();ctx.arc(el.x+x,el.y+y,size*.7,0,Math.PI*2);ctx.fill();ctx.stroke();}
      }
    }
    ctx.restore();
  }

  const observer=new ResizeObserver(()=>{
    if(!canvas.isConnected){observer.disconnect();return;}
    if(!ui.pan)fit();
    chrome();paint();
  });
  observer.observe(canvas);
  function chrome(){
    const selected=picked(),sample=selected[0],props=$(".board-props",host);
    const toolbar=["hand","select","rectangle","diamond","ellipse","arrow","line","freedraw","text","stickynote","eraser"];
    $(".board-tools",host).innerHTML=keyControl("keep",ui.keep?"▣":"♢","","绘制后保持工具 (Q)","icon "+(ui.keep?"on":""))+
      toolbar.map(value=>icons.find(([key])=>key===value)).filter(Boolean).map(([key,symbol,label,shortcut])=>
        keyControl("tool",symbol,key,label+" · "+shortcut,"icon "+(ui.tool===key?"on":""))).join("")+keyControl("more-tools",icon("more"),"","更多工具");
    $(".board-footer",host).innerHTML=keyControl("zoom-out",icon("minus"),"","缩小")+keyControl("zoom-menu",Math.round(ui.zoom*100)+"%","","缩放菜单","text-button board-zoom-value")+
      keyControl("zoom-in",icon("plus"),"","放大")+keyControl("undo",icon("undo"),"","撤销","icon "+(ui.undo.length?"":"dim"))+
      keyControl("redo",icon("undo"),"","重做","icon redo "+(ui.redo.length?"":"dim"));
    props.hidden=!selected.length;
    if(sample){
      props.innerHTML='<div class="board-prop-title">'+(selected.length===1?"对象样式":selected.length+" 个对象")+'</div>'+
      '<div class="board-prop-group"><span>描边</span>'+palette("strokeColor",colors,sample.strokeColor)+'</div>'+
      '<div class="board-prop-group"><span>背景</span>'+palette("backgroundColor",fills,sample.backgroundColor)+'</div>'+
      '<div class="board-prop-group"><span>填充</span>'+choices("fillStyle",[["solid","纯色"],["hachure","斜线"],["cross-hatch","交叉"]],sample.fillStyle)+'</div>'+
      '<div class="board-prop-group"><span>线宽</span>'+choices("strokeWidth",[[1,"细"],[2,"中"],[4,"粗"]],sample.strokeWidth)+'</div>'+
      '<div class="board-prop-group"><span>边框样式</span>'+choices("strokeStyle",[["solid","实线"],["dashed","虚线"],["dotted","点线"]],sample.strokeStyle)+'</div>'+
      (selected.some(el=>el.type==="rectangle")?'<div class="board-prop-group"><span>边角</span>'+choices("roundness",[[null,"直角"],[{type:3},"圆角"]],sample.roundness)+'</div>':"")+
      (selected.some(el=>el.type==="arrow")?'<div class="board-prop-group"><span>箭头和线型</span>'+
        choices("endArrowhead",[[null,"无"],["arrow","箭头"],["triangle","三角"],["dot","圆点"],["bar","竖线"]],sample.endArrowhead)+
        choices("elbowed",[[false,"直线"],[true,"折线"]],Boolean(sample.elbowed))+'</div>':"")+
      (selected.some(el=>el.type==="text"||visible(scene).some(text=>text.type==="text"&&text.containerId===el.id))?'<div class="board-prop-group"><span>字体</span>'+
        choices("fontFamily",[[1,"手写"],[5,"无衬线"],[3,"等宽"]],sample.fontFamily)+
        choices("fontSize",[[16,"小"],[20,"中"],[28,"大"],[40,"特大"]],sample.fontSize)+
        choices("textAlign",[["left","左"],["center","中"],["right","右"]],sample.textAlign)+'</div>':"")+
      '<label class="board-prop-group"><span>不透明度 <output>'+Number(sample.opacity??100)+'%</output></span><input type="range" min="10" max="100" step="5" value="'+Number(sample.opacity??100)+'" data-board-range></label>'+
      '<div class="board-prop-group"><span>图层</span><div class="board-choices">'+keyControl("layer","上移","1","","text-button")+keyControl("layer","下移","-1","","text-button")+
      keyControl("layer","置顶","top","","text-button")+keyControl("layer","置底","bottom","","text-button")+'</div></div>'+
      (selected.length>1?'<div class="board-prop-group"><span>对齐</span><div class="board-choices">'+keyControl("align","左","left","","text-button")+keyControl("align","中","center","","text-button")+keyControl("align","右","right","","text-button")+
      keyControl("align","顶","top","","text-button")+keyControl("align","底","bottom","","text-button")+'</div></div>':"")+
      '<div class="board-choices">'+keyControl("edit-text","文字","","编辑文字","text-button")+keyControl("duplicate","副本","","创建副本","text-button")+
      keyControl("remove","删除","","删除对象","text-button danger")+'</div>';
    }
    saveState();
  }


  function lastHit(location,allowLocked=false){
    return [...selectable(scene)].reverse().find(el=>(allowLocked||!el.locked)&&hitElement(el,location,7/ui.zoom,scene));
  }
  function atGrid(location){
    return ui.grid?point(Math.round(location.x/20)*20,Math.round(location.y/20)*20):location;
  }
  function included(el,box){
    const part=bounds(el,scene);
    return part.x>=box.x&&part.y>=box.y&&part.x+part.width<=box.x+box.width&&part.y+part.height<=box.y+box.height;
  }
  function assignFrames(moved){
    const frames=selectable(scene).filter(el=>el.type==="frame"&&!moved.has(el.id));
    for(const el of visible(scene)){
      if(moved.has(el.id)&&el.type!=="frame"&&!el.containerId&&!moved.has(el.frameId)){
        el.frameId=[...frames].reverse().find(frame=>included(el,bounds(frame)))?.id||null;
      }
    }
  }
  function begin(event){
    if(!ui.pan||![0,1].includes(event.button))return;
    closeMenu();canvas.focus({preventScroll:true});
    const start=relative(event),location=world(start),origin=atGrid(location),before=saveBefore();
    const tool=ui.tool;
    if(tool==="hand"||holdSpace||event.button===1){
      gesture={kind:"pan",start,pan:{...ui.pan}};
    }else if(tool==="select"){
      const handle=ui.selection.length?transformHandle(start):null;
      const hit=lastHit(location,true);
      if(handle){
        const items=withChildren(scene,ui.selection),initial=new Map(picked().map(el=>[el.id,structuredClone(el)]));
        for(const el of visible(scene))if(items.has(el.id)&&!initial.has(el.id))initial.set(el.id,structuredClone(el));
        gesture={...handle,before,start,world:location,initial};
      }else if(hit&&!hit.locked){
        const ids=groupMembers(scene,hit);
        if(event.shiftKey){
          const already=ids.every(id=>ui.selection.includes(id));
          selection(already?ui.selection.filter(id=>!ids.includes(id)):[...ui.selection,...ids]);
          if(already)return;
        }else if(!ui.selection.includes(hit.id))selection(ids);
        const group=withChildren(scene,ui.selection),initial=new Map(visible(scene).filter(el=>group.has(el.id)).map(el=>[el.id,structuredClone(el)]));
        gesture={kind:"move",before,start,world:location,origin,initial};
      }else if(hit?.locked){
        selection([hit.id]);return;
      }else{
        const initial=event.shiftKey?[...ui.selection]:[];
        if(!event.shiftKey)selection([]);
        gesture={kind:"marquee",initial,start,world:location,hit:location};
      }
    }else if(tool==="eraser"){
      const target=lastHit(location);
      const ids=target?groupMembers(scene,target):[];
      gesture={kind:"erase",before,ids:new Set(ids)};
      for(const id of ids){const el=byId(scene,id);if(el)el.isDeleted=true;}
    }else if(tool==="text"){
      event.preventDefault();
      inlineText(null,origin);return;
    }else if(tool==="image"){
      void openImage(origin);return;
    }else{
      const shape=newElement(tool,origin.x,origin.y,structuredClone(ui.style));
      if(tool==="arrow"){
        shape.startBinding=nearestBinding(scene,location,14/ui.zoom);
        hover=shape.startBinding;
      }
      gesture={kind:"draw",before,start,world:origin,shape};
    }
    canvas.setPointerCapture(event.pointerId);paint();
  }

  function motion(event){
    if(!ui.pan)return;
    const at=relative(event),location=world(at);
    pointerWorld=location;
    if(!gesture){
      const candidate=ui.tool==="select"?transformHandle(at):null;
      canvas.style.cursor=holdSpace||ui.tool==="hand"?"grab":candidate?.kind==="resize"?"nwse-resize":candidate?.kind==="rotate"?"alias":
        ui.tool==="text"?"text":ui.tool==="select"?"default":"crosshair";
      if(ui.tool==="arrow"){hover=nearestBinding(scene,location,14/ui.zoom);paint();}
      return;
    }
    const g=gesture,origin=atGrid(location);
    if(g.kind==="pan"){
      ui.pan=point(g.pan.x+at.x-g.start.x,g.pan.y+at.y-g.start.y);canvas.style.cursor="grabbing";
    }else if(g.kind==="marquee")g.hit=location;
    else if(g.kind==="erase"){
      const target=lastHit(location);
      if(target)for(const id of groupMembers(scene,target)){
        const item=byId(scene,id);
        if(item){g.ids.add(id);item.isDeleted=true;}
      }
    }else if(g.kind==="draw"){
      const shape=g.shape;
      let dx=origin.x-g.world.x,dy=origin.y-g.world.y;
      if(event.shiftKey&&shape.type!=="freedraw"){
        if(linear(shape)){
          const angle=Math.round(Math.atan2(dy,dx)/(Math.PI/4))*(Math.PI/4),length=Math.hypot(dx,dy);
          dx=Math.cos(angle)*length;dy=Math.sin(angle)*length;
        }else{
          const side=Math.max(Math.abs(dx),Math.abs(dy));dx=side*(Math.sign(dx)||1);dy=side*(Math.sign(dy)||1);
        }
      }
      if(linear(shape)){
        shape.width=dx;shape.height=dy;
        if(shape.type==="freedraw"){if(distance(point(...shape.points.at(-1)),point(dx,dy))>.7)shape.points.push([dx,dy]);}
        else shape.points=[[0,0],[dx,dy]];
        if(shape.type==="arrow"){
          hover=event.altKey?null:nearestBinding(scene,location,15/ui.zoom,shape.startBinding?.elementId);
          shape.endBinding=hover;
        }
      }else Object.assign(shape,boxOf(g.world,point(g.world.x+dx,g.world.y+dy)));
    }else if(g.kind==="endpoint"){
      const [id,start]=g.initial.entries().next().value;
      const shape=byId(scene,id),old=project(start,scene),points=old.points;
      if(!shape||!points?.length)return;
      const first=g.tip===0?origin:point(old.x+points[0][0],old.y+points[0][1]);
      const last=g.tip===1?origin:point(old.x+points.at(-1)[0],old.y+points.at(-1)[1]);
      hover=event.altKey?null:nearestBinding(scene,location,16/ui.zoom,shape.id);
      shape[g.tip===0?"startBinding":"endBinding"]=hover;
      shape.x=first.x;shape.y=first.y;shape.width=last.x-first.x;shape.height=last.y-first.y;
      shape.points=[[0,0],...points.slice(1,-1).map(([x,y])=>[old.x+x-first.x,old.y+y-first.y]),[shape.width,shape.height]];
      g.changed=true;
    }else{
      const dx=origin.x-(g.origin?.x??g.world.x),dy=origin.y-(g.origin?.y??g.world.y);
      if(!g.changed&&distance(at,g.start)<3)return;
      g.changed=true;
      const box=g.box,mid=box?point(box.x+box.width/2,box.y+box.height/2):null;
      const rad=g.kind==="rotate"?Math.atan2(location.y-mid.y,location.x-mid.x)-Math.atan2(g.world.y-mid.y,g.world.x-mid.x):0;
      for(const [id,start] of g.initial){
        const el=byId(scene,id);
        if(!el||el.locked||el.containerId)continue;
        if(g.kind==="move"){
          el.x=start.x+(event.shiftKey&&Math.abs(dy)>Math.abs(dx)?0:dx);el.y=start.y+(event.shiftKey&&Math.abs(dx)>=Math.abs(dy)?0:dy);
        }else if(g.kind==="rotate"){
          const angle=event.shiftKey?Math.round(rad/(Math.PI/12))*Math.PI/12:rad;
          const c=rotate(center(start),mid,angle);
          el.x=c.x-start.width/2;el.y=c.y-start.height/2;el.angle=(start.angle||0)+angle;
        }else if(g.kind==="resize"){
          const left=g.handle===0||g.handle===2,top=g.handle<2,anchor=point(left?box.x+box.width:box.x,top?box.y+box.height:box.y);
          let sx=left?1-dx/Math.max(1,box.width):1+dx/Math.max(1,box.width);
          let sy=top?1-dy/Math.max(1,box.height):1+dy/Math.max(1,box.height);
          sx=Math.max(.05,sx);sy=Math.max(.05,sy);
          if(event.shiftKey){const both=Math.max(sx,sy);sx=both;sy=both;}
          el.x=anchor.x+(start.x-anchor.x)*sx;el.y=anchor.y+(start.y-anchor.y)*sy;el.width=start.width*sx;el.height=start.height*sy;
          if(linear(el)&&Array.isArray(start.points))el.points=start.points.map(([x,y])=>[x*sx,y*sy]);
          if(el.type==="text")el.fontSize=Math.max(8,(start.fontSize||20)*Math.min(sx,sy));
        }
      }
    }
    paint();
  }
  function finish(event){
    const g=gesture;gesture=null;
    hover=null;
    if(!g){paint();return;}
    if(g.kind==="marquee"){
      const rectangle=boxOf(g.world,g.hit);
      const next=rectangle.width+rectangle.height>3/ui.zoom?selectable(scene).filter(el=>!el.locked&&included(el,rectangle)).flatMap(el=>groupMembers(scene,el)):[];
      selection([...g.initial,...next]);
    }else if(g.kind==="draw"){
      const el=g.shape;
      if(width(el)+height(el)<7){
        Object.assign(el,{width:el.type==="stickynote"?160:el.type==="frame"?280:120,height:el.type==="stickynote"?145:el.type==="frame"?185:74});
        if(linear(el))el.points=[[0,0],[el.width,el.type==="freedraw"?0:el.height*.55]];
      }
      if(!ui.keep)ui.tool="select";
      if(el.type==="frame"){
        el.name="画框";
        scene.elements.unshift(el);
        for(const item of selectable(scene))if(item!==el&&!item.frameId&&included(item,bounds(el)))item.frameId=el.id;
      }else{
        scene.elements.push(el);
        assignFrames(new Set([el.id]));
      }
      selection([el.id]);updateBindings(scene);record(g.before);
      if(el.type==="stickynote") inlineText(el);
    }else if(g.kind==="erase"){
      const affected=withChildren({elements:scene.elements.map(el=>g.ids.has(el.id)?{...el,isDeleted:false}:el)},[...g.ids]);
      for(const el of scene.elements)if(affected.has(el.id)){el.isDeleted=true;version(el);}
      selection(ui.selection.filter(id=>!affected.has(id)));
      updateBindings(scene);record(g.before);
    }else if(g.changed&&g.initial){
      for(const [id] of g.initial){const el=byId(scene,id);if(el)version(el);}
      if(g.kind==="move")assignFrames(new Set(g.initial.keys()));
      updateBindings(scene);record(g.before);
    }
    chrome();paint();
  }
  function cancel(){
    if(!gesture)return false;
    if(gesture.before){
      scene=reconcileScene(JSON.parse(gesture.before));draft.model=scene;
    }
    if(gesture.kind==="pan")ui.pan=gesture.pan;
    gesture=null;hover=null;chrome();paint();return true;
  }
  canvas.addEventListener("pointerdown",begin);canvas.addEventListener("pointermove",motion);canvas.addEventListener("pointerup",finish);
  canvas.addEventListener("pointercancel",cancel);
  canvas.addEventListener("pointerleave",()=>{if(!gesture){hover=null;paint();}});
  canvas.addEventListener("wheel",event=>{
    event.preventDefault();
    if(!ui.pan)return;
    if(event.ctrlKey||event.metaKey)zoomTo(ui.zoom*Math.exp(-event.deltaY*.005),relative(event));
    else{ui.pan.x-=event.shiftKey&&!event.deltaX?event.deltaY:event.deltaX;ui.pan.y-=event.shiftKey&&!event.deltaX?0:event.deltaY;paint();}
  },{passive:false});

  function inlineText(subject,origin){
    if(textEditor)finishText(true);
    if(subject?.locked)return;
    const isFrame=subject?.type==="frame",pointInBoard=origin||center(subject);
    let text=subject?.type==="text"?subject:visible(scene).find(el=>el.type==="text"&&el.containerId===subject?.id);
    const previous=saveBefore();
    const element=text||newElement("text",pointInBoard.x,pointInBoard.y,subject&&!isFrame?{containerId:subject.id,textAlign:"center",verticalAlign:"middle",autoResize:false,strokeColor:subject.strokeColor}:{});
    const pos=screen(pointInBoard);
    if(text){
      const projected=project(text,scene);
      Object.assign(pos,screen(point(projected.x,projected.y)));
    }else if(subject&&!isFrame){pos.x-=Math.max(24,width(subject))*ui.zoom/2;pos.y-=14;}
    const field=document.createElement("textarea");
    field.className="board-text-editor";field.setAttribute("aria-label",isFrame?"画框名称":"画板文字");
    field.style.left=clamp(pos.x,8,Math.max(8,canvas.clientWidth-155))+"px";
    field.style.top=clamp(pos.y,43,Math.max(43,canvas.clientHeight-55))+"px";
    field.style.width=Math.min(canvas.clientWidth-24,Math.max(150,(subject?width(subject):240)*ui.zoom))+"px";
    field.style.font=clamp((element.fontSize||20)*ui.zoom,11,40)+"px "+fontName(element);
    field.value=isFrame?subject.name||"":text?.originalText||text?.text||subject?.text||"";
    textEditor={input:field,element,known:Boolean(text),isFrame,subject,previous};
    stage.append(field);field.focus();field.select();paint();
    field.addEventListener("blur",()=>{if(textEditor?.input===field)finishText(true);});
    field.addEventListener("keydown",event=>{
      if(event.isComposing)return;
      if(event.key==="Escape"||event.key==="Enter"&&event.ctrlKey){
        event.preventDefault();event.stopPropagation();finishText(true);canvas.focus({preventScroll:true});
      }
    });
  }
  function finishText(save){
    if(!textEditor)return;
    const {input,element,known,isFrame,subject,previous}=textEditor;
    textEditor=null;input.remove();
    if(!save){paint();return;}
    const text=input.value;
    if(isFrame){if(subject.name!==text.trim()){subject.name=text.trim();version(subject);}}
    else if(text.trim()){
      if(subject&&subject!==element)delete subject.text;
      const changed=text!==element.text;
      element.text=text;element.originalText=text;
      if(changed||!known){
        ctx.font=(element.fontSize||20)+"px "+fontName(element);
        const lines=textLines(ctx,text,element.containerId?Math.max(54,width(subject)-14):null);
        element.width=Math.max(28,...lines.map(line=>ctx.measureText(line).width+6));
        element.height=(element.fontSize||20)*(element.lineHeight||1.25)*lines.length;
        if(!known){scene.elements.push(element);if(!ui.keep)ui.tool="select";}
        version(element);selection([subject?.id||element.id]);
      }
    }else if(known&&element.text){element.isDeleted=true;version(element);}
    updateBindings(scene);record(previous);paint();
  }
  canvas.addEventListener("dblclick",event=>{
    if(ui.tool!=="select")return;
    const click=world(relative(event));
    inlineText(lastHit(click,true),click);
  });


  function closeMenu(){menu?.remove();menu=null;}
  function menuAt(items,origin){
    closeMenu();
    menu=document.createElement("div");
    menu.className="popup board-popup";menu.setAttribute("role","menu");
    menu.innerHTML=items.map(([action,label,value])=>menuItem(action,label,value)).join("");stage.append(menu);
    const rect=origin.getBoundingClientRect?.()||origin;
    menu.style.left=Math.max(6,Math.min(rect.left,innerWidth-menu.offsetWidth-8))+"px";
    menu.style.top=Math.max(6,rect.bottom+menu.offsetHeight>innerHeight?rect.top-menu.offsetHeight-4:rect.bottom+4)+"px";
    menu.querySelector("button")?.focus();
  }

  function remove(){
    const ids=withChildren(scene,ui.selection);
    if(!ids.size)return;
    mutate(()=>{
      for(const el of visible(scene))if(ids.has(el.id)&&!el.locked){el.isDeleted=true;version(el);}
      ui.selection=ui.selection.filter(id=>byId(scene,id));
    });
  }
  function style([key,value]){
    const selected=picked().filter(el=>!el.locked);
    if(!selected.length)return;
    mutate(()=>{
      const textOnly=["fontFamily","fontSize","textAlign"].includes(key);
      const targets=textOnly?selected.flatMap(el=>el.type==="text"?[el]:visible(scene).filter(item=>item.type==="text"&&item.containerId===el.id)):selected;
      for(const el of targets){
        if(["startArrowhead","endArrowhead","elbowed"].includes(key)&&el.type!=="arrow")continue;
        if(key==="elbowed"&&!value&&el.points?.length>2)el.points=[el.points[0],el.points.at(-1)];
        el[key]=value;
        if(key==="fontSize"&&el.type==="text"){
          ctx.font=value+"px "+fontName(el);
          const lines=String(el.text||"").split("\n");el.height=value*(el.lineHeight||1.25)*lines.length;
          if(!el.containerId)el.width=Math.max(28,...lines.map(line=>ctx.measureText(line).width+5));
        }
        version(el);
      }
    });
  }
  function layer(direction){
    const selected=withChildren(scene,ui.selection);
    if(!selected.size)return;
    mutate(()=>{
      const list=scene.elements;
      if(direction==="top"||direction==="bottom"){
        const moving=list.filter(el=>selected.has(el.id)),remainder=list.filter(el=>!selected.has(el.id));
        scene.elements=direction==="top"?[...remainder,...moving]:[...moving,...remainder];
      }else{
        const step=Number(direction);
        if(step>0){
          for(let i=list.length-2;i>=0;i--)if(selected.has(list[i].id)&&!selected.has(list[i+1].id))[list[i],list[i+1]]=[list[i+1],list[i]];
        }else{
          for(let i=1;i<list.length;i++)if(selected.has(list[i].id)&&!selected.has(list[i-1].id))[list[i],list[i-1]]=[list[i-1],list[i]];
        }
      }
      for(const el of scene.elements)delete el.index;
    });
  }
  function align(alignment){
    const elements=picked().filter(el=>!el.locked);
    const box=unionBounds(elements,scene);
    if(!box||elements.length<2)return;
    mutate(()=>{
      for(const el of elements){
        const b=bounds(el,scene);
        if(alignment==="left")el.x+=box.x-b.x;
        if(alignment==="right")el.x+=box.x+box.width-b.x-b.width;
        if(alignment==="center")el.x+=box.x+box.width/2-b.x-b.width/2;
        if(alignment==="top")el.y+=box.y-b.y;
        if(alignment==="bottom")el.y+=box.y+box.height-b.y-b.height;
        version(el);
      }
    });
  }
  function arrowDirection(direction,add){
    const source=picked()[0];
    if(!source||!["rectangle","diamond","ellipse","stickynote"].includes(source.type))return false;
    const dir={arrowleft:[-1,0],arrowright:[1,0],arrowup:[0,-1],arrowdown:[0,1]}[direction];
    if(!dir)return false;
    if(!add){
      const c=center(source),connections=visible(scene).filter(el=>el.type==="arrow"&&(el.startBinding?.elementId===source.id||el.endBinding?.elementId===source.id));
      const choices=connections.map(arrow=>byId(scene,arrow.startBinding?.elementId===source.id?arrow.endBinding?.elementId:arrow.startBinding?.elementId)).filter(Boolean).map(el=>{
        const p=center(el),dx=p.x-c.x,dy=p.y-c.y;return {score:dx*dir[0]+dy*dir[1],el};
      }).filter(item=>item.score>0).sort((a,b)=>a.score-b.score);
      if(choices.length)selection([choices[0].el.id]);
      return true;
    }
    mutate(()=>{
      const [dx,dy]=dir,step=76;
      const next=newElement(source.type,source.x+dx*(width(source)+step),source.y+dy*(height(source)+step),{
        width:source.width,height:source.height,strokeColor:source.strokeColor,backgroundColor:source.backgroundColor,strokeWidth:source.strokeWidth,roundness:source.roundness,frameId:source.frameId
      });
      const middle=center(source), start=point(middle.x+dx*width(source)/2,middle.y+dy*height(source)/2);
      const arrow=newElement("arrow",start.x,start.y,{width:dx*step,height:dy*step,points:[[0,0],[dx*step,dy*step]]});
      arrow.startBinding={elementId:source.id,fixedPoint:[.5+dx*.5,.5+dy*.5],mode:"orbit"};
      arrow.endBinding={elementId:next.id,fixedPoint:[.5-dx*.5,.5-dy*.5],mode:"orbit"};
      scene.elements.push(arrow,next);ui.selection=[next.id];
    });
    return true;
  }

  function imageMime(name){
    const extension=name.toLowerCase().split(".").at(-1);
    return {jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp"}[extension];
  }
  async function pasteImage(blob,origin){
    if(!/^(image\/png|image\/jpeg|image\/gif|image\/webp)$/.test(blob.type))throw Error("请选择 PNG、JPEG、WebP 或 GIF 图片。");
    if(blob.size>15_000_000)throw Error("图片大于 15 MB。");
    const data=await new Promise((resolve,reject)=>{
      const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);
    });
    const preview=new Image();
    preview.src=data;await preview.decode();
    if(!host.isConnected)return;
    const ratio=Math.min(1,480/Math.max(preview.naturalWidth,preview.naturalHeight));
    const id=uid(),el=newElement("image",origin.x,origin.y,{
      width:preview.naturalWidth*ratio,height:preview.naturalHeight*ratio,fileId:id,status:"saved",scale:[1,1],crop:null
    });
    mutate(()=>{
      scene.files[id]={id,dataURL:data,mimeType:blob.type,created:Date.now(),lastRetrieved:Date.now()};scene.elements.push(el);
      ui.selection=[el.id];if(!ui.keep)ui.tool="select";
    });
    canvas.focus({preventScroll:true});
  }
  async function openImage(origin=pointerWorld||world(point(canvas.clientWidth*.5,canvas.clientHeight*.44))){
    try{
      const file=await actions.image();
      if(file&&host.isConnected)await pasteImage(new Blob([new Uint8Array(file.bytes)],{type:imageMime(file.name)}),origin);
    }catch(error){actions.error(error);}
  }
  function clipboardContent(selectionOnly=true){
    const ids=withChildren(scene,ui.selection);
    const elements=visible(scene).filter(el=>!selectionOnly||!ui.selection.length||ids.has(el.id));
    const files=Object.fromEntries(elements.filter(el=>el.type==="image"&&scene.files[el.fileId]).map(el=>[el.fileId,scene.files[el.fileId]]));
    return {type:"excalidraw/clipboard",elements,files};
  }
  function pasteScene(payload){
    const source=reconcileScene(payload), ids=selectable(source).map(el=>el.id);
    if(!ids.length)return;
    const b=unionBounds(selectable(source),source),at=pointerWorld||world(point(canvas.clientWidth*.5,canvas.clientHeight*.48));
    const x=at.x-b.x-b.width/2,y=at.y-b.y-b.height/2;
    const next=duplicateElements(source,ids,x,y),attach=withChildren(source,next);
    const items=visible(source).filter(el=>attach.has(el.id));
    mutate(()=>{
      for(const item of items){
        const file=source.files[item.fileId];
        if(!file||!imageData(source,item))continue;
        if(scene.files[item.fileId]&&scene.files[item.fileId].dataURL!==file.dataURL)item.fileId=uid();
        scene.files[item.fileId]={...file,id:item.fileId};
      }
      scene.elements.push(...items);ui.selection=next;
    });
  }
  async function exportBoard(type,copy=false){
    const source=clipboardContent(copy), elements=source.elements;
    if(type==="excalidraw"){
      const data={...scene,elements,files:source.files};
      if(await actions.export(actions.name()+".excalidraw",JSON.stringify(data,null,2)))actions.notify("画板已导出");
      return;
    }
    const b=unionBounds(elements,scene);
    if(!b){actions.notify("画板没有可导出的对象。");return;}
    const box={x:b.x-20,y:b.y-24,width:Math.max(50,b.width+40),height:Math.max(50,b.height+48)};
    if(type==="svg"){
      const svg=svgBoard(scene,elements,box);
      if(copy){await navigator.clipboard.writeText(svg);actions.notify("已复制 SVG 源码");}
      else if(await actions.export(actions.name()+".svg",svg))actions.notify("SVG 已导出");
      return;
    }
    const scaled=Math.min(2,4096/Math.max(box.width,box.height));
    const output=document.createElement("canvas");output.width=Math.ceil(box.width*scaled);output.height=Math.ceil(box.height*scaled);
    const context=output.getContext("2d");context.scale(scaled,scaled);context.translate(-box.x,-box.y);
    const pending=elements.map(el=>asset(imageData(scene,el),scene.files?.[el.fileId]?.path)).filter(Boolean);
    await Promise.allSettled(pending.map(image=>image.ready));
    for(const el of elements)drawBoardElement(context,el,scene,asset);
    const blob=await new Promise(resolve=>output.toBlob(resolve,"image/png"));
    if(!blob)throw Error("无法生成 PNG。");
    if(copy){await navigator.clipboard.write([new ClipboardItem({"image/png":blob})]);actions.notify("已复制 PNG");}
    else if(await actions.export(actions.name()+".png",await blob.arrayBuffer()))actions.notify("PNG 已导出");
  }
  function context(point,selectionMenu=true){
    if(selectionMenu&&ui.selection.length){
      menuAt([["edit-text","编辑文字"],["duplicate","创建副本"],["group","编组"],["ungroup","解除编组"],["lock",picked().every(el=>el.locked)?"解锁":"锁定"],
        ["frame-selection","创建画框"],["layer","置于顶层","top"],["layer","置于底层","bottom"],["copy","复制对象"],["copy-png","复制为 PNG"],
        ["copy-svg","复制为 SVG"],["remove","删除"]],point);
    }else menuAt([["fit-all","缩放以适应所有元素"],["grid",ui.grid?"隐藏网格":"显示网格"],["export-png","导出 PNG"],
      ["export-svg","导出 SVG"],["export-excalidraw","导出 Excalidraw"],["help","查看快捷键"]],point);
  }
  function frameSelection(){
    const b=unionBounds(picked(),scene);
    if(!b)return;
    mutate(()=>{
      const frame=newElement("frame",b.x-20,b.y-30,{width:b.width+40,height:b.height+55,name:"画框"});
      const ids=new Set(ui.selection);for(const el of visible(scene))if(ids.has(el.id)&&el.type!=="frame"){el.frameId=frame.id;version(el);}
      scene.elements.unshift(frame);ui.selection=[frame.id];
    });
  }
  function changeTool(value){
    if(!ui.pan)fit();
    if(value==="image"&&!ui.keep){void openImage();return;}
    ui.tool=value;hover=null;
    if(value!=="select"&&value!=="hand")ui.selection=[];
    chrome();paint();canvas.focus({preventScroll:true});
  }
  async function command(action,value,target){
    const rect=target?.getBoundingClientRect?.();
    closeMenu();
    if(actions.privateLibrary&&(action.startsWith("copy")||action.startsWith("export-"))){
      actions.notify("加密资料库暂不提供复制到剪贴板和导出。");return;
    }
    if(action==="tool"){changeTool(value);return;}
    if(action==="save"){await actions.save();return;}
    if(action==="done"){if(textEditor)finishText(true);await actions.done();return;}
    if(action==="board-menu"){context(rect,false);return;}
    if(action==="more-tools"){menuAt([["tool","插入图像","image"],["tool","画框","frame"]],rect);return;}
    if(action==="zoom-menu"){
      menuAt([["zoom-reset","100%"],["fit-all","适应所有元素"],["fit-selection","适应选区"]],rect);return;
    }
    if(action==="help"){
      actions.form("画板快捷键",'<div class="key-list">'+icons.map(([, ,label,keys])=>'<span>'+esc(label)+'</span><kbd>'+esc(keys)+'</kbd>').join("")+
        '<span>撤销 / 重做</span><kbd>Ctrl+Z / Ctrl+Shift+Z</kbd><span>创建副本 / 编组</span><kbd>Ctrl+D / Ctrl+G</kbd><span>网格</span><kbd>Ctrl+\'</kbd></div>',async()=>{}, {confirm:"关闭"});return;
    }
    if(action.startsWith("export-")||["copy-png","copy-svg"].includes(action)){
      await exportBoard(action.split("-")[1],action.startsWith("copy-"));return;
    }
    if(action==="copy"){await navigator.clipboard.writeText(JSON.stringify(clipboardContent()));actions.notify("已复制对象");return;}
    if(action==="edit-text"){
      const selected=picked();
      if(selected.length===1)inlineText(selected[0]);
      return;
    }
    if(action==="undo")history(false);
    if(action==="redo")history(true);
    if(action==="zoom-in")zoomTo(ui.zoom*1.16);
    if(action==="zoom-out")zoomTo(ui.zoom/1.16);
    if(action==="zoom-reset")zoomTo(1);
    if(action==="fit-all")fit();
    if(action==="fit-selection"&&ui.selection.length)fit(picked());
    if(action==="keep")ui.keep=!ui.keep;
    if(action==="grid")ui.grid=!ui.grid;
    if(action==="style")style(JSON.parse(value));
    if(action==="layer")layer(value);
    if(action==="align")align(value);
    if(action==="remove")remove();
    if(action==="frame-selection")frameSelection();
    if(action==="duplicate"&&ui.selection.length)mutate(()=>ui.selection=duplicateElements(scene,ui.selection));
    if(action==="lock"&&ui.selection.length){
      const list=picked(),lock=!list.every(el=>el.locked);
      mutate(()=>list.forEach(el=>{el.locked=lock;version(el);}));
    }
    if((action==="group"||action==="ungroup")&&ui.selection.length){
      const group=uid(),list=picked();
      if(action==="group"&&list.length<2)return;
      mutate(()=>list.forEach(el=>{
        el.groupIds=action==="group"?[...el.groupIds,group]:el.groupIds.slice(0,-1);
        version(el);
      }));
    }
    chrome();paint();canvas.focus({preventScroll:true});
  }

  stage.addEventListener("click",event=>{
    const button=event.target.closest("[data-board]");
    if(button)void command(button.dataset.board,button.dataset.value,button).catch(actions.error);
  });
  stage.addEventListener("input",event=>{
    if(event.target.hasAttribute("data-board-range"))event.target.closest("label").querySelector("output").textContent=event.target.value+"%";
  });
  stage.addEventListener("change",event=>{
    if(event.target.hasAttribute("data-board-range"))style(["opacity",Number(event.target.value)]);
  });
  stage.addEventListener("contextmenu",event=>{
    if(!ui.pan||!event.target.matches("canvas"))return;
    const el=lastHit(world(relative(event)),true);
    if(el&&!ui.selection.includes(el.id))selection(groupMembers(scene,el));
    if(!el)selection([]);
    event.preventDefault();context({left:event.clientX,top:event.clientY,bottom:event.clientY});
  });
  stage.addEventListener("keydown",event=>{
    if(event.isComposing||event.target.matches("input,textarea"))return;
    const key=event.key.toLowerCase(),ctrl=event.ctrlKey||event.metaKey;
    const stop=()=>{event.preventDefault();event.stopPropagation();};
    if(key==="escape"){
      if(menu){stop();closeMenu();}
      else if(gesture){stop();cancel();}
      else if(ui.selection.length){stop();selection([]);canvas.focus();}
      else if(ui.tool!=="select"){stop();changeTool("select");}
      else if(actions.done){stop();void actions.done();}
      return;
    }
    if(key===" "&&!ctrl){stop();holdSpace=true;canvas.style.cursor="grab";return;}
    if(key==="enter"&&picked().length===1&&!menu){stop();inlineText(picked()[0]);return;}
    if(key==="delete"||key==="backspace"){stop();remove();return;}
    if(["arrowleft","arrowright","arrowup","arrowdown"].includes(key)&&ui.selection.length){
      stop();
      if((ctrl||event.altKey)&&arrowDirection(key,ctrl))return;
      const dx=key==="arrowleft"?-1:key==="arrowright"?1:0,dy=key==="arrowup"?-1:key==="arrowdown"?1:0,n=event.shiftKey?10:1;
      const ids=withChildren(scene,ui.selection);
      mutate(()=>visible(scene).filter(el=>ids.has(el.id)&&!el.locked).forEach(el=>{el.x+=dx*n;el.y+=dy*n;version(el);}));
      return;
    }
    let action;
    if(ctrl){
      if(key==="a"){stop();selection(selectable(scene).map(el=>el.id));return;}
      action={z:event.shiftKey?"redo":"undo",y:"redo",d:"duplicate",g:event.shiftKey?"ungroup":"group",0:"zoom-reset","+":"zoom-in","=":"zoom-in","-":"zoom-out","'":"grid"}[key];
      if(key==="]"||key==="["){stop();layer(key==="]"?"1":"-1");return;}
    }else if(!event.altKey){
      action=key==="?"?"help":key==="q"?"keep":key==="!"?"fit-all":key==="@"?"fit-selection":null;
      if(!action&&toolKeys.has(key)){stop();changeTool(toolKeys.get(key));return;}
    }
    if(action){stop();void command(action).catch(actions.error);}
  });
  stage.addEventListener("keyup",event=>{if(event.key===" "){holdSpace=false;canvas.style.cursor=ui.tool==="hand"?"grab":"default";}});
  canvas.addEventListener("blur",()=>{holdSpace=false;});
  stage.addEventListener("copy",event=>{
    if(event.target.matches("textarea,input")||!ui.selection.length)return;
    event.preventDefault();event.clipboardData.setData("text/plain",JSON.stringify(clipboardContent()));
  });
  stage.addEventListener("cut",event=>{
    if(event.target.matches("textarea,input")||!ui.selection.length)return;
    event.preventDefault();event.clipboardData.setData("text/plain",JSON.stringify(clipboardContent()));remove();
  });
  stage.addEventListener("paste",event=>{
    if(event.target.matches("textarea,input"))return;
    const image=[...event.clipboardData.files].find(file=>file.type.startsWith("image/"));
    const origin=pointerWorld||world(point(canvas.clientWidth*.5,canvas.clientHeight*.42));
    if(image){event.preventDefault();void pasteImage(image,origin).catch(actions.error);return;}
    const text=event.clipboardData.getData("text/plain");
    if(!text)return;
    try{
      const payload=JSON.parse(text);
      if(Array.isArray(payload?.elements)){
        event.preventDefault();pasteScene(payload);return;
      }
    }catch{}
    event.preventDefault();inlineText(null,origin);if(textEditor)textEditor.input.value=text;
  });
  stage.addEventListener("dragover",event=>{if(event.dataTransfer.types.includes("Files"))event.preventDefault();});
  stage.addEventListener("drop",event=>{
    const file=[...event.dataTransfer.files].find(file=>file.type.startsWith("image/"));
    if(file){event.preventDefault();void pasteImage(file,world(relative(event))).catch(actions.error);}
  });

  chrome();
  return {saveState,redraw:paint,commit:()=>finishText(true)};
}

