import {esc,button,icon,menuRow} from "./common.js";
import {renderDiagrams} from "./diagrams.js";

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

function inlines(text){
  const matcher=/(!?)\[([^\]\n]+)\]\((<?[^)\n]+>?)\)|\[\[([^\]\n]+)\]\]|(\x60+)([^\x60\n]+)\5|(\*\*|__|~~|\*|_)(?=\S)(.+?)\7/g;
  let cursor=0,html="";
  const part=(offset,content)=>'<span data-md-offset="'+offset+'">'+content+'</span>';
  for(const match of text.matchAll(matcher)){
    if(cursor<match.index)html+=part(cursor,esc(text.slice(cursor,match.index)));
    cursor=match.index+match[0].length;
    const [,image,label,target,wiki,code,codeText,style,styled]=match;
    if(wiki)html+=part(match.index+2+Math.max(0,wiki.lastIndexOf("|")+1),button("md-follow",esc(wiki.split("|").at(-1)),{value:wiki.split("|")[0],cls:"md-link"}));
    else if(code)html+=part(match.index+code.length,"<code>"+esc(codeText)+"</code>");
    else if(style){
      const tag=style==="~~"?"s":style.length===2?"strong":"em";
      html+=part(match.index+style.length,"<"+tag+">"+esc(styled)+"</"+tag+">");
    }else{
      const url=safeTarget(target.replace(/^<|>$/g,""));
      if(!url)html+=part(match.index,esc(match[0]));
      else if(image&&!/^[a-z]+:/i.test(url))html+='<img class="md-image" data-md-asset="'+esc(url)+'" alt="'+esc(label)+'">';
      else if(image)html+='<span class="muted">'+icon("image",14)+" "+esc(label)+"</span>";
      else html+=part(match.index+1,button("md-follow",esc(label),{value:url,cls:"md-link"}));
    }
  }
  return html+(cursor<text.length?part(cursor,esc(text.slice(cursor))):"");
}

function properties(matter,editable,open) {
  if(!matter)return "";
  return '<details class="properties md-properties" '+(open!==false?"open":"")+'><summary>属性</summary>'+
    matter.props.map((prop,index)=>'<div class="md-property"><span>'+esc(prop.name)+'</span>'+
      (editable?'<input class="field" data-md-property="'+index+'" aria-label="'+esc(prop.name)+'" value="'+esc(prop.value)+'">'+button("md-property-delete","删除",{value:index,cls:"text-button danger"}):'<span>'+esc(prop.value)+'</span>')+'</div>').join("")+
    (editable?button("md-property-new","＋ 添加属性",{cls:"text-button"}):"")+
    '</details>';
}

