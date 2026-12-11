import { $, $$, esc, button, iconButton, date, menuRow } from "./common.js";
import {markdownView} from "./markdown.js";
import {boardPreview,reconcileScene} from "./board-model.js";

const tags = {p:"p",h1:"h1",h2:"h2",h3:"h3",h4:"h4",h5:"h5",h6:"h6",b:"strong",i:"em",u:"u",s:"s",strike:"s",code:"code",pre:"pre",ul:"ul",ol:"ol",li:"li",blockquote:"blockquote",quote:"blockquote",hr:"hr",br:"br",table:"table",thead:"thead",tbody:"tbody",tr:"tr",td:"td",th:"th",a:"a"};
const attr = {"a":["href"],"td":["rowspan","colspan"],"th":["rowspan","colspan"]};
const blocks = [
  ["paragraph","普通文字",""],["h1","一级标题","# "],["h2","二级标题","## "],["h3","三级标题","### "],
  ["ul","无序列表","- "],["ol","有序列表","1. "],["task","任务","- [ ] "],["blockquote","引用","> "],
  ["pre","代码块","\u0060\u0060\u0060\n\n\u0060\u0060\u0060"],["hr","分隔线","---"],["table","表格","| 标题 | 标题 |\n| --- | --- |\n|  |  |"],
  ["board","画板",""]
];

function parseXml(raw) {
  const document = new DOMParser().parseFromString("<note>"+raw.replace(/^\ufeff?<\?xml[^?]*\?>/,"").replace(/^\ufeff/,"")+"</note>","text/xml");
  return document.querySelector("parsererror") ? null : document.documentElement;
}

export const validNoteXml=raw=>Boolean(parseXml(raw));

function propertyList(root) {
  return [...(root?.querySelectorAll(":scope > properties > property") ?? [])].map(element=>({name:element.getAttribute("name"),text:element.textContent}));
}

function opaqueXml(node,content=""){
  const tag=node.parentElement?.matches("p,a,b,i,u,s,strike,li")?"span":"div";
  return "<"+tag+' data-original-xml="'+esc(new XMLSerializer().serializeToString(node))+'" contenteditable="false"'+(content?"":' hidden')+">"+content+"</"+tag+">";
}

function viewNode(node, flags) {
  if(node.nodeType===Node.TEXT_NODE) return esc(node.nodeValue);
  if(node.nodeType!==Node.ELEMENT_NODE) {
    return opaqueXml(node);
  }
  const name=node.localName, children=()=>[...node.childNodes].map(child=>viewNode(child,flags)).join("");
  if(name==="whiteboard"&&node.getAttribute("type")==="excalidraw") {
    try{
      const raw=node.textContent, model=JSON.parse(raw);
      if(!Array.isArray(model.elements))throw Error();
      const index=flags.boardIndex??0;
      flags.boardIndex=index+1;
      const height=Number(node.getAttribute("height"))||360;
      return boardBlock(raw,index,height,flags.readOnly);
    }catch{return opaqueXml(node,'<span class="muted">画板内容无法读取</span>');}
  }
  if(name==="datatable"&&node.hasAttribute("src")){
    const attrs=Object.fromEntries([...node.attributes].map(attr=>[attr.name,attr.value]));
    const rendered=databaseBlock(attrs,flags.readOnly);
    return Object.keys(attrs).some(attr=>!["src","table","view","height"].includes(attr))?opaqueXml(node,rendered):rendered;
  }
  if(name==="checkbox"||name==="todo") {
    const checked=node.getAttribute("done")==="true"||node.getAttribute("checked")==="true";
    if(node.querySelector("checkbox,todo")||[...node.attributes].some(a=>!["done","checked"].includes(a.name))){
      return opaqueXml(node,'<span class="muted">'+(checked?"☑ ":"☐ ")+esc(node.textContent)+'</span>');
    }
    return '<div class="task" contenteditable="false"><input type="checkbox" aria-label="任务完成"'+(checked?" checked":"")+(flags.readOnly?" disabled":"")+'><span class="task-label" '+(flags.readOnly?"":'contenteditable="true"')+'>'+children()+'</span></div>';
  }
  const tag=tags[name];
  if(!tag) {
    return opaqueXml(node,'<span class="muted">'+esc(node.textContent||"<"+name+">")+'</span>');
  }
  if([...node.attributes].some(a=>!attr[tag]?.includes(a.name))) {
    return opaqueXml(node,'<span class="muted">'+esc(node.textContent||"<"+name+">")+'</span>');
  }
  const attributes=(attr[tag]||[]).filter(a=>node.hasAttribute(a)).map(a=>{
    const value=node.getAttribute(a);
    if(a==="href") return ' data-href="'+esc(value)+'"';
    return ' '+a+'="'+esc(value)+'"';
  }).join("");
  if(tag==="br"||tag==="hr") return "<"+tag+">";
  return "<"+tag+attributes+">"+children()+"</"+tag+">";
}

