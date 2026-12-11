import {esc,button,icon,menuRow} from "./common.js";
import {renderDiagrams} from "./diagrams.js";
import {typingGroup} from "./edit-history.js";

const ticks=String.fromCharCode(96);
const eol=/\r\n|\r|\n/g;
export const markdownBlocks=[
  ["p","普通文字",""],["h1","一级标题","# "],["h2","二级标题","## "],["h3","三级标题","### "],
  ["ul","无序列表","- "],["ol","有序列表","1. "],["task","任务","- [ ] "],["quote","引用","> "],
  ["code","代码块",ticks.repeat(3)],["hr","分隔线","---"],["table","表格","| 标题 | 标题 |"],
  ["image","图片",""],["file","视频或文件",""]
];
const blockById=new Map(markdownBlocks.map(block=>[block[0],block]));
const textKinds=/^(?:h[1-6]|p|ul|ol|task|quote|code)$/;
const nestingKinds=/^(?:h[1-6]|p|ul|ol|task)$/;
const indentChars=prefix=>prefix.match(/^[ \t]*/)[0];
const indentWidth=prefix=>indentChars(prefix).replaceAll("\t","    ").length;
const inlinePattern=/(!?)\[([^\]\n]+)\]\((<?[^)\n]+>?)\)|\[\[([^\]\n]+)\]\]|(\x60+)([^\x60\n]+)\5|(\*\*|__|~~|\*|_)(?=\S)(.+?)\7/g;

export function markdownLines(raw) {
  const lines=[];
  let start=raw.startsWith("\ufeff")?1:0;
  for(const match of raw.slice(start).matchAll(eol)){
    const end=match.index+(raw.startsWith("\ufeff")?1:0);
    lines.push({start,end,after:end+match[0].length,raw:raw.slice(start,end),break:match[0]});
    start=end+match[0].length;
  }
  lines.push({start,end:raw.length,after:raw.length,raw:raw.slice(start),break:""});
  return lines;
}

const lineSeparator=raw=>raw.match(eol)?.[0]||"\n";

