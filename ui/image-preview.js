import {$,button,iconButton} from "./common.js";

export function createImagePreview(){
  const dialog=document.createElement("dialog");
  dialog.className="image-lightbox";
  dialog.setAttribute("aria-label","图片预览");
  dialog.innerHTML='<header class="image-lightbox-bar"><strong></strong><div>'+
    iconButton("image-zoom-out","minus","缩小")+'<output aria-live="polite"></output>'+iconButton("image-zoom-in","plus","放大")+
    button("image-fit","适应窗口",{cls:"text-button"})+button("image-actual","原始尺寸",{cls:"text-button"})+
    iconButton("image-close","close","关闭图片预览")+'</div></header><div class="image-lightbox-stage"><div><img draggable="false"></div></div>';
  const stage=$(".image-lightbox-stage",dialog),canvas=stage.firstElementChild,image=$("img",dialog),percentage=$("output",dialog);
  let scale=1,fitted=true,drag=null,opener=null;
  const clamp=(value,min,max)=>Math.max(min,Math.min(value,max));

  function resize(next,x=stage.clientWidth/2,y=stage.clientHeight/2){
    if(!image.naturalWidth)return;
    const left=image.offsetLeft,top=image.offsetTop;
    const pointX=(stage.scrollLeft+x-left)/scale,pointY=(stage.scrollTop+y-top)/scale;
    scale=clamp(next,.02,12);
    image.style.width=Math.round(image.naturalWidth*scale)+"px";
    image.style.height=Math.round(image.naturalHeight*scale)+"px";
    canvas.style.width=Math.max(stage.clientWidth,image.offsetWidth+24)+"px";
    canvas.style.height=Math.max(stage.clientHeight,image.offsetHeight+24)+"px";
    stage.scrollTo(image.offsetLeft+pointX*scale-x,image.offsetTop+pointY*scale-y);
    percentage.value=Math.round(scale*100)+"%";
    dialog.dataset.scale=String(scale);
  }

  function fit(){
    if(!dialog.open||!image.naturalWidth)return;
    fitted=true;
    resize(Math.min(1,(stage.clientWidth-24)/image.naturalWidth,(stage.clientHeight-24)/image.naturalHeight));
    stage.scrollTo(0,0);
  }

  function zoom(next,x,y){fitted=false;resize(next,x,y);}
  const close=()=>{if(dialog.open)dialog.close();};
  dialog.addEventListener("close",()=>{
    if(dialog.open)return;
    drag=null;stage.classList.remove("dragging");image.removeAttribute("src");
    if(opener?.isConnected)opener.focus({preventScroll:true});
    opener=null;
  });
  dialog.addEventListener("click",event=>{
    event.stopPropagation();
    switch(event.target.closest("button")?.dataset.action){
      case "image-zoom-out":zoom(scale/1.25);break;
      case "image-zoom-in":zoom(scale*1.25);break;
      case "image-actual":zoom(1);break;
      case "image-fit":fit();break;
      case "image-close":close();break;
    }
    if(event.target===dialog){
      const rect=dialog.getBoundingClientRect();
      if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)close();
    }
  });
  dialog.addEventListener("keydown",event=>{
    event.stopPropagation();
    if(["+","=","-","0"].includes(event.key)){
      event.preventDefault();
      if(event.key==="0")fit();else zoom(event.key==="-"?scale/1.25:scale*1.25);
    }
  });
  stage.addEventListener("wheel",event=>{
    if(!event.deltaY)return;
    event.preventDefault();
    const rect=stage.getBoundingClientRect();
    zoom(scale*(event.deltaY>0?1/1.15:1.15),event.clientX-rect.left,event.clientY-rect.top);
  },{passive:false});
  stage.addEventListener("pointerdown",event=>{
    if(event.button!==0||stage.scrollWidth<=stage.clientWidth&&stage.scrollHeight<=stage.clientHeight)return;
    stage.setPointerCapture(event.pointerId);
    drag={x:event.clientX,y:event.clientY,left:stage.scrollLeft,top:stage.scrollTop};
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove",event=>{
    if(drag)stage.scrollTo(drag.left+drag.x-event.clientX,drag.top+drag.y-event.clientY);
  });
  for(const event of ["pointerup","pointercancel","lostpointercapture"]){
    stage.addEventListener(event,()=>{drag=null;stage.classList.remove("dragging");});
  }
  image.addEventListener("load",fit);
  window.addEventListener("resize",()=>{if(dialog.open){if(fitted)fit();else resize(scale);}});
  document.body.append(dialog);
  return {close,show(source){
    if(!source.naturalWidth||dialog.open)return;
    opener=document.activeElement;
    image.alt=source.alt;
    $("strong",dialog).textContent=source.alt||"图片预览";
    scale=1;fitted=true;
    image.src=source.currentSrc||source.src;
    dialog.showModal();
    $('[data-action="image-close"]',dialog).focus();
    fit();
  }};
}