function serialize(node) {
  if(node.nodeType===Node.TEXT_NODE) return esc(node.nodeValue);
  if(node.nodeType!==Node.ELEMENT_NODE) return "";
  const tag=node.localName;
  if(node.hasAttribute("data-original-xml"))return node.dataset.originalXml;
  if(node.matches(".embedded-board[data-board-json]")){
    return '<whiteboard type="excalidraw" height="'+Number(node.dataset.height||360)+'">'+esc(node.dataset.boardJson)+'</whiteboard>';
  }
  if(node.matches(".embedded-table[data-table-source]")){
    const attrs=JSON.parse(node.dataset.tableSource);
    return "<datatable "+["src","table","view","height"].filter(key=>attrs[key]!==undefined)
      .map(key=>key+'="'+esc(attrs[key])+'"').join(" ")+"/>";
  }
  if(["script","style","input","img","iframe","object"].includes(tag)) return "";
  if(node.classList.contains("task")) {
    const text=node.querySelector(".task-label")||node;
    return '<checkbox done="'+Boolean(node.querySelector("input")?.checked)+'">'+[...text.childNodes].map(serialize).join("")+'</checkbox>';
  }
  if(tag==="br"||tag==="hr") return "<"+tag+"/>";
  const converted={strong:"b",em:"i",del:"s",strike:"s",div:"p",font:"span"}[tag]||tag;
  const children=[...node.childNodes].map(serialize).join("");
  if(converted==="span") {
    const styles=[];
    if(node.style.fontWeight==="bold"||Number(node.style.fontWeight)>=600) styles.push("b");
    if(node.style.fontStyle==="italic") styles.push("i");
    if(node.style.textDecorationLine.includes("underline"))styles.push("u");
    if(node.style.textDecorationLine.includes("line-through"))styles.push("s");
    return styles.reduce((text,style)=>"<"+style+">"+text+"</"+style+">",children);
  }
  if(!tags[converted]) return children;
  const attributes=(attr[converted]||[]).map(a=>{
    const value=node.getAttribute(a==="href"?"data-href":a)||node.getAttribute(a);
    return value?" "+a+'="'+esc(value)+'"':"";
  }).join("");
  return "<"+converted+attributes+">"+children+"</"+converted+">";
}

function markdownParts(raw) {
  const source=raw.replace(/^\ufeff/,"");
  const match=source.match(/^---(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)---(?:\r\n|\r|\n|$)/);
  return {header:match?.[1]||"", body:source.slice(match?.[0].length||0), offset:(match?.[0].length||0)+(raw.startsWith("\ufeff")?1:0)};
}

function normalized(value) {
  return value.replace(/\r\n?/g,"\n");
}

export function preserveMarkdownEnding(raw, next) {
  const bom=raw.startsWith("\ufeff")?"\ufeff":"";
  const source=raw.slice(bom.length);
  const prev=normalized(source);
  if(prev===next) return raw;
  let start=0;
  while(start<prev.length && start<next.length && prev[start]===next[start]) start++;
  let end=0;
  while(end<prev.length-start && end<next.length-start && prev[prev.length-1-end]===next[next.length-1-end]) end++;
  const toRaw = offset => {
    let index=0;
    for(let pos=0;pos<offset;pos++,index++) if(source[index]==="\r"&&source[index+1]==="\n") index++;
    return index;
  };
  const originalStart=toRaw(start), originalEnd=toRaw(prev.length-end);
  const newline=source.match(/\r\n|\r|\n/)?.[0]||"\n";
  return bom+source.slice(0,originalStart)+next.slice(start,next.length-end).replace(/\n/g,newline)+source.slice(originalEnd);
}

export function richPreview(raw) {
  const root=parseXml(raw), flags={readOnly:true};
  if(!root) return "<pre>"+esc(raw)+"</pre>";
  return [...root.children].filter(el=>!["title","properties"].includes(el.localName)).map(el=>viewNode(el,flags)).join("");
}