function lineKind(raw) {
  let match;
  if((match=raw.match(/^([ \t]{0,3})(#{1,6})([ \t]+)(.*)$/)))return {kind:"h"+match[2].length,prefix:match[1]+match[2]+match[3],text:match[4]};
  if((match=raw.match(/^([ \t]*[-+*][ \t]+\[)([ xX])(\][ \t]+)(.*)$/)))return {kind:"task",prefix:match[1]+match[2]+match[3],text:match[4],checked:match[2]!==" "};
  if((match=raw.match(/^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/)))return {kind:/\d/.test(match[1])?"ol":"ul",prefix:match[1],text:match[2]};
  if((match=raw.match(/^([ \t]{0,3}>[ \t]?)(.*)$/)))return {kind:"quote",prefix:match[1],text:match[2]};
  if(/^[ \t]{0,3}(?:-\s*){3,}$|^[ \t]{0,3}(?:\*\s*){3,}$|^[ \t]{0,3}(?:_\s*){3,}$/.test(raw))return {kind:"hr",prefix:"",text:raw};
  if((match=raw.match(/^((?: {4}|\t)+)(\S.*)$/)))return {kind:"p",prefix:match[1],text:match[2]};
  return {kind:"p",prefix:"",text:raw};
}

export function frontMatter(raw) {
  const lines=markdownLines(raw);
  if(lines[0]?.raw!=="---")return null;
  const end=lines.findIndex((line,index)=>index>0&&["---","..."].includes(line.raw));
  if(end<1)return null;
  const props=[];
  for(const [index,line] of lines.slice(1,end).entries()){
    const match=line.raw.match(/^([\p{L}\p{N}_][\p{L}\p{N}_ -]*):([ \t]*)(.*)$/u);
    if(!match)continue;
    const [,name,,text]=match;
    const next=lines[index+2];
    if(/^[|>{&*!]/.test(text)||(!text&&next&&/^\s+\S/.test(next.raw)))continue;
    const parts=text.match(/^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\[[^\]]*\]|[^#])*?)([ \t]+#.*)?$/);
    if(!parts)continue;
    props.push({name:name.trim(),value:parts[1],comment:parts[2]||"",line,index:index+1,valueStart:line.end-text.length});
  }
  return {first:lines[0],last:lines[end],props,count:end+1};
}

export function setFrontMatter(raw,name,value,{existing,remove=false}={}) {
  if(!/^[\p{L}\p{N}_][\p{L}\p{N}_ -]*$/u.test(name))throw Error("属性名称只能包含文字、数字、空格、连字符和下划线。");
  const matter=frontMatter(raw);
  const prop=matter?.props.find(prop=>prop.name===(existing||name));
  if(existing&&!prop)throw Error("该 YAML 属性需要在源码中编辑。");
  if(!existing&&matter){
    const yaml=raw.slice(matter.first.after,matter.last.start);
    if(markdownLines(yaml).some(line=>line.raw.slice(0,line.raw.indexOf(":")).trim()===name))throw Error("属性已存在。");
  }
  if(remove&&prop) return raw.slice(0,prop.line.start)+raw.slice(prop.line.after);
  if(/[\r\n]/.test(value))throw Error("此处只支持单行 YAML 值。");
  if(prop)return raw.slice(0,prop.valueStart)+value+prop.comment+raw.slice(prop.line.end);
  const br=lineSeparator(raw), text=name+": "+value+br;
  if(matter)return raw.slice(0,matter.last.start)+text+raw.slice(matter.last.start);
  const offset=raw.startsWith("\ufeff")?1:0;
  return raw.slice(0,offset)+"---"+br+text+"---"+br+br+raw.slice(offset);
}

export function tableCells(raw) {
  const segments=raw.split(/(?<!\\)\|/);
  if(!segments[0].trim())segments.shift();
  if(segments.length&&!segments.at(-1).trim())segments.pop();
  return segments.map(cell=>cell.trim());
}

export function parseMarkdown(raw) {
  const lines=markdownLines(raw), matter=frontMatter(raw), blocks=[];
  let i=matter?.count||0;
  while(i<lines.length){
    const line=lines[i];
    const fenced=line.raw.match(/^([ \t]{0,3})(\x60{3,}|~{3,})[ \t]*(.*)$/);
    if(fenced){
      let close=i+1;
      for(;close<lines.length;close++){
        const end=lines[close].raw.trim();
        if(end.length>=fenced[2].length&&[...end].every(char=>char===fenced[2][0]))break;
      }
      const finish=lines[Math.min(close,lines.length-1)], hasClose=close<lines.length;
      const textEnd=hasClose&&close>i+1?lines[close-1].end:hasClose?line.after:finish.end;
      blocks.push({kind:"code",start:line.start,end:finish.end,after:finish.after,from:line.after,to:textEnd,text:raw.slice(line.after,textEnd),language:fenced[3],emptyFence:hasClose&&close===i+1});
      i=close+1;continue;
    }
    if(line.raw.includes("|")&&lines[i+1]?.raw.includes("|")&&tableCells(lines[i+1].raw).length&&tableCells(lines[i+1].raw).every(cell=>/^:?-{3,}:?$/.test(cell))){
      let end=i+2;
      while(lines[end]?.raw.includes("|")&&lines[end].raw.trim())end++;
      blocks.push({kind:"table",start:line.start,end:lines[end-1].end,after:lines[end-1].after,lines:lines.slice(i,end)});
      i=end;continue;
    }
    const type=lineKind(line.raw);
    blocks.push({...type,start:line.start,end:line.end,after:line.after,from:line.start+type.prefix.length,to:line.end});
    i++;
  }
  if(!blocks.length)blocks.push({kind:"p",text:"",prefix:"",start:raw.length,end:raw.length,after:raw.length,from:raw.length,to:raw.length,virtual:true});
  return {blocks,matter};
}

function safeTarget(url){
  if(/^(?:javascript|data|vbscript):/i.test(url)||url.startsWith("//"))return "";
  return url;
}

function markdownImage(url,label){
  return '<img class="md-image" data-md-asset="'+esc(url)+'" alt="'+esc(label)+'" draggable="false" tabindex="0" role="button" aria-label="'+esc(label||"图片")+'，预览">';
}

function activeImages(text){
  let markup="";
  for(const [,image,label,target] of text.matchAll(inlinePattern)){
    if(!image)continue;
    const url=safeTarget(target.replace(/^<|>$/g,""));
    if(url&&!/^[a-z]+:/i.test(url))markup+=markdownImage(url,label);
  }
  return markup;
}

function reuseMarkdownImages(current,next){
  const byPath=new Map();
  for(const image of current.querySelectorAll("img[data-md-asset]")){
    const path=image.dataset.mdAsset;
    if(!byPath.has(path))byPath.set(path,[]);
    byPath.get(path).push(image);
  }
  for(const placeholder of next.querySelectorAll("img[data-md-asset]")){
    const existing=byPath.get(placeholder.dataset.mdAsset)?.shift();
    if(!existing)continue;
    existing.alt=placeholder.alt;
    existing.setAttribute("aria-label",placeholder.getAttribute("aria-label"));
    placeholder.replaceWith(existing);
  }
}

function inlines(text,interactive=true){
  let cursor=0,html="";
  const part=(offset,content)=>'<span data-md-offset="'+offset+'">'+content+'</span>';
  for(const match of text.matchAll(inlinePattern)){
    if(cursor<match.index)html+=part(cursor,esc(text.slice(cursor,match.index)));
    cursor=match.index+match[0].length;
    const [,image,label,target,wiki,code,codeText,style,styled]=match;
    if(!interactive&&(wiki||target)){
      html+=esc(wiki?wiki.split("|").at(-1):label);
      continue;
    }
    if(wiki)html+=part(match.index+2+Math.max(0,wiki.lastIndexOf("|")+1),button("md-follow",esc(wiki.split("|").at(-1)),{value:wiki.split("|")[0],cls:"md-link"}));
    else if(code)html+=part(match.index+code.length,"<code>"+esc(codeText)+"</code>");
    else if(style){
      const tag=style==="~~"?"s":style.length===2?"strong":"em";
      html+=part(match.index+style.length,"<"+tag+">"+esc(styled)+"</"+tag+">");
    }else{
      const url=safeTarget(target.replace(/^<|>$/g,""));
      if(!url)html+=part(match.index,esc(match[0]));
      else if(image&&!/^[a-z]+:/i.test(url))html+=markdownImage(url,label);
      else if(image)html+='<span class="muted">'+icon("image",14)+" "+esc(label)+"</span>";
      else html+=part(match.index+1,button("md-follow",esc(label),{value:url,cls:"md-link"}));
    }
  }
  return html+(cursor<text.length?part(cursor,esc(text.slice(cursor))):"");
}

function clipboardEdges(blocks,start,end){
  function edge(offset,isStart){
    const block=blocks.find(({from,to})=>isStart?offset>=from&&offset<to:offset>from&&offset<=to);
    if(!block||block.kind==="code")return null;
    for(const match of block.text.matchAll(inlinePattern)){
      const [,image,label,target,wiki,code,codeText,style,styled]=match;
      if(image||target&&!safeTarget(target.replace(/^<|>$/g,"")))continue;
      const labelText=wiki?wiki.split("|").at(-1):code?codeText:style?styled:label;
      const tokenStart=block.from+match.index,tokenEnd=tokenStart+match[0].length;
      const from=tokenStart+(wiki?2+Math.max(wiki.lastIndexOf("|")+1,0):code?.length??style?.length??1);
      const to=from+labelText.length;
      if(isStart?offset>=from&&offset<to:offset>from&&offset<=to)return {tokenStart,tokenEnd,from,to};
    }
    return null;
  }
  return [edge(start,true),edge(end,false)];
}

function selectionBounds(blocks,anchor,focus){
  let start=Math.min(anchor,focus),end=Math.max(anchor,focus);
  if(start===end)return {start,end};
  for(const block of blocks){
    if(!["ol","ul","task"].includes(block.kind))continue;
    if(start>=block.from&&start<block.to){
      const [left,right]=clipboardEdges([block],start,end);
      const startsAtText=start===block.from||(left?.tokenStart===block.from&&start===left.from);
      const endsAtText=end>=block.to||(right?.tokenEnd===block.to&&end===right.to);
      if(startsAtText&&endsAtText){start=block.start;end=Math.max(end,block.to);}
    }
    if(end===block.from&&start<block.start)end=block.start;
  }
  return {start,end};
}

export function markdownClipboardText(raw,blocks,start,end){
  ({start,end}=selectionBounds(blocks,start,end));
  const [left,right]=clipboardEdges(blocks,start,end);
  return (left?raw.slice(left.tokenStart,left.from):"")+raw.slice(start,end)+(right?raw.slice(right.to,right.tokenEnd):"");
}

function properties(matter,editable,open) {
  if(!matter)return "";
  return '<details class="properties md-properties" '+(open!==false?"open":"")+'><summary>属性</summary>'+
    matter.props.map((prop,index)=>'<div class="md-property"><span>'+esc(prop.name)+'</span>'+
      (editable?'<input class="field" data-md-property="'+index+'" aria-label="'+esc(prop.name)+'" value="'+esc(prop.value)+'">'+button("md-property-delete","删除",{value:index,cls:"text-button danger"}):'<span>'+esc(prop.value)+'</span>')+'</div>').join("")+
    (editable?button("md-property-new","＋ 添加属性",{cls:"text-button"}):"")+
    '</details>';
}

function gridMarkup(block,index,editable,interactive=true) {
  const matrix=block.lines.filter((_,i)=>i!==1).map(line=>tableCells(line.raw));
  const count=matrix[0].length;
  const row=(cells,rowIndex)=>"<tr>"+[...Array(count)].map((_,col)=>{
    const tag=rowIndex===0?"th":"td";
    const body=editable?'<input data-md-cell="'+index+','+rowIndex+','+col+'" aria-label="表格第 '+(rowIndex+1)+' 行第 '+(col+1)+' 列" value="'+esc(cells[col]?.replace(/\\\|/g,"|")||"")+'">':inlines(cells[col]||"",interactive);
    return "<"+tag+">"+body+"</"+tag+">";
  }).join("")+"</tr>";
  return '<div class="md-table"><table><thead>'+row(matrix[0],0)+'</thead><tbody>'+matrix.slice(1).map((cells,i)=>row(cells,i+1)).join("")+
    '</tbody></table>'+(editable?'<div class="md-table-actions">'+button("md-table-row","＋ 添加行",{value:index,cls:"text-button"})+button("md-table-col","＋ 添加列",{value:index,cls:"text-button"})+
      button("md-table-drop-row","删除当前行",{value:index,cls:"text-button"})+button("md-table-drop-col","删除当前列",{value:index,cls:"text-button"})+'</div>':"")+"</div>";
}

function blockValue(block){return block.kind==="code"?block.text.replace(/\r\n?/g,"\n"):block.text;}
function blockInput(block,index,spellCheck){
  const field='<textarea rows="1" class="md-line-input" data-md-edit="'+index+'" aria-label="'+esc(blockById.get(block.kind)?.[1]||"Markdown 正文")+'" spellcheck="'+(spellCheck!==false&&block.kind!=="code")+'">\n'+esc(blockValue(block))+'</textarea>';
  return block.kind==="code"?'<span class="md-language">'+esc(block.language||"代码")+'</span>'+field:field;
}

function blockMarkup(block,index,{editable,active,folded,spellCheck,interactive=true}={}) {
  const {kind,text="",prefix=""}=block;
  let mark="";
  if(kind==="task")mark='<input class="md-check" type="checkbox" aria-label="完成任务" data-md-check="'+index+'" '+(block.checked?"checked":"")+(editable?"":" disabled")+'>';
  const depth=indentWidth(prefix);
  if(["ul","ol"].includes(kind))mark='<span class="md-list-marker">'+(kind==="ul"?(depth%8===0?"•":"◦"):esc(prefix.trim()))+'</span>';
  const indent=Math.min(36,depth)*6;
  let body;
  if(kind==="table")body=gridMarkup(block,index,editable,interactive);
  else if(kind==="hr")body="<hr>";
  else if(editable&&active)body=blockInput(block,index,spellCheck)+(kind==="code"?"":'<div class="md-active-images">'+activeImages(text)+'</div>');
  else if(kind==="code")body='<pre><span class="md-language">'+esc(block.language||"代码")+'</span><code data-md-offset="0">'+esc(text||" ")+'</code></pre>';
  else body='<div class="md-rendered">'+(inlines(text,interactive)||"&nbsp;")+'</div>';
  if(interactive&&kind==="code"&&block.language?.split(/\s+/)[0].toLowerCase()==="mermaid"){
    body+='<div class="md-diagram" data-mermaid="'+esc(text)+'" aria-live="polite"></div>';
  }
  return '<div class="md-block md-kind-'+kind+'" '+(interactive?'data-md-index="'+index+'" ':"")+'style="--indent:'+indent+'px" '+(folded?"hidden":"")+'>'+
    (editable?'<div class="md-gutter">'+button("md-plus","＋",{value:index,title:"插入块"})+button("md-block-menu","⋮⋮",{value:index,title:"块操作"})+'</div>':"")+
    mark+'<div class="md-block-content">'+body+'</div></div>';
}

export function markdownMessage(raw){
  return parseMarkdown(raw).blocks.map((block,index)=>blockMarkup(block,index,{interactive:false})).join("");
}

export function markdownHeadingLabel(text){
  const label=document.createElement("template");
  label.innerHTML=inlines(text.replace(/[ \t]+#+[ \t]*$/,""),false);
  return label.content.textContent.trim();
}

export function markdownView(raw,ui,editable) {
  const {blocks,matter}=parseMarkdown(raw);
  if(editable&&ui.mdTail)appendEditingTail(blocks,raw);
  let level=0;
  return '<section id="markdown-editor" class="md-document" aria-label="Markdown 正文">'+properties(matter,editable,ui.mdProps)+
    '<div id="markdown-blocks" tabindex="-1">'+blocks.map((block,index)=>{
      const headline=/^h([1-6])$/.exec(block.kind);
      if(headline&&level>=Number(headline[1]))level=0;
      const markup=blockMarkup(block,index,{editable,active:ui.mdActive===index,folded:Boolean(level),spellCheck:ui.spellCheck});
      if(headline&&ui.mdFold?.includes(index)&&!level)level=Number(headline[1]);
      return markup;
    }).join("")+'</div></section>';
}

function appendEditingTail(blocks,raw){
  if(blocks.at(-1)?.kind!=="p"||blocks.at(-1).text!==""){
    blocks.push({kind:"p",text:"",prefix:"",start:raw.length,end:raw.length,after:raw.length,from:raw.length,to:raw.length,virtual:true});
  }
}

export function markdownMenuRows(query){
  const normalized=query.trim().toLowerCase();
  if(!normalized){
    const layout=[["h1","H1"],["h2","H2"],["h3","H3"],["h4","H4"],["h5","H5"],["ol","1≡"],
      ["ul","•≡"],["task","☑"],["code","{}"],["quote","❝"],["hr","╌"],["link","↗"]];
    return '<span class="slash-label">基础</span><div class="slash-grid">'+layout.map(([kind,label])=>
      button("md-insert",esc(label),{value:kind,title:blockById.get(kind)?.[1]||({"h4":"四级标题","h5":"五级标题",link:"链接"}[kind]),cls:"menu-row slash-tile"})).join("")+
      '</div><span class="slash-label">常用</span>'+["task","image","table","file"].map(kind=>menuRow("md-insert",blockById.get(kind)[1],kind)).join("");
  }
  return markdownBlocks.filter(([kind,label])=>kind.includes(normalized)||label.includes(normalized)).map(([kind,label])=>menuRow("md-insert",label,kind)).join("");
}

function replaceText(raw,from,to,text) {
  return raw.slice(0,from)+text+raw.slice(to);
}

export function editMarkdownBlock(raw,index,text) {
  const blocks=parseMarkdown(raw).blocks;
  if(index===blocks.length)appendEditingTail(blocks,raw);
  const block=blocks[index];
  if(!block)return raw;
  const br=lineSeparator(raw);
  if(block.kind==="code"){
    const oldLines=markdownLines(block.text), typed=text.split("\n");
    const replacement=typed.map((line,i)=>line+(i<typed.length-1?oldLines[i]?.break||br:"")).join("");
    const before=block.from===block.end&&!raw.slice(block.start,block.from).includes(br)&&replacement?br:"";
    return replaceText(raw,block.from,block.to,before+replacement+(block.emptyFence&&replacement?br:""));
  }
  const boundary=block.virtual&&raw.length>1&&!raw.endsWith(br)&&text?br+br:"";
  return replaceText(raw,block.from,block.to,boundary+text.replace(/\n/g,br+block.prefix));
}

export function shiftMarkdownIndent(raw,index,outdent=false) {
  const {blocks}=parseMarkdown(raw), block=blocks[index];
  if(!block||!nestingKinds.test(block.kind)||!block.text.trim())return raw;
  const depth=indentWidth(block.prefix);
  let previous=index-1;
  for(;previous>=0;previous--){
    const sibling=blocks[previous];
    if(sibling.kind==="p"&&!sibling.text.trim())continue;
    if(indentWidth(sibling.prefix||"")<=depth)break;
  }
  const sibling=blocks[previous];
  const move=outdent?depth>0:!!sibling&&indentWidth(sibling.prefix||"")===depth&&nestingKinds.test(sibling.kind)&&depth<36;
  if(!move)return raw;
  let end=index+1;
  for(;end<blocks.length;end++){
    const following=blocks[end];
    if(following.kind==="p"&&!following.text.trim())continue;
    if(indentWidth(following.prefix||"")<=depth)break;
  }
  let next=raw;
  for(const item of blocks.slice(index,end).reverse()){
    if(item.kind==="p"&&!item.text.trim())continue;
    const indent=indentChars(item.prefix||"");
    const replacement=outdent?indent.replace(/^(?: {1,4}|\t)/,""):"    "+indent;
    next=replaceText(next,item.start,item.start+indent.length,replacement);
  }
  return next;
}

function rowText(values){return "| "+values.join(" | ")+" |";}
export function changeMarkdownTable(raw,index,command,row=0,col=0,value=""){
  const block=parseMarkdown(raw).blocks[index];
  if(block?.kind!=="table")return raw;
  const data=block.lines.map(line=>tableCells(line.raw));
  if(command==="cell"){
    const actual=row===0?0:row+1;
    const cells=[...Array(data[0].length)].map((_,j)=>data[actual]?.[j]||"");
    cells[col]=value.replace(/\|/g,"\\|").replace(/[\r\n]/g," ");
    return replaceText(raw,block.lines[actual].start,block.lines[actual].end,rowText(cells));
  }
  const br=lineSeparator(raw);
  if(command==="add-row")return replaceText(raw,block.end,block.end,br+rowText(data[0].map(()=>"")));
  if(command==="drop-row"&&row>0&&data[row+1]){
    const line=block.lines[row+1];
    return line.break?replaceText(raw,line.start,line.after,""):replaceText(raw,block.lines[row].end,line.end,"");
  }
  if(command==="drop-col"&&data[0].length<2)return raw;
  if(command==="add-col"||command==="drop-col"){
    if(command==="add-col")data.forEach((cells,i)=>cells.push(i===1?"---":i===0?"标题":""));
    else data.forEach(cells=>cells.splice(col,1));
    return replaceText(raw,block.start,block.end,data.map((cells,i)=>rowText(cells)+(i<data.length-1?(block.lines[i].break||br):"")).join(""));
  }
  return raw;
}

function trigger(text){
  const normalized=text.replace(/[＃－＋＊＞｜．｀]/g,c=>String.fromCharCode(c.charCodeAt(0)-65248)).replace("》",">").replace("【】","[]").replace("——","-").replace("···",ticks.repeat(3));
  return /^(#{1,6}|[-*+>]|[0-9]+[.)。]|\[\s?\]) $/.test(normalized)?normalized.replace(/。 /,". ").replace(/^\[\s?\] /,"- [ ] "):null;
}

export function mountMarkdown(root,ui,actions) {
  if(!root)return null;
  let context=null, cell=null, pendingInput=null;
  let selection=null,pointer=null,selectionInput=null,diagramTimer;
  const stage=root.querySelector("#markdown-blocks");
  const pane=root.closest(".pane");
  const blocks=()=>{
    const raw=actions.raw(), list=parseMarkdown(raw).blocks;
    if(ui.mdTail)appendEditingTail(list,raw);
    return list;
  };
  function focusSelection(){
    if(!selectionInput||!selectionInput.isConnected){
      selectionInput=document.createElement("textarea");
      selectionInput.className="md-selection-input";
      selectionInput.setAttribute("aria-label","替换所选 Markdown 正文");
      const node=stage.querySelector(".md-block-selected");
      selectionInput.style.top=(node?.offsetTop||0)+"px";
      stage.append(selectionInput);
    }
    selectionInput.focus({preventScroll:true});
  }
  function selectionClasses(data){
    const ordered=selection&&selection.start!==selection.end?[Math.min(selection.start,selection.end),Math.max(selection.start,selection.end)]:null;
    stage.classList.toggle("md-range-active",Boolean(ordered));
    data=ordered?(data??blocks()):[];
    const ranges=[];
    for(const host of stage.children){
      const block=data[Number(host.dataset.mdIndex)];
      const selected=block&&!host.hidden&&block.after>ordered[0]&&block.start<ordered[1];
      host.classList.toggle("md-block-selected",Boolean(selected));
      host.classList.toggle("md-break-selected",Boolean(selected&&block.text===""&&block.after>block.end&&ordered[1]>block.end));
      if(!selected)continue;
      const from=block.from??block.start;
      const marker=host.querySelector(".md-list-marker");
      if(marker&&ordered[0]<from){
        const range=document.createRange();
        range.selectNodeContents(marker);
        ranges.push(range);
      }
      const offset=position=>block.kind==="code"?block.text.slice(0,Math.max(0,position-from)).replace(/\r\n?/g,"\n").length:position-from;
      const start=offset(ordered[0]),end=offset(ordered[1]);
      for(const segment of host.querySelectorAll("[data-md-offset]")){
        const walker=document.createTreeWalker(segment,NodeFilter.SHOW_TEXT);
        let position=Number(segment.dataset.mdOffset),node;
        while((node=walker.nextNode())){
          const first=Math.max(0,start-position),last=Math.min(node.length,end-position);
          if(first<last){
            const range=document.createRange();
            range.setStart(node,first);range.setEnd(node,last);
            ranges.push(range);
          }
          position+=node.length;
        }
      }
    }
    if(CSS.highlights){
      CSS.highlights.delete("note-markdown-selection");
      if(ranges.length){
        const highlight=new Highlight();
        for(const range of ranges)highlight.add(range);
        CSS.highlights.set("note-markdown-selection",highlight);
      }
    }else{
      stage.querySelector(".md-selection-overlay")?.remove();
      if(!ranges.length)return;
      const origin=stage.getBoundingClientRect(),layer=document.createElement("div");
      layer.className="md-selection-overlay";
      layer.setAttribute("aria-hidden","true");
      for(const range of ranges){
        for(const rect of range.getClientRects()){
          const mark=document.createElement("span");
          Object.assign(mark.style,{left:rect.left-origin.left+"px",top:rect.top-origin.top+"px",width:rect.width+"px",height:rect.height+"px"});
          layer.append(mark);
        }
      }
      stage.append(layer);
    }
  }
  function replaceSelection(text,{clipboard=false}={}){
    const range=selection;
    if(!range)return false;
    selection=null;
    const raw=actions.raw();
    let start=Math.min(range.start,range.end),end=Math.max(range.start,range.end),trailing=0;
    if(clipboard){
      const [left,right]=clipboardEdges(blocks(),start,end);
      if(left&&right&&left.tokenStart===right.tokenStart){
        const prefix=raw.slice(left.tokenStart,left.from),suffix=raw.slice(right.to,right.tokenEnd);
        if(text.length>=prefix.length+suffix.length&&text.startsWith(prefix)&&text.endsWith(suffix))text=text.slice(prefix.length,-suffix.length);
        if(!text&&start===left.from&&end===right.to){start=left.tokenStart;end=right.tokenEnd;}
      }else{
        if(left){
          if(start===left.from)start=left.tokenStart;
          else text=raw.slice(left.to,left.tokenEnd)+text;
        }
        if(right){
          if(end===right.to)end=right.tokenEnd;
          else{
            const opening=raw.slice(right.tokenStart,right.from);
            text+=opening;trailing=opening.length;
          }
        }
      }
    }
    write(replaceText(raw,start,end,text));
    const next=blocks();
    const offset=start+text.length-trailing;
    const index=Math.max(0,next.findLastIndex(block=>block.start<=offset));
    const block=next[index];
    paint(index,[Math.min(blockValue(block)?.length||0,Math.max(0,offset-(block.from??block.start)))]);
    return true;
  }
  function domOffset(host,node,offset,block){
    const element=node.nodeType===Node.ELEMENT_NODE?node:node.parentElement;
    const segment=element?.closest("[data-md-offset]");
    const rendered=host.querySelector(".md-rendered");
    if(segment&&host.contains(segment)){
      const range=document.createRange();
      range.selectNodeContents(segment);range.setEnd(node,offset);
      const local=Number(segment.dataset.mdOffset)+range.toString().length;
      return (block.from??block.start)+rawOffset(blockValue(block),block.text,local);
    }
    if(!rendered?.contains(node))return null;
    if(offset===0)return block.from??block.start;
    if(node===rendered&&offset===rendered.childNodes.length)return block.to??block.end;
    return null;
  }
  function nativeRange(data){
    const native=document.getSelection();
    if(!native?.rangeCount||native.isCollapsed)return null;
    const range=native.getRangeAt(0);
    const boundary=(node,offset)=>{
      const host=(node.nodeType===Node.ELEMENT_NODE?node:node.parentElement)?.closest("[data-md-index]");
      const block=host&&stage.contains(host)?data[Number(host.dataset.mdIndex)]:null;
      return block&&textKinds.test(block.kind)?domOffset(host,node,offset,block):null;
    };
    const start=boundary(range.startContainer,range.startOffset),end=boundary(range.endContainer,range.endOffset);
    return start!==null&&end!==null&&start<end?selectionBounds(data,start,end):null;
  }
  function clipboardRange(data,target){
    if(target?.matches?.("[data-md-cell],[data-md-check]"))return null;
    if(target?.matches?.("[data-md-edit]")&&stage.contains(target)&&target.selectionStart!==target.selectionEnd){
      const block=data[Number(target.dataset.mdEdit)];
      if(!block)return null;
      const from=block.from??block.start;
      const start=from+rawOffset(blockValue(block),block.text,target.selectionStart);
      const end=from+rawOffset(blockValue(block),block.text,target.selectionEnd);
      return selectionBounds(data,start,end);
    }
    if(selection&&selection.start!==selection.end){
      return {start:Math.min(selection.start,selection.end),end:Math.max(selection.start,selection.end)};
    }
    return nativeRange(data);
  }
  function holdClipboardRange(range,target){
    if(!actions.editable||selection||target?.matches?.("[data-md-edit]"))return;
    selection=range;
    document.getSelection()?.removeAllRanges();
    selectionClasses();focusSelection();
  }
  function deleteSelection(){
    if(!actions.editable)return false;
    if(!selection||selection.start===selection.end)selection=nativeRange(blocks());
    if(!selection)return false;
    document.getSelection()?.removeAllRanges();
    return replaceSelection("");
  }
  function selectAll(){
    if(!actions.editable)return false;
    selection={start:blocks()[0]?.start??0,end:actions.raw().length};
    document.getSelection()?.removeAllRanges();
    if(stage.querySelector("[data-md-edit]"))paint(null);else selectionClasses();
    focusSelection();
    return true;
  }
  function rawPosition(host,x,y,data){
    const index=Number(host?.dataset.mdIndex), block=data[index];
    if(!block)return null;
    const text=host.querySelector(".md-block-content");
    const textLeft=text.getBoundingClientRect().left;
    if(["ol","ul","task"].includes(block.kind)&&x<textLeft)return block.start;
    const input=host.querySelector("[data-md-edit]");
    if(input){
      const local=input.selectionDirection==="backward"?input.selectionStart:input.selectionEnd;
      return (block.from??block.start)+rawOffset(blockValue(block),block.text,local);
    }
    const caret=document.caretRangeFromPoint?.(x,y);
    const offset=caret?domOffset(host,caret.startContainer,caret.startOffset,block):null;
    if(offset!==null)return offset;
    return x<=textLeft?block.from??block.start:block.end;
  }
  function rawOffset(normalized,raw,offset){
    if(!raw||normalized===raw)return Math.min(offset,raw?.length||0);
    let rawIndex=0;
    for(let index=0;index<offset&&rawIndex<raw.length;index++,rawIndex++)if(raw[rawIndex]==="\r"&&raw[rawIndex+1]==="\n")rawIndex++;
    return rawIndex;
  }
  function resize(input){
    input.style.height="0";
    input.style.height=Math.max(26,input.scrollHeight)+"px";
  }
  function bookmark(){
    const field=stage.querySelector("[data-md-edit]");
    return field?{kind:"md",index:Number(field.dataset.mdEdit),start:field.selectionStart,end:field.selectionEnd}:null;
  }
  function write(next,edit={cursor:bookmark()}){
    const raw=actions.raw();
    if(next===raw)return false;
    actions.change(next,edit);
    return true;
  }
  function paint(index,selection){
    ui.mdActive=Number.isInteger(index)?index:null;
    const markup=markdownView(actions.raw(),{...ui,spellCheck:actions.spellCheck},actions.editable);
    const scratch=document.createElement("template");
    scratch.innerHTML=markup;
    const next=document.adoptNode(scratch.content.querySelector("#markdown-blocks"));
    reuseMarkdownImages(stage,next);
    stage.replaceChildren(...next.children);
    actions.refreshImages?.();
    void renderDiagrams(stage);
    selectionClasses();
    const field=stage.querySelector('[data-md-edit="'+index+'"]');
    if(field){
      resize(field);
      if(selection!==undefined){field.focus({preventScroll:true});field.setSelectionRange(selection[0],selection[1]??selection[0]);}
      if(actions.typewriter&&selection!==undefined)field.scrollIntoView({block:"center"});
    }
  }
  function activate(index,offset,end=offset){
    const block=blocks()[index];
    if(!block||!actions.editable||!textKinds.test(block.kind))return;
    const start=offset??blockValue(block).length;
    if(ui.mdActive!==index||!stage.querySelector("[data-md-edit]")) paint(index,[start,end??start]);
    else{
      const field=stage.querySelector("[data-md-edit]");
      field.focus({preventScroll:true});
      if(offset!==undefined)field.setSelectionRange(start,end??start);
    }
  }
  function format(kind,index=ui.mdActive,useContext=false,attachment){
    const raw=actions.raw(), block=blocks()[index];
    if(!block||!actions.editable)return;
    const br=lineSeparator(raw), input=stage.querySelector("[data-md-edit]");
    const text=block.text||"";
    const point=useContext&&context?.index===index?context.from:input?.selectionStart??text.length;
    const to=useContext&&context?.index===index?context.to:input?.selectionEnd??point;
    let next,caret=0;
    if(attachment){
      const escaped=attachment.name.replace(/[[\]]/g,"\\$&");
      const tag=(kind==="image"?"!":"")+"["+escaped+"](<"+attachment.url+">)";
      if(block.kind!=="p"&&block.kind!=="code")return;
      const before=block.virtual&&raw.length>1&&!raw.endsWith(br)?br:"";
      next=replaceText(raw,block.from+point,block.from+to,before+tag);caret=point+tag.length;
    }else if(["bold","italic","strike","inline-code","link"].includes(kind)){
      if(!textKinds.test(block.kind)||block.kind==="code")return;
      const marker={bold:"**",italic:"*",strike:"~~","inline-code":ticks,link:"["}[kind];
      const suffix=kind==="link"?"](https://)":marker;
      const selected=text.slice(point,to);
      const wrapped=text.slice(Math.max(0,point-marker.length),point)===marker&&text.slice(to,to+suffix.length)===suffix;
      next=wrapped?replaceText(raw,block.from+point-marker.length,block.from+to+suffix.length,selected):replaceText(raw,block.from+point,block.from+to,marker+selected+suffix);
      const start=wrapped?point-marker.length:point+marker.length;
      if(write(next))paint(index,[start,start+selected.length]);
      return;
    }else{
      const remaining=useContext?text.slice(0,point)+text.slice(to):text;
      const prefix=kind==="indent"?"  "+block.prefix:kind==="outdent"?block.prefix.replace(/^(?: {1,2}|\t)/,""):
        blockById.get(kind)?.[2]??(kind.startsWith("h")?"#".repeat(Number(kind[1]))+" ":"");
      const content=kind==="code"?prefix+br+remaining+br+prefix:kind==="table"?prefix+br+"| --- | --- |"+br+"| "+remaining.replace(/\|/g,"\\|")+" |  |":
        kind==="hr"?prefix+br+(remaining?br+remaining:""):prefix+remaining;
      const before=block.virtual&&raw.length>1&&!raw.endsWith(br)?br:"";
      next=replaceText(raw,block.start,block.end,before+content);
      caret=useContext?0:point;
    }
    context=null;
    if(write(next))paint(kind==="hr"?index+1:index,[caret,useContext?caret:to]);
  }
  function slash(index,useSelection=false){
    const input=stage.querySelector('[data-md-edit="'+index+'"]');
    const match=input?.value.slice(0,input.selectionStart).match(/^[ \t]*([/、])([^/、\n]*)$/);
    if(!input||(!match&&!useSelection))return false;
    const from=match?match.index+match[0].indexOf(match[1]):input.selectionStart;
    context={index,from,to:input.selectionEnd};
    actions.slash(match?.[2]||"",input.getBoundingClientRect(),index);
    return true;
  }
  stage.addEventListener("pointerdown",event=>{
    if(event.button!==0||event.target.closest("button,input,select"))return;
    selection=null;selectionInput?.remove();selectionInput=null;selectionClasses();
    const host=event.target.closest("[data-md-index]");
    const data=host?blocks():[];
    pointer=host?{host,data,offset:rawPosition(host,event.clientX,event.clientY,data),start:null}:null;
    if(pointer)document.addEventListener("pointerup",finishPointer,{once:true});
  });
  (pane||stage).addEventListener("pointermove",event=>{
    if(!pointer||(event.buttons&1)===0)return;
    let host=document.elementFromPoint(event.clientX,event.clientY)?.closest("[data-md-index]");
    const below=event.clientY>stage.getBoundingClientRect().bottom;
    if(!below&&(!host||!stage.contains(host)))return;
    if(host===pointer.host&&pointer.start===null)return;
    if(pointer.start===null){
      const input=pointer.host.querySelector("[data-md-edit]");
      if(input){
        const block=pointer.data[Number(pointer.host.dataset.mdIndex)];
        const offset=input.selectionDirection==="backward"?input.selectionEnd:input.selectionStart;
        pointer.start=block.from+rawOffset(blockValue(block),block.text,offset);
      }else pointer.start=pointer.offset;
      if(stage.querySelector("[data-md-edit]")){
        paint(null);
        host=document.elementFromPoint(event.clientX,event.clientY)?.closest("[data-md-index]");
      }
    }
    const end=below?actions.raw().length:host&&stage.contains(host)?rawPosition(host,event.clientX,event.clientY,pointer.data):null;
    if(pointer.start!==null&&end!==null){
      const range=selectionBounds(pointer.data,pointer.start,end);
      selection=range.start===range.end?null:range;
      selectionClasses(pointer.data);
    }
  });
  function finishPointer(){
    if(!root.isConnected)return;
    if(!selection&&pointer&&!pointer.host.querySelector("[data-md-edit]")){
      const range=nativeRange(pointer.data);
      const first=pointer.data[Number(pointer.host.dataset.mdIndex)];
      if(range&&first&&["ol","ul","task"].includes(first.kind)&&range.start===first.start)selection=range;
    }
    if(selection&&selection.start!==selection.end){
      document.getSelection()?.removeAllRanges();selectionClasses(pointer?.data);focusSelection();
    }
    pointer=null;
  }
  stage.addEventListener("click",event=>{
    if(selection&&selection.start!==selection.end)return;
    if(!document.getSelection()?.isCollapsed)return;
    if(event.target.closest("button,input,textarea,a,img[data-md-asset]"))return;
    const host=event.target.closest("[data-md-index]");
    if(!host)return;
    const index=Number(host.dataset.mdIndex);
    const rendered=host.querySelector(".md-rendered");
    let offset;
    if(rendered){
      const caret=document.caretRangeFromPoint?.(event.clientX,event.clientY);
      if(caret&&rendered.contains(caret.startContainer)&&rendered.textContent===blocks()[index].text){
        const prefix=document.createRange();prefix.selectNodeContents(rendered);prefix.setEnd(caret.startContainer,caret.startOffset);offset=prefix.toString().length;
      }
    }
    activate(index,offset);
  });
  pane?.addEventListener("click",event=>{
    if(!actions.editable||event.button!==0||event.target.closest("button,input,textarea,select,a,[role=dialog],.comments,.find-panel,.history-panel,.properties"))return;
    if(!document.getSelection()?.isCollapsed||selection)return;
    const visible=[...stage.querySelectorAll("[data-md-index]:not([hidden])")];
    const data=blocks();
    const lastText=visible.findLast(host=>{
      const block=data[Number(host.dataset.mdIndex)];
      return block?.kind!=="p"||block.text.trim();
    });
    if(!lastText)return;
    const rect=lastText.getBoundingClientRect(), page=root.getBoundingClientRect();
    if(event.clientY<rect.bottom||event.clientX<page.left||event.clientX>page.right)return;
    pointer=null;actions.dismissSlash();
    const index=Number(lastText.dataset.mdIndex), block=data[index];
    if(event.clientY<=rect.bottom+Math.max(30,parseFloat(getComputedStyle(root).fontSize)*2.2)||!textKinds.test(block.kind)){
      ui.mdTail=true;
      paint(blocks().length-1,[0]);
    }else activate(index,blockValue(block).length);
  });
  stage.addEventListener("focusin",event=>{
    if(event.target.dataset.mdCell)cell=event.target.dataset.mdCell.split(",").map(Number);
  });
  function edit(input,composition=false){
    const previous=pendingInput;
    pendingInput=null;
    const index=Number(input.dataset.mdEdit), block=blocks()[index];
    if(!block)return;
    if(block.kind==="code"&&!input.closest(".md-kind-code")){
      write(replaceText(actions.raw(),block.start,block.end,input.value));
      return;
    }
    let position=input.selectionStart;
    if(actions.autoSpace&&["p","h1","h2","h3","ul","ol","task","quote"].includes(block.kind)&&!/[\x60\[\]$]/.test(input.value)){
      const space=text=>text.replace(/(\p{Script=Han})(?=[A-Za-z0-9])|([A-Za-z0-9])(?=\p{Script=Han})/gu,"$1$2 ");
      const spaced=space(input.value);
      if(spaced!==input.value){
        position=space(input.value.slice(0,position)).length;
        input.value=spaced;input.setSelectionRange(position,position);
      }
    }
    const shortcut=block.kind==="p"?trigger(input.value):null;
    const next=editMarkdownBlock(actions.raw(),index,shortcut??input.value);
    const cursor=previous?.input===input?previous.cursor:null;
    const group=!composition&&!shortcut&&cursor?typingGroup(previous.type,"md:"+index,cursor,bookmark()):null;
    if(!write(next,{cursor,group}))return;
    if(block.virtual)ui.mdTail=false;
    const converted=blocks()[index];
    if(converted&&converted.kind!==block.kind&&textKinds.test(converted.kind)){
      paint(index,[Math.max(0,position-(converted.prefix?.length??0)+(block.prefix?.length??0))]);return;
    }
    if(block.virtual){paint(blocks().length-1,[position]);return;}
    if(block.kind==="code"&&block.language?.split(/\s+/)[0].toLowerCase()==="mermaid"){
      clearTimeout(diagramTimer);
      diagramTimer=setTimeout(()=>{
        const diagram=input.closest(".md-block")?.querySelector("[data-mermaid]");
        if(!diagram||!stage.isConnected)return;
        const next=diagram.cloneNode(false);
        delete next.dataset.rendering;next.dataset.mermaid=input.value;
        diagram.replaceWith(next);void renderDiagrams(stage);
      },250);
    }
    resize(input);
    if(input.value.includes("\n")&&block.kind!=="code"){
      const added=input.value.slice(0,position).split("\n").length-1;
      paint(index+added,[input.value.slice(0,position).split("\n").at(-1).length]);return;
    }
    const preview=input.parentElement.querySelector(".md-active-images");
    if(preview){
      const markup=activeImages(input.value);
      if(preview.dataset.markup!==markup){
        const next=document.createElement("template");
        next.innerHTML=markup;
        const content=document.adoptNode(next.content);
        reuseMarkdownImages(preview,content);
        preview.replaceChildren(content);
        preview.dataset.markup=markup;
        actions.refreshImages?.();
      }
    }
    if(!slash(index))actions.dismissSlash();
  }
  stage.addEventListener("beforeinput",event=>{
    if(event.target.dataset.mdEdit!==undefined&&(!event.isComposing||pendingInput?.input!==event.target)){
      pendingInput={input:event.target,cursor:bookmark(),type:event.inputType};
    }
  });
  stage.addEventListener("input",event=>{
    const input=event.target;
    if(input===selectionInput&&selection&&!event.isComposing&&input.value){replaceSelection(input.value);return;}
    if(input.dataset.mdEdit!==undefined&&!event.isComposing)edit(input);
  });
  stage.addEventListener("compositionend",event=>{
    if(event.target===selectionInput&&selection&&event.target.value){replaceSelection(event.target.value);return;}
    if(event.target.dataset.mdEdit!==undefined)edit(event.target,true);
  });
  async function attach(files,host){
    const index=Number(host?.dataset.mdIndex);
    if(!actions.editable||!Number.isInteger(index)||!actions.asset||!files.length)return;
    activate(index);
    const input=stage.querySelector('[data-md-edit="'+index+'"]'), block=blocks()[index];
    if(!input||!["p","h1","h2","h3","ul","ol","task","quote"].includes(block.kind))return;
    const raw=actions.raw(),start=input.selectionStart,end=input.selectionEnd;
    const urls=[];
    for(const file of files){
      const image=/^image\/(?:png|jpeg|gif|webp)$/.test(file.type);
      const prefix=image?"!":"";
      const relative=await actions.asset(file);
      if(!relative||!root.isConnected)return;
      const encoded=relative.split("/").map(encodeURIComponent).join("/");
      urls.push(prefix+"["+file.name.replace(/[[\]]/g,"\\$&")+"](<"+encoded+">)");
    }
    if(actions.raw()!==raw){actions.error("文档在添加附件期间已更改。请重新插入附件。");return;}
    const text=input.value.slice(0,start)+urls.join(" ")+input.value.slice(end);
    if(write(editMarkdownBlock(raw,index,text)))paint(null);
  }
  function clipboard(event){
    const target=event.target;
    if(!stage.contains(target)&&target!==pane&&target!==document.body&&target!==document.documentElement)return;
    if(!event.clipboardData||event.defaultPrevented)return;
    const paste=event.type==="paste";
    if(paste&&!actions.editable)return;
    if(paste&&event.clipboardData.files.length&&stage.contains(target)){
      event.preventDefault();
      void attach([...event.clipboardData.files],target.closest("[data-md-index]")).catch(actions.error);
      return;
    }
    const raw=actions.raw(),data=blocks(),range=clipboardRange(data,target);
    if(!range)return;
    const {start,end}=range;
    if(paste){
      if(!event.clipboardData.types.includes("text/plain"))return;
      const text=event.clipboardData.getData("text/plain").replace(/\r\n?|\n/g,lineSeparator(raw));
      event.preventDefault();
      selection=range;
      document.getSelection()?.removeAllRanges();
      replaceSelection(text,{clipboard:true});
    }else{
      event.preventDefault();
      event.clipboardData.setData("text/plain",markdownClipboardText(raw,data,start,end));
      if(event.type==="cut"&&actions.editable){
        selection=range;
        document.getSelection()?.removeAllRanges();
        replaceSelection("",{clipboard:true});
      }else holdClipboardRange(range,target);
    }
  }
  stage.addEventListener("dragover",event=>{
    if(actions.editable&&event.dataTransfer.types.includes("Files"))event.preventDefault();
  });
  stage.addEventListener("drop",event=>{
    const files=[...event.dataTransfer.files];
    if(!files.length||!actions.editable)return;
    event.preventDefault();
    void attach(files,event.target.closest("[data-md-index]")).catch(actions.error);
  });
  function commitField(input){
    if(!actions.editable||!input||!root.contains(input))return;
    const raw=actions.raw();
    if(input.dataset.mdCheck!==undefined){
      const block=blocks()[Number(input.dataset.mdCheck)];
      if(block)write(replaceText(raw,block.start,block.from,block.prefix.replace(/\[[ xX]\]/,input.checked?"[x]":"[ ]")));
    }
    if(input.dataset.mdCell){
      const [index,row,col]=input.dataset.mdCell.split(",").map(Number);
      write(changeMarkdownTable(raw,index,"cell",row,col,input.value));
    }
    if(input.dataset.mdProperty!==undefined){
      const prop=frontMatter(raw)?.props[Number(input.dataset.mdProperty)];
      if(prop)try{ write(setFrontMatter(raw,prop.name,input.value,{existing:prop.name})); }catch(error){actions.error(error);input.value=prop.value;}
    }
  }
  root.addEventListener("change",event=>commitField(event.target));
  root.querySelector("details")?.addEventListener("toggle",event=>ui.mdProps=event.target.open);
  stage.addEventListener("focusout",event=>{
    if(event.target.dataset.mdEdit===undefined)return;
    const input=event.target,index=Number(input.dataset.mdEdit);
    if(event.relatedTarget?.closest("button, .popup, #find-query, #replace-query"))return;
    setTimeout(()=>{
      if(root.isConnected&&ui.mdActive===index&&document.activeElement!==input&&!document.activeElement?.closest("#markdown-editor, #overlay"))paint(null);
    },0);
  });
  function key(event){
    if(event.isComposing||!actions.editable)return false;
    const input=event.target, index=Number(input.dataset.mdEdit), key=event.key.toLowerCase();
    if(!Number.isInteger(index)&&!input.closest("#markdown-blocks"))return false;
    if(input.matches("[data-md-cell]")&&key==="tab"&&!event.ctrlKey&&!event.altKey){
      const cells=[...input.closest("table").querySelectorAll("[data-md-cell]")];
      const next=cells[cells.indexOf(input)+(event.shiftKey?-1:1)];
      event.preventDefault();
      next?.focus();
      return true;
    }
    if(input.matches("[data-md-cell],[data-md-check]"))return false;
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&key==="a"){
      event.preventDefault();
      return selectAll();
    }
    if(event.ctrlKey&&["home","end"].includes(key)){
      event.preventDefault();
      const list=blocks();
      if(event.shiftKey){
        const block=list[index];
        const start=selection?.start??(block?(block.from??block.start)+rawOffset(blockValue(block),block.text,input.selectionStart):list[0]?.start||0);
        const end=key==="home"?list[0]?.start||0:actions.raw().length;
        const range=selectionBounds(list,start,end);
        selection=start<=end?range:{start:range.end,end:range.start};
        if(stage.querySelector("[data-md-edit]"))paint(null);else selectionClasses();
        focusSelection();return true;
      }
      selection=null;selectionInput?.remove();selectionInput=null;selectionClasses();
      const enabled=list.map((block,index)=>({block,index})).filter(({block})=>textKinds.test(block.kind));
      const content=enabled.filter(({block})=>block.text.trim());
      const choices=content.length?content:enabled;
      const target=key==="home"?choices[0]:choices.at(-1);
      if(target){
        activate(target.index,key==="home"?0:blockValue(target.block).length);
        stage.querySelector('[data-md-edit="'+target.index+'"]')?.scrollIntoView({block:"nearest"});
      }
      return true;
    }
    if((key==="delete"||key==="backspace")&&deleteSelection()){
      event.preventDefault();return true;
    }
    if(selection){
      if(key==="tab"&&!event.ctrlKey&&!event.altKey){event.preventDefault();return true;}
      if(key==="enter"){event.preventDefault();return replaceSelection(lineSeparator(actions.raw()));}
      if(input!==selectionInput&&!event.ctrlKey&&!event.altKey&&event.key.length===1){event.preventDefault();return replaceSelection(event.key);}
      if(["arrowleft","arrowright","arrowup","arrowdown"].includes(key)){
        const offset=key==="arrowleft"||key==="arrowup"?Math.min(selection.start,selection.end):Math.max(selection.start,selection.end);
        const list=blocks();const next=list.findIndex(block=>offset>=block.start&&offset<=block.after);
        selection=null;selectionInput?.remove();selectionInput=null;selectionClasses();
        if(next>=0)activate(next,Math.max(0,offset-(list[next].from??list[next].start)));
        event.preventDefault();return true;
      }
    }
    if(!Number.isInteger(index))return false;
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&["b","i"].includes(key)){
      event.preventDefault();format(key==="b"?"bold":"italic",index);return true;
    }
    const list=blocks(), block=list[index], raw=actions.raw();
    if(!block)return false;
    const point=input.selectionStart,end=input.selectionEnd,br=lineSeparator(raw);
    if(key==="delete"&&point===end&&block.kind==="p"&&!block.text.trim()){
      const start=block.after>block.end?block.start:list[index-1]?.end??block.start;
      if(!block.virtual&&start<block.after){
        event.preventDefault();
        write(replaceText(raw,start,block.after,""));
        paint(Math.min(index,blocks().length-1),[0]);
        return true;
      }
      if(block.virtual&&ui.mdTail){
        event.preventDefault();ui.mdTail=false;
        paint(Math.max(0,index-1));
        return true;
      }
    }
    if(key==="tab"&&!event.ctrlKey&&!event.altKey){
      event.preventDefault();
      if(block.kind==="code"){
        if(event.shiftKey){
          const start=input.value.lastIndexOf("\n",point-1)+1;
          const length=input.value.slice(start).match(/^ {0,4}/)[0].length;
          if(length&&write(editMarkdownBlock(raw,index,replaceText(input.value,start,start+length,""))))paint(index,[Math.max(start,point-length)]);
        }else if(write(editMarkdownBlock(raw,index,replaceText(input.value,point,end,"    "))))paint(index,[point+4]);
      }else if(write(shiftMarkdownIndent(raw,index,event.shiftKey)))paint(index,[point,end]);
      return true;
    }
    if(key==="enter"&&!event.shiftKey&&block.kind==="code"&&!input.closest(".md-kind-code")){
      event.preventDefault();const fence=input.value.match(/^(?:\x60{3,}|~{3,})/)?.[0]||ticks.repeat(3);
      write(replaceText(raw,block.end,block.end,br+br+fence));paint(index,[0]);return true;
    }
    if(key==="enter"&&!event.shiftKey&&block.kind!=="code"){
      event.preventDefault();
      if(block.kind==="p"&&new RegExp("^(?:"+ticks.repeat(3)+"|~{3,})(?:[^"+ticks+"]*)$").test(input.value)){
        const fence=input.value[0].repeat(3);
        write(replaceText(raw,block.end,block.end,br+br+fence));paint(index,[0]);return true;
      }
      if(block.kind==="p"&&/^[|｜]\s*$/.test(input.value)){format("table",index);return true;}
      const indented=/^[ \t]*/.exec(block.prefix)[0];
      let nextPrefix="";
      if(["ul","ol","task","quote"].includes(block.kind)){
        if(!input.value.trim()){format("p",index);return true;}
        nextPrefix=block.kind==="task"?block.prefix.replace(/\[[ xX]\]/,"[ ]"):
          block.kind==="ol"?block.prefix.replace(/\d+/,n=>String(Number(n)+1)):block.prefix;
      }else if(block.kind==="p")nextPrefix=indented;
      const prefix=block.virtual&&raw.length>1&&!raw.endsWith(br)?br:"";
      write(replaceText(raw,block.from+point,block.from+end,prefix+br+nextPrefix));
      paint(index+1,[0]);return true;
    }
    if(key==="backspace"&&point===0&&end===0&&!event.ctrlKey&&block.kind!=="code"){
      if(block.prefix){event.preventDefault();format("p",index);return true;}
      const previous=list[index-1];
      if(actions.backToTitle&&!list.slice(0,index).some(item=>item.text?.trim())){
        event.preventDefault();document.querySelector("#title")?.focus();return true;
      }
      if(previous&&textKinds.test(previous.kind)&&previous.kind!=="code"){
        event.preventDefault();
        write(replaceText(raw,previous.to,block.from,""));paint(index-1,[blockValue(previous).length]);return true;
      }
    }
    if(["arrowup","arrowdown"].includes(key)&&!event.shiftKey&&block.kind!=="code"&&point===end){
      const other=index+(key==="arrowup"?-1:1);
      if(textKinds.test(list[other]?.kind||"")){event.preventDefault();activate(other,Math.min(point,list[other].text.length));stage.querySelector('[data-md-edit="'+other+'"]')?.scrollIntoView({block:"nearest"});return true;}
    }
    return false;
  }
  const active=stage.querySelector("[data-md-edit]");
  if(active)resize(active);
  void renderDiagrams(stage);
  return {activate,format,slash,key,paint,selectAll,deleteSelection,clipboard,bookmark,commit:()=>commitField(document.activeElement),clipboardText(hold=false){
    const data=blocks(),target=document.activeElement,range=clipboardRange(data,target);
    if(!range)return "";
    if(hold)holdClipboardRange(range,target);
    return markdownClipboardText(actions.raw(),data,range.start,range.end);
  },selectedText(){
    if(selection)return actions.raw().slice(Math.min(selection.start,selection.end),Math.max(selection.start,selection.end));
    const input=stage.querySelector("[data-md-edit]");
    return input?.value.slice(input.selectionStart,input.selectionEnd)||"";
  },focusStart(){
    const list=blocks();
    const first=list.findIndex(block=>textKinds.test(block.kind)&&block.text.trim());
    activate(first<0?list.findIndex(block=>textKinds.test(block.kind)):first,0);
  },table(command,index){
    const [previous,row=0,col=0]=cell||[];
    if(command.startsWith("drop")&&previous!==index){actions.error("请先选择要删除的行或列。");return;}
    if(write(changeMarkdownTable(actions.raw(),index,command,row,col)))paint(ui.mdActive);
  },move(index,direction){
    const raw=actions.raw(),list=blocks(),a=list[index],b=list[index+direction];
    if(!a||!b)return;
    const first=direction>0?a:b,last=direction>0?b:a;
    if(write(replaceText(raw,first.start,last.end,raw.slice(last.start,last.end)+raw.slice(first.end,last.start)+raw.slice(first.start,first.end))))paint(index+direction);
  },fold(index){
    const set=new Set(ui.mdFold||[]);if(set.has(index))set.delete(index);else set.add(index);ui.mdFold=[...set];paint(null);
  },revealHeading(index){
    const data=blocks(),folded=new Set(ui.mdFold||[]);
    let level=Number(data[index]?.kind.slice(1));
    for(let i=index-1;i>=0&&level>1;i--){
      const ancestor=/^h([1-6])$/.exec(data[i].kind);
      if(ancestor&&Number(ancestor[1])<level){
        level=Number(ancestor[1]);
        folded.delete(i);
      }
    }
    if(folded.size!==(ui.mdFold?.length||0)){ui.mdFold=[...folded];paint(ui.mdActive);}
  },selection(){return context;},replace(raw){if(write(raw))paint(ui.mdActive);}};
}

export function markdownFind(raw,query,regex=false) {
  if(!query)return [];
  const matches=[],expression=new RegExp(regex?query:query.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\$&"),"giu");
  for(const [index,block] of parseMarkdown(raw).blocks.entries()){
    const text=block.text||"";
    for(const match of text.matchAll(expression))if(match[0].length)matches.push({index,offset:match.index,from:block.from+match.index,to:block.from+match.index+match[0].length,length:match[0].length});
  }
  return matches;
}

