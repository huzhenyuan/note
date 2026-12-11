import { esc, names, icon, button, iconButton, date, parent } from "./common.js";

export const SETTINGS="@settings";
const compareName=(left,right)=>left.name.localeCompare(right.name,"zh-CN",{numeric:true,sensitivity:"base"});

export function children(state, path, sorted=true) {
  const entries=state.entries.filter(entry=>entry.parent===path);
  if(!sorted) return entries;
  const {sort,descending,folderFirst,order,visited}=state.prefs;
  const sortedBy=(left,right)=>{
    switch(sort) {
      case "title": return compareName(left,right);
      case "type": return Object.keys(names).indexOf(left.kind)-Object.keys(names).indexOf(right.kind)||compareName(left,right);
      case "modified": return left.modified-right.modified;
      case "created": return left.created-right.created;
      case "recent": return (visited[left.path]||0)-(visited[right.path]||0);
      default: {
        const first=order[path]?.indexOf(left.path)??-1,second=order[path]?.indexOf(right.path)??-1;
        return (first<0!==second<0?Number(second<0)-Number(first<0):first-second)||right.created-left.created||compareName(left,right);
      }
    }
  };
  return entries.sort((left,right)=>(folderFirst?Number(right.kind==="folder")-Number(left.kind==="folder"):0)||
    sortedBy(left,right)*(descending&&sort!=="manual"?-1:1));
}

function encryptionLabel(entry) {
  return entry.encrypted?(entry.locked?"已加密，已锁定":"已加密，已临时解锁"):"";
}

function resourceIcon(entry, size=16) {
  const label=encryptionLabel(entry);
  return '<span class="resource-icon" data-kind="'+esc(entry.kind)+'">'+icon(entry.kind,size)+
    (label?'<span class="resource-lock" data-state="'+(entry.locked?"locked":"unlocked")+'" role="img" aria-label="'+label+'" title="'+label+'">'+icon(entry.locked?"lock":"unlock",11)+'</span>':"")+'</span>';
}

function treeLine(s, entry, depth, pin=false) {
  const folder=entry.kind==="folder", isRoot=entry.path==="";
  const expanded=s.expanded.has(entry.path);
  const encryption=encryptionLabel(entry);
  return '<div class="tree-line'+(s.path===entry.path?" active":"")+'" style="padding-left:'+depth*13+'px" data-path="'+esc(entry.path)+'" data-drop="'+(folder?esc(entry.path):"")+'" data-folder="'+folder+'" '+(isRoot||pin?"":'draggable="true" data-drag="'+esc(entry.path)+'"')+'>'+
    (folder?button("toggle-folder",icon(expanded?"down":"chevron",13),{value:entry.path,cls:"tree-toggle",title:(expanded?"收起 ":"展开 ")+entry.name,expanded}):'<span class="tree-spacer"></span>')+
    button("open",resourceIcon(entry)+'<span>'+esc(entry.name)+'</span>',{value:entry.path,cls:"tree-open",title:entry.name+(encryption?"（"+encryption+"）":"")})+
    '<div class="row-actions">'+(folder?iconButton("new","plus","新建",entry.path):"")+iconButton("context","more","更多 "+entry.name,entry.path)+'</div></div>'+
    (folder&&expanded&&!pin?children(s,entry.path).map(row=>treeLine(s,row,depth+1)).join(""):"");
}

export function sidebar(s) {
  if(!s.side) return "";
  const pinned=s.prefs.pinned.map(path=>s.entries.find(entry=>entry.path===path)).filter(Boolean);
  return '<aside class="sidebar"><div class="rail"><div class="rail-mark"><span class="brand">'+icon("doc")+'</span>Note</div><div class="rail-actions">'+
    iconButton("side","panel","收起侧栏")+iconButton("select-folder","plus","更改资料库根目录")+'</div></div>'+
    '<nav class="tree" aria-label="资料库">'+(pinned.length?'<div class="tree-label">置顶</div>'+pinned.map(entry=>treeLine(s,entry,0,true)).join(""):"")+
    '<div class="tree-label">资料库</div>'+treeLine(s,{path:"",name:s.name,kind:"folder"},0)+'</nav>'+
    '<div class="sidebar-foot">'+button("settings",icon("gear")+"设置",{title:"设置"})+'</div></aside>';
}