const tools = [["bold","<b>B</b>","加粗"],["italic","<i>I</i>","斜体"],["underline","<u>U</u>","下划线"],["strikeThrough","<s>S</s>","删除线"],["h1","H1","一级标题"],["h2","H2","二级标题"],["ul","≡","无序列表"],["ol","1.","有序列表"],["task","☑","任务"],["blockquote","❯","引用"],["table","▦","表格"]];
const toolBar = () => '<div class="editor-toolbar" aria-label="格式工具">'+tools.map(([k,text,title])=>button("format",text,{value:k,title})).join("")+button("slash","＋",{title:"插入内容"})+"</div>";

export function editorHtml(entry, draft, settings, comments) {
  const raw=draft.preview?.text ?? draft.text;
  const readOnly=settings.reading || Boolean(draft.preview);
  const isMd=entry.kind==="md", root=isMd?null:parseXml(raw), flags={readOnly};
  const properties=propertyList(root);
  const title=root?.querySelector(":scope > title")?.textContent || entry.name;
  let rendered=isMd?"":richPreview(raw);
  if(root) rendered=[...root.childNodes].filter(el=>!["title","properties"].includes(el.localName)&&!(el.nodeType===Node.TEXT_NODE&&!el.nodeValue.trim())).map(el=>viewNode(el,flags)).join("");
  const useSource=Boolean(settings.source)|| (!root&&!isMd);
  const header=isMd?markdownParts(raw).header:"";
  const props = isMd?(useSource&&header?'<details class="properties"><summary>属性</summary><pre>'+esc(header)+'</pre></details>':"") :
    (properties.length?'<details class="properties"><summary>属性</summary>'+properties.map(property=>'<label>'+esc(property.name)+'<input class="field" readonly value="'+esc(property.text)+'"></label>').join("")+'</details>':"");
  return '<article class="article'+(settings.pageWidth==="full"?" full":settings.pageWidth==="wide"||settings.wide?" wide":"")+'" data-doc-theme="'+esc(settings.docTheme??"feishu")+'">'+
    (draft.preview?'<div class="preview-banner"><span>版本预览 · '+date(draft.preview.date)+'</span>'+button("restore-version","恢复此版本",{cls:"secondary"})+button("exit-version","退出",{cls:"text-button"})+"</div>":"")+
    '<div class="page-tools">'+(!readOnly?button(isMd?"md-property-new":"add-property","＋ 添加属性"):"")+
    button("source",useSource?"返回正文":isMd?"查看 Markdown 源码":"查看 XML 源码")+'</div>'+
    '<input id="title" class="doc-title title-'+esc(settings.titleSize??"normal")+'" aria-label="标题" placeholder="请输入标题" value="'+esc(title.startsWith("未命名")&&draft.fresh?"":title)+'" '+(readOnly?"readonly":"")+'>'+
    '<div class="doc-info'+(settings.docInfo===false?" info-hidden":"")+'"><span>创建于 '+date(entry.created)+'</span><span>修改于 '+date(entry.modified)+'</span><button id="save-status" class="save-indicator'+(draft.error?" error":"")+'" data-action="save-status">'+(draft.error?"保存失败 · 处理":draft.dirty?"正在保存…":"")+'</button></div>'+
    props+(!readOnly&&!useSource?(isMd?'<div class="editor-toolbar md-tools" aria-label="Markdown 格式">'+[
      ["bold","<b>B</b>","加粗"],["italic","<i>I</i>","斜体"],["strike","<s>S</s>","删除线"],["inline-code","&lt;&gt;","行内代码"],["link","↗","链接"]
    ].map(([kind,label,title])=>button("md-format",label,{value:kind,title})).join("")+'</div>':toolBar()):"")+
    (useSource && !readOnly?'<textarea id="body-source" class="source" aria-label="'+(isMd?"Markdown 正文":"XML 源码")+'" spellcheck="false" placeholder="输入“/”插入内容">\n'+esc(normalized(raw.replace(/^\ufeff/,"")))+'</textarea>':
    isMd?markdownView(raw,settings,!readOnly):'<div id="body-rich" class="doc-body'+(!readOnly&&(!rendered||rendered==="<p></p>")?" is-empty":"")+'" role="textbox" aria-label="正文" aria-multiline="true" '+(readOnly?"":'contenteditable="true" spellcheck="'+(settings.spellCheck!==false)+'"')+'>'+rendered+'</div>')+
    (settings.comments?commentsHtml(comments):"")+'</article>';
}