function gridMarkup(block,index,editable) {
  const matrix=block.lines.filter((_,i)=>i!==1).map(line=>tableCells(line.raw));
  const count=matrix[0].length;
  const row=(cells,rowIndex)=>"<tr>"+[...Array(count)].map((_,col)=>{
    const tag=rowIndex===0?"th":"td";
    const body=editable?'<input data-md-cell="'+index+','+rowIndex+','+col+'" aria-label="表格第 '+(rowIndex+1)+' 行第 '+(col+1)+' 列" value="'+esc(cells[col]?.replace(/\\\|/g,"|")||"")+'">':inlines(cells[col]||"");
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

function blockMarkup(block,index,editable,active,folded,spellCheck) {
  const {kind,text="",prefix=""}=block;
  let mark="";
  if(kind==="task")mark='<input class="md-check" type="checkbox" aria-label="完成任务" data-md-check="'+index+'" '+(block.checked?"checked":"")+(editable?"":" disabled")+'>';
  const depth=indentWidth(prefix);
  if(["ul","ol"].includes(kind))mark='<span class="md-list-marker">'+(kind==="ul"?(depth%8===0?"•":"◦"):esc(prefix.trim()))+'</span>';
  const indent=Math.min(36,depth)*6;
  let body;
  if(kind==="table")body=gridMarkup(block,index,editable);
  else if(kind==="hr")body="<hr>";
  else if(editable&&active)body=blockInput(block,index,spellCheck);
  else if(kind==="code")body='<pre><span class="md-language">'+esc(block.language||"代码")+'</span><code data-md-offset="0">'+esc(text||" ")+'</code></pre>';
  else body='<div class="md-rendered">'+(inlines(text)||"&nbsp;")+'</div>';
  if(kind==="code"&&block.language?.split(/\s+/)[0].toLowerCase()==="mermaid"){
    body+='<div class="md-diagram" data-mermaid="'+esc(text)+'" aria-live="polite"></div>';
  }
  return '<div class="md-block md-kind-'+kind+'" data-md-index="'+index+'" style="--indent:'+indent+'px" '+(folded?"hidden":"")+'>'+
    (editable?'<div class="md-gutter">'+button("md-plus","＋",{value:index,title:"插入块"})+button("md-block-menu","⋮⋮",{value:index,title:"块操作"})+'</div>':"")+
    mark+'<div class="md-block-content">'+body+'</div></div>';
}

export function markdownView(raw,ui,editable) {
  const {blocks,matter}=parseMarkdown(raw);
  if(editable&&ui.mdTail)appendEditingTail(blocks,raw);
  let level=0;
  return '<section id="markdown-editor" class="md-document" aria-label="Markdown 正文">'+properties(matter,editable,ui.mdProps)+
    '<div id="markdown-blocks" tabindex="-1">'+blocks.map((block,index)=>{
      const headline=/^h([1-6])$/.exec(block.kind);
      if(headline&&level>=Number(headline[1]))level=0;
      const markup=blockMarkup(block,index,editable,ui.mdActive===index,Boolean(level),ui.spellCheck);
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
  let history=ui.mdHistory??={undo:[],redo:[]};
  let context=null, lastInput=null, cell=null;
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
  function selectionClasses(){
    const ordered=selection?[Math.min(selection.start,selection.end),Math.max(selection.start,selection.end)]:null;
    const data=blocks();
    for(const host of stage.children){
      const block=data[Number(host.dataset.mdIndex)];
      const before=ordered&&block&&block.after>ordered[0]&&block.start<ordered[1];
      host.classList.toggle("md-block-selected",Boolean(before));
    }
  }
  function replaceSelection(text){
    const range=selection;
    if(!range)return false;
    selection=null;lastInput=null;
    const raw=actions.raw(),start=Math.min(range.start,range.end),end=Math.max(range.start,range.end);
    write(replaceText(raw,start,end,text));
    const next=blocks();
    const offset=start+text.length;
    let index=next.findIndex(block=>offset>=block.start&&offset<=block.after);
    if(index<0)index=next.length-1;
    const block=next[index];
    paint(index,[Math.min(blockValue(block)?.length||0,Math.max(0,offset-(block.from??block.start)))]);
    return true;
  }
  function rawPosition(host,x,y){
    const index=Number(host?.dataset.mdIndex), block=blocks()[index];
    if(!block)return null;
    const input=host.querySelector("[data-md-edit]");
    if(input){
      const local=input.selectionDirection==="backward"?input.selectionStart:input.selectionEnd;
      return (block.from??block.start)+rawOffset(blockValue(block),block.text,local);
    }
    const caret=document.caretRangeFromPoint?.(x,y), node=caret?.startContainer;
    const segment=(node?.nodeType===Node.TEXT_NODE?node.parentElement:node)?.closest?.("[data-md-offset]");
    if(segment&&host.contains(segment)){
      const range=document.createRange();range.selectNodeContents(segment);range.setEnd(node,caret.startOffset);
      const local=Number(segment.dataset.mdOffset)+range.toString().length;
      return (block.from??block.start)+rawOffset(blockValue(block),block.text,local);
    }
    const rect=host.getBoundingClientRect();
    return x<rect.left+10?block.from??block.start:block.end;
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
  function write(next,snapshot=true){
    const raw=actions.raw();
    if(next===raw)return false;
    if(snapshot){history.undo.push(raw);if(history.undo.length>120)history.undo.shift();history.redo.length=0;}
    actions.change(next);
    return true;
  }
  function paint(index,selection){
    ui.mdActive=Number.isInteger(index)?index:null;
    const markup=markdownView(actions.raw(),{...ui,spellCheck:actions.spellCheck},actions.editable);
    const scratch=document.createElement("template");
    scratch.innerHTML=markup;
    stage.replaceChildren(...scratch.content.querySelector("#markdown-blocks").children);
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
  function activate(index,offset){
    const block=blocks()[index];
    if(!block||!actions.editable||!textKinds.test(block.kind))return;
    if(ui.mdActive!==index||!stage.querySelector("[data-md-edit]")) paint(index,[offset??blockValue(block).length]);
    else if(offset!==undefined){const field=stage.querySelector("[data-md-edit]");field.focus({preventScroll:true});field.setSelectionRange(offset,offset);}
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
    pointer=host?{host,x:event.clientX,y:event.clientY,offset:rawPosition(host,event.clientX,event.clientY),start:null,end:null}:null;
    if(pointer)document.addEventListener("pointerup",finishPointer,{once:true});
  });
  (pane||stage).addEventListener("pointermove",event=>{
    if(!pointer||(event.buttons&1)===0)return;
    const host=document.elementFromPoint(event.clientX,event.clientY)?.closest("[data-md-index]");
    const below=event.clientY>stage.getBoundingClientRect().bottom;
    if(!below&&(!host||!stage.contains(host)))return;
    if(host===pointer.host&&pointer.start===null)return;
    if(pointer.start===null){
      const input=pointer.host.querySelector("[data-md-edit]");
      if(input){
        const block=blocks()[Number(pointer.host.dataset.mdIndex)];
        const offset=input.selectionDirection==="backward"?input.selectionEnd:input.selectionStart;
        pointer.start=block.from+rawOffset(blockValue(block),block.text,offset);
      }else pointer.start=pointer.offset;
    }
    pointer.end=below?actions.raw().length:rawPosition(host,event.clientX,event.clientY);
    if(pointer.start!==null&&pointer.end!==null){selection={start:pointer.start,end:pointer.end};selectionClasses();}
  });
  function finishPointer(){
    if(!root.isConnected)return;
    if(selection&&selection.start!==selection.end){
      document.getSelection()?.removeAllRanges();focusSelection();
    }
    pointer=null;
  }
  stage.addEventListener("click",event=>{
    if(selection&&selection.start!==selection.end)return;
    if(!document.getSelection()?.isCollapsed)return;
    if(event.target.closest("button,input,textarea,a"))return;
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
    const settled=Date.now(), coalesced=lastInput?.index===index&&settled-lastInput.time<550&&!composition;
    const shortcut=block.kind==="p"?trigger(input.value):null;
    const next=editMarkdownBlock(actions.raw(),index,shortcut??input.value);
    if(!write(next,!coalesced))return;
    lastInput={index,time:settled};
    if(block.virtual)ui.mdTail=false;
    const converted=blocks()[index];
    if(converted&&converted.kind!==block.kind&&textKinds.test(converted.kind)){
      lastInput=null;paint(index,[Math.max(0,position-(converted.prefix?.length??0)+(block.prefix?.length??0))]);return;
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
    if(!slash(index))actions.dismissSlash();
  }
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
  stage.addEventListener("paste",event=>{
    const files=[...event.clipboardData.files];
    if(!files.length){
      if(selection){
        event.preventDefault();
        replaceSelection(event.clipboardData.getData("text/plain").replace(/\r\n?|\n/g,lineSeparator(actions.raw())));
      }
      return;
    }
    event.preventDefault();
    void attach(files,event.target.closest("[data-md-index]")).catch(actions.error);
  });
  stage.addEventListener("dragover",event=>{
    if(actions.editable&&event.dataTransfer.types.includes("Files"))event.preventDefault();
  });
  stage.addEventListener("drop",event=>{
    const files=[...event.dataTransfer.files];
    if(!files.length||!actions.editable)return;
    event.preventDefault();
    void attach(files,event.target.closest("[data-md-index]")).catch(actions.error);
  });
  for(const type of ["copy","cut"]){
    stage.addEventListener(type,event=>{
      if(!selection)return;
      const [start,end]=[selection.start,selection.end].sort((a,b)=>a-b);
      event.preventDefault();
      event.clipboardData.setData("text/plain",actions.raw().slice(start,end));
      if(type==="cut"&&actions.editable)replaceSelection("");
    });
  }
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
  function undo(redo=false){
    const from=redo?history.redo:history.undo,to=redo?history.undo:history.redo;
    if(!from.length)return;
    to.push(actions.raw());actions.change(from.pop());lastInput=null;selection=null;actions.redraw(ui.mdActive);
  }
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
    if(event.ctrlKey&&key==="a"){
      event.preventDefault();
      const raw=actions.raw(),list=blocks();
      selection={start:list[0]?.start??0,end:raw.length};
      document.getSelection()?.removeAllRanges();
      selectionClasses();focusSelection();return true;
    }
    if(event.ctrlKey&&["home","end"].includes(key)){
      event.preventDefault();
      const list=blocks();
      if(event.shiftKey){
        const block=list[index];
        const start=selection?.start??(block?(block.from??block.start)+rawOffset(blockValue(block),block.text,input.selectionStart):list[0]?.start||0);
        selection={start,end:key==="home"?list[0]?.start||0:actions.raw().length};
        selectionClasses();focusSelection();return true;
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
    if(event.ctrlKey&&["z","y"].includes(key)){event.preventDefault();undo(event.shiftKey||key==="y");return true;}
    if(selection){
      if(key==="tab"&&!event.ctrlKey&&!event.altKey){event.preventDefault();return true;}
      if(key==="delete"||key==="backspace"){event.preventDefault();return replaceSelection("");}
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
    if(event.ctrlKey&&["b","i"].includes(key)){event.preventDefault();format(key==="b"?"bold":"italic",index);return true;}
    const list=blocks(), block=list[index], raw=actions.raw();
    if(!block)return false;
    const point=input.selectionStart,end=input.selectionEnd,br=lineSeparator(raw);
    if(key==="tab"&&!event.ctrlKey&&!event.altKey){
      event.preventDefault();lastInput=null;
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
      event.preventDefault();lastInput=null;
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
  return {activate,format,slash,key,undo,paint,commit:()=>commitField(document.activeElement),selectedText(){
    if(selection)return actions.raw().slice(Math.min(selection.start,selection.end),Math.max(selection.start,selection.end));
    const input=stage.querySelector("[data-md-edit]");
    return input?.value.slice(input.selectionStart,input.selectionEnd)||"";
  },focusStart(){
    const list=blocks();
    const first=list.findIndex(block=>textKinds.test(block.kind)&&block.text.trim());
    activate(first<0?list.findIndex(block=>textKinds.test(block.kind)):first,0);
  },bookmark(){
    const field=stage.querySelector("[data-md-edit]");
    return field?{index:Number(field.dataset.mdEdit),offset:field.selectionStart}:null;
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