export function chrome(s, entry, label) {
  const parts=entry.path===SETTINGS?[]:entry.path.split("/").filter(Boolean);
  const breadcrumbs=parts.map((_,i)=>{
    const path=parts.slice(0,i+1).join("/");
    return icon("chevron",13)+(i===parts.length-1?'<strong>'+esc(label(path))+'</strong>':button("open",esc(label(path)),{value:path}));
  }).join("");
  const tabs=s.tabs.length>1?'<nav class="tabs" aria-label="标签页">'+s.tabs.map((tab,index)=>'<div class="tab'+(index===s.active?" active":"")+'" data-tab="'+index+'">'+
    button("switch-tab",(tab.pinned?icon("pin",12)+" ":"")+esc(label(tab.path)),{value:index,cls:"tab-label"})+
    (!tab.pinned?iconButton("close-tab","close","关闭标签页",index):"")+'</div>').join("")+iconButton("new-tab","plus","新标签页")+'</nav>':"";
  return tabs+'<header class="topbar"><div class="crumb">'+(!s.side?iconButton("side","panel","展开侧栏"):"")+
    (entry.path===SETTINGS?'<strong>设置</strong>':button("open",esc(s.name),{value:""})+breadcrumbs)+'</div><div class="top-actions">'+
    (entry.path!==SETTINGS?iconButton("new","plus","新建",entry.kind==="folder"?entry.path:parent(entry.path)):"")+
    (entry.kind==="folder"?iconButton("views","grid","显示"):"")+iconButton("search","search","搜索文档 (Ctrl+J)")+
    (["doc","md"].includes(entry.kind)?iconButton("comments","comment","全文评论"):"")+
    (entry.path!==SETTINGS?iconButton("context","more","更多",entry.path):"")+'</div></header>';
}

function preview(s, entry) {
  if(entry.kind==="folder") {
    const items=children(s,entry.path).slice(0,3);
    return '<div class="mini-stack">'+(items.length?items.map(item=>'<span>'+resourceIcon(item,11)+'<span>'+esc(item.name)+'</span></span>').join(""):'<span>空文件夹</span>')+'</div>';
  }
  if(entry.kind==="board") return '<div class="mini-board" aria-hidden="true"><span>图形</span>→<span>连接</span>→<span>文字</span></div>';
  if(entry.kind==="db") return '<table class="mini-table" aria-hidden="true"><thead><tr><th>标题</th><th>状态</th><th>评分</th></tr></thead><tbody><tr><td>文本</td><td>单选</td><td>文本</td></tr><tr><td>&nbsp;</td><td></td><td></td></tr></tbody></table>';
  if(entry.kind==="image") return resourceIcon(entry,32);
  return '<div class="mini-page"><strong>'+esc(entry.name)+'</strong>'+esc(entry.excerpt)+'</div>';
}

export function folderHtml(s, entry) {
  const entries=children(s,entry.path), filtered=s.prefs.view==="masonry"?entries.filter(row=>row.kind==="image"):entries;
  const toolbar='<div class="folder-head"><div class="folder-mark">'+icon("folder")+'</div><div><h1>'+esc(entry.name)+'</h1><p>'+entries.length+' 个项目</p></div>'+
    button("new",icon("plus",16)+" 新建",{value:entry.path,cls:"primary"})+'</div>';
  let list='<div class="empty">'+(s.prefs.view==="masonry"?"此文件夹没有图片":"此文件夹为空")+'</div>';
  const draggable=row=>' draggable="true" data-drag="'+esc(row.path)+'" data-folder="'+(row.kind==="folder")+'" data-drop="'+esc(row.path)+'"';
  if(filtered.length&&s.prefs.view==="list") {
    list='<table class="rows"><thead><tr><th>标题</th><th>修改时间</th><th>创建时间</th><th>最近访问</th><th></th></tr></thead><tbody>'+
      filtered.map(row=>'<tr class="'+(s.batch.has(row.path)?"selected":"")+'"'+draggable(row)+'><td>'+button("open",resourceIcon(row)+'<span>'+esc(row.name)+'</span>',{value:row.path})+
        '</td><td>'+date(row.modified)+'</td><td>'+date(row.created)+'</td><td>'+date(s.prefs.visited[row.path])+'</td><td>'+iconButton("context","more","更多 "+row.name,row.path)+'</td></tr>').join("")+'</tbody></table>';
  } else if(filtered.length) {
    list='<div class="cards">'+filtered.map(row=>'<article class="card'+(s.batch.has(row.path)?" selected":"")+'"'+draggable(row)+'>'+
      button("open",'<div class="preview '+row.kind+'">'+preview(s,row)+'</div><div class="card-bottom">'+resourceIcon(row,19)+'<div><strong>'+esc(row.name)+'</strong><small>'+names[row.kind]+'</small></div></div>',{value:row.path,cls:"card-open"})+
      '<div class="card-more">'+iconButton("context","more","更多 "+row.name,row.path)+'</div></article>').join("")+'</div>';
  }
  const disabled=s.batch.size===0;
  return '<section class="collection">'+toolbar+list+(s.batching?'<div class="batch"><span>已选择 '+s.batch.size+' 项</span>'+
    button("batch-copy","创建副本",{cls:"text-button",disabled})+button("batch-move","移动到",{cls:"text-button",disabled})+
    button("batch-trash","删除",{cls:"text-button danger",disabled})+button("end-batch","完成",{cls:"primary"})+'</div>':"")+'</section>';
}