export function commentsHtml(threads) {
  const authorLabel=author=>author?'<strong class="muted">'+esc(author)+'</strong> ':"";
  return '<section class="comments"><h2>全文评论</h2>'+threads.map(c=>'<div class="comment-box"><div class="comment-text">'+authorLabel(c.author)+esc(c.text)+'</div><div class="muted">'+(c.resolved?"已解决":"")+'</div>'+
    c.replies.map(reply=>'<div class="comment-text">↳ '+(typeof reply==="string"?esc(reply):authorLabel(reply.author)+esc(reply.text))+'</div>').join("")+
    (c.resolved?"":button("comment-reply","回复",{value:c.id,cls:"text-button"}))+button("comment-edit","编辑",{value:c.id,cls:"text-button"})+
    button("comment-resolve",c.resolved?"重新打开":"解决",{value:c.id,cls:"text-button"})+button("comment-delete","删除",{value:c.id,cls:"text-button danger"})+"</div>").join("")+
    '<form id="comment-form" class="comment-form"><input name="text" class="field" aria-label="评论内容" placeholder="输入评论" required>'+button("send-comment","发送",{cls:"primary"})+'</form></section>';
}

export function readEditor(draft, entry, input) {
  if(input.id==="body-source") {
    return preserveMarkdownEnding(draft.text,input.value);
  }
  const root=parseXml(draft.text);
  const kept=[...(root?.children||[])].filter(el=>el.localName==="properties").map(el=>new XMLSerializer().serializeToString(el));
  const title=root?.querySelector(":scope > title")?.textContent || entry.name;
  const body=$$("#body-rich > *").length || $("#body-rich")?.textContent ?
    [...$("#body-rich").childNodes].map(node=>node.nodeType===Node.TEXT_NODE?
      (node.nodeValue.trim()?"<p>"+esc(node.nodeValue)+"</p>":""):serialize(node)).join("\n") : "<p></p>";
  return "<title>"+esc(title)+"</title>\n"+[...kept,body].join("\n")+"\n";
}

export function renameXml(raw, value) {
  const doc=parseXml(raw);
  if(!doc) return raw;
  const old=doc.querySelector(":scope > title");
  if(!old) return "<title>"+esc(value)+"</title>\n"+raw;
  return raw.replace(/<title(?:\s[^>]*)?>[\s\S]*?<\/title>/,()=>"<title>"+esc(value)+"</title>");
}

const emptyBoard='{"type":"excalidraw","version":2,"source":"note-tauri","elements":[],"appState":{"viewBackgroundColor":"#ffffff"},"files":{}}';

function boardBlock(raw,index,height,readOnly=false){
  const scene=reconcileScene(JSON.parse(raw)),preview=boardPreview(scene);
  const count=scene.elements.filter(el=>!el.isDeleted).length;
  return '<div class="embedded-board embedded-drawing" data-board-json="'+esc(raw)+'" data-height="'+height+'" contenteditable="false">'+
    (preview?'<img class="embedded-drawing-preview" src="'+esc(preview)+'" alt="画板预览" draggable="false">':"")+
    '<div class="embedded-drawing-caption"><div><strong>画板</strong><small>'+count+' 个对象</small></div>'+
    (readOnly?"":button("embedded-board-open","编辑",{value:index,cls:"secondary"}))+'</div></div>';
}

function databaseBlock(attrs,readOnly){
  return '<div class="embedded-board embedded-table" data-table-source="'+esc(JSON.stringify(attrs))+'" contenteditable="false"><div><strong>'+
    esc(attrs.table||"数据库")+'</strong><small>'+esc(attrs.view||"表格")+'</small></div>'+
    (readOnly?"":button("embedded-db-open","全屏",{cls:"secondary"}))+'</div>';
}

export function embeddedBoardAt(raw,index){
  const root=parseXml(raw);
  return root?.querySelectorAll('whiteboard[type="excalidraw"]')[index]?.textContent;
}

export function firstEmbeddedBoard(raw){
  const root=parseXml(raw);
  for(const block of root?.querySelectorAll('whiteboard[type="excalidraw"]')??[]){
    try{
      const scene=reconcileScene(JSON.parse(block.textContent));
      if(scene.elements.some(element=>!element.isDeleted))return scene;
    }catch{}
  }
}

export function updateEmbeddedBoard(raw,index,model){
  let position=0;
  return raw.replace(/<!--[\s\S]*?-->|(<whiteboard\b[^>]*\btype=["']excalidraw["'][^>]*>)[\s\S]*?(<\/whiteboard>)/g,(whole,start,end)=>{
    if(!start)return whole;
    if(position++!==index)return whole;
    return start+esc(JSON.stringify(model))+end;
  });
}

export function addProperty(raw, name, value) {
  const root=parseXml(raw);
  if(!root) throw Error("XML 格式无效。");
  const element=root.querySelector(":scope > properties");
  const property=root.ownerDocument.createElement("property");
  property.setAttribute("name",name);
  property.textContent=value;
  const duplicate=propertyList(root).some(item=>item.name===name);
  if(duplicate) throw Error("属性名称已存在。");
  if(element) {
    element.append(property);
    return raw.replace(/<properties(?:\s[^>]*)?>[\s\S]*?<\/properties>|<properties\s*\/>/,()=>new XMLSerializer().serializeToString(element));
  }
  const section="<properties>"+new XMLSerializer().serializeToString(property)+"</properties>";
  return raw.replace(/<\/title>/,()=>"</title>\n"+section);
}

let commandTarget=null;
export function slashContext(trigger) {
  const input=$("#body-source");
  if(input && document.activeElement===input) {
    const end=input.selectionStart;
    const match=input.value.slice(0,end).match(/(?:^|\n)\s*\/([^\n/]*)$/);
    if(!match&&!trigger) return null;
    commandTarget={input,start:match?end-match[1].length-1:end,end};
    return {query:match?.[1]||"",anchor:input.getBoundingClientRect()};
  }
  const body=$("#body-rich[contenteditable]");
  if(!body) return null;
  const selection=getSelection();
  const range=selection?.rangeCount?selection.getRangeAt(0):null;
  const inBody=range&&body.contains(range.startContainer);
  const node=inBody&&range.startContainer.nodeType===Node.TEXT_NODE?range.startContainer:null;
  const match=node?.data.slice(0,range.startOffset).match(/^\s*\/([^/]*)$/);
  if(!match&&!trigger) return null;
  let saved=inBody?range.cloneRange():document.createRange();
  if(!inBody) { saved.selectNodeContents(body); saved.collapse(false); }
  if(match) saved.setStart(node,range.startOffset-match[1].length-1);
  commandTarget={body,range:saved};
  const rect=saved.getBoundingClientRect();
  return {query:match?.[1]||"",anchor:rect.height?rect:body.getBoundingClientRect()};
}

export function slashRows(query) {
  const search=query.toLowerCase().trim();
  return blocks.filter(([key,label])=>key.includes(search)||label.includes(search))
    .map(([key,label])=>menuRow("insert",label,key)).join("");
}

const inserts={
  task:'<div class="task" contenteditable="false"><input type="checkbox" aria-label="任务完成"><span class="task-label" contenteditable="true">任务</span></div><p><br></p>',
  table:"<table><tbody><tr><td>标题</td><td>标题</td></tr><tr><td><br></td><td><br></td></tr></tbody></table><p><br></p>",
  hr:"<hr><p><br></p>",
  pre:"<pre>代码</pre><p><br></p>"
};
const commands={paragraph:"p",ul:"insertUnorderedList",ol:"insertOrderedList"};

export function applyFormat(key, slash) {
  const input=$("#body-source");
  if(input && (slash||document.activeElement===input)) {
    const [, ,marker=""]=blocks.find(block=>block[0]===key)||[];
    const target=slash&&commandTarget?.input===input?commandTarget:{start:input.selectionStart,end:input.selectionEnd};
    input.focus();
    input.setRangeText(marker,target.start,target.end,"end");
    input.dispatchEvent(new Event("input",{bubbles:true}));
    commandTarget=null;
    return;
  }
  const body=$("#body-rich[contenteditable]");
  if(!body) return;
  body.focus();
  const selection=getSelection();
  if(slash && commandTarget?.body===body) {
    selection.removeAllRanges();
    selection.addRange(commandTarget.range);
    if(!commandTarget.range.collapsed) document.execCommand("delete");
  }
  const previousTasks=$$(".task",body);
  if(inserts[key]) document.execCommand("insertHTML",false,inserts[key]);
  else if(/^h[1-6]$/.test(key)||["paragraph","blockquote"].includes(key)) document.execCommand("formatBlock",false,commands[key]||key);
  else if(key==="board") document.execCommand("insertHTML",false,boardBlock(emptyBoard,"",360)+"<p><br></p>");
  else document.execCommand(commands[key]||key);
  if(key==="task") {
    const span=$$(".task",body).find(task=>!previousTasks.includes(task))?.querySelector(".task-label");
    if(span) { span.focus();const range=document.createRange(); range.selectNodeContents(span); selection.removeAllRanges(); selection.addRange(range); }
  }
  commandTarget=null;
  body.dispatchEvent(new Event("input",{bubbles:true}));
}

export function markdownShortcut(event) {
  if(event.key!==" "||event.isComposing||!event.target.matches("#body-rich[contenteditable]")) return false;
  const sel=getSelection(), node=sel.anchorNode;
  if(node?.nodeType!==Node.TEXT_NODE||sel.anchorOffset!==node.length||node.parentElement?.closest("pre,code")) return false;
  if(node.parentElement?.firstChild!==node) return false;
  const map={"#":"h1","##":"h2","###":"h3","-":"ul","*":"ul","1.":"ol",">":"blockquote","[]":"task","[ ]":"task"};
  const key=map[node.data];
  if(!key) return false;
  event.preventDefault();
  const range=document.createRange(); range.selectNodeContents(node);
  sel.removeAllRanges(); sel.addRange(range); document.execCommand("delete");
  applyFormat(key,false);
  return true;
}

export function findHtml(mode,regex) {
  return '<aside class="find-panel" aria-label="查找和替换"><header class="find-tabs" aria-label="查找模式">'+
    button("find-mode","查找",{value:"find",cls:mode==="find"?"on":""})+
    button("find-mode","替换",{value:"replace",cls:mode==="replace"?"on":""})+
    iconButton("close-find","close","关闭查找")+'</header><div class="find-body"><div class="find-row">'+
    '<input id="find-query" class="field" aria-label="在文档内查找" placeholder="在文档内查找">'+
    '<small id="match-count">0 / 0</small>'+button("find-regex",".*",{cls:regex?"on":"",title:"正则表达式"})+'</div>'+
    (mode==="replace"?'<div class="find-row"><input id="replace-query" class="field" aria-label="替换为" placeholder="替换为"></div>':"")+
    '<div class="find-actions">'+(mode==="replace"?button("replace-one","替换",{cls:"secondary"})+button("replace-all","全部替换",{cls:"secondary"}):"")+
    button("find-prev","上一处",{cls:"secondary"})+button("find-next","下一处",{cls:"secondary"})+'</div></div></aside>';
}

export function findMatches(query, regex=false) {
  const input=$("#body-source"), body=$("#body-rich");
  if(!query||(!input&&!body)) return [];
  const nodes=[];
  if(!input) {
    const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
    while(walker.nextNode()) nodes.push(walker.currentNode);
  }
  const matches=[];
  for(const node of input?[input]:nodes) {
    const text=input?input.value:node.data;
    const expression=new RegExp(regex?query:query.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\$&"),"giu");
    for(const match of text.matchAll(expression)) if(match[0].length)matches.push({input,node,index:match.index,length:match[0].length});
  }
  return matches;
}

export function highlightMatch({input,node,host,root,index,length}) {
  const anchor=host||input||node?.parentElement;
  anchor?.scrollIntoView({block:"nearest"});
  if(input||host)anchor?.classList.add("find-current");
  if(!CSS.highlights||!length)return;
  const range=document.createRange();
  if(node){range.setStart(node,index);range.setEnd(node,index+length);}
  else if(root&&index+length<=root.textContent.length){
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let offset=0,started=false;
    while(walker.nextNode()){
      const text=walker.currentNode, end=offset+text.length;
      if(!started&&index<end){range.setStart(text,index-offset);started=true;}
      if(started&&index+length<=end){range.setEnd(text,index+length-offset);break;}
      offset=end;
    }
  }
  if(!range.collapsed)CSS.highlights.set("note-find",new Highlight(range));
}

export function replaceMatches(matches, replacement) {
  for(const match of [...matches].reverse()) {
    if(match.input) {
      match.input.setRangeText(replacement,match.index,match.index+match.length,"preserve");
    }
    else match.node.replaceData(match.index,match.length,replacement);
  }
  if(matches.length)(matches[0].input||$("#body-rich"))?.dispatchEvent(new Event("input",{bubbles:true}));
}

