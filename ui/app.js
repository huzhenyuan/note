/* 应用外壳：全局状态的唯一持有者。
 *
 * 分层约定：
 * - 状态：`state`（导航/标签/偏好）与 `state.drafts`（每个文档的内存副本）
 * - 纯渲染：`render` 与 `views.js`，不发请求、不改状态
 * - 文档生命周期：`load / mark / flush / saveCurrent`，是改写草稿的唯一通道
 * - 大编辑器（Markdown / 白板 / 数据库 / Agent）由各自 `mountXxx` 挂载，通过 `actions` 回传，不直接碰 `state`
 * - 事件入口：`handle`（点击与动作）和 `editEvent`（编辑区按键），只做分发
 *
 * 新增功能优先放进对应的 `mountXxx`，不要把业务逻辑塞回本文件。
 */
import { $, $$, esc, button, iconButton, menuRow, divider, names, icon, parent, stem, date, uid, bytes, AUTH_NAME, AUTH_HINT, IS_MAC } from "./common.js";
import { sidebar, chrome, folderHtml, SETTINGS, children, resourceIcon, agentToggle, outlineToggle } from "./views.js";
import {settingsSidebar,settingsContent,editableShortcuts,showShortcut} from "./settings.js";
import { editorHtml, richPreview, readEditor, renameXml, addProperty, slashContext, slashRows, applyFormat, markdownShortcut, findHtml, findMatches, highlightMatch, replaceMatches, embeddedBoardAt, updateEmbeddedBoard, firstEmbeddedBoard, validNoteXml } from "./editor.js";
import {mountMarkdown,markdownFind,frontMatter,setFrontMatter,markdownMenuRows,parseMarkdown,markdownBlocks,markdownHeadingLabel} from "./markdown.js";
import { mountBoardEditor } from "./board.js";
import { boardPreview, reconcileScene } from "./board-model.js";
import { mountDatabase } from "./database.js";
import { normalizeBook } from "./database-model.js";
import { renderDiagrams } from "./diagrams.js";
import { createAgentPanel } from "./agent-panel.js";
import { EditHistory, typingGroup } from "./edit-history.js";
import {createImagePreview} from "./image-preview.js";
import {createSqlConsole} from "./sql-console.js";

const app=$("#app"), overlay=$("#overlay"), toastHost=$("#toast");
const native = window.__TAURI__;
const standalone=location.search.includes("standalone=1");
const externalOps=new Set(["list","read","save","history","change"]);
const invoke=(command,params={})=>standalone&&externalOps.has(command)?
  native.core.invoke("standalone_request",{command,parameters:params}):native.core.invoke(command,params);
const agentPanel=createAgentPanel(invoke,toast,{prepare:prepareAgentEdit,apply:applyAgentEdit});
const imagePreview=createImagePreview();
const sqlConsole=createSqlConsole(runDatabaseSql,exportFile);
const tab=path=>({path, trail:[path], index:0, split:null, pinned:false});
const editorChords=new Set(["a","b","c","i","u","v","x","y","z","shift:z"]);
const defaultPrefs=()=>({view:"grid",sort:"manual",descending:false,folderFirst:true,order:{},visited:{},pinned:[],comments:{},
  newType:"remember",lastNewType:"doc",startup:"last",lastPath:"",standaloneCollapsed:false,theme:"system",animation:"reduced",
  interfaceFont:"system",interfaceSize:"normal",documentFont:"system",documentSize:"normal",codeFont:"system",pageWidth:"default",backToTitle:true,autoSpace:false,
  titleSize:"normal",docInfo:true,outline:"floating",docTheme:"feishu",customDocumentSize:"16",webSearch:"google",
  spellCheck:true,commentAuthor:"",keys:{}});
const state={root:"",name:"Note",entries:[],trash:[],path:"",side:true,expanded:new Set(["","文档"]),tabs:[tab("")],active:0,closed:[],
  settings:"通用",prefs:defaultPrefs(),batch:new Set(),batching:false,scroll:new Map(),drafts:new Map(),find:false,findIndex:0,history:null,focus:false,
  dialog:null,menu:null,drag:null,embeddedTables:new Map(),findMode:"find",findRegex:false,findBookmark:null,printing:false,vault:false,locked:false,
  signedIn:false,rootError:"",usage:null,entryUsage:null};
const labels={grid:"宫格",list:"列表",masonry:"图片瀑布流",manual:"手动排序",recent:"最近访问时间",modified:"最近修改时间",
  created:"创建时间",title:"标题",type:"类型"};
const entryFor=path=>path===""?{path,name:state.name,kind:"folder"}:path===SETTINGS?{path,name:"设置",kind:"settings"}:state.entries.find(entry=>entry.path===path)||state.embeddedTables.get(path);
const currentEntry=()=>entryFor(state.path);
const protectedView=()=>state.vault||Boolean(currentEntry()?.encrypted);
const encryptable=entry=>!standalone&&!state.vault&&["md","doc","board","db"].includes(entry?.kind);
const current=()=>state.drafts.get(state.path);
const name=path=>entryFor(path)?.name||stem(path);
const isNote=entry=>["md","doc"].includes(entry?.kind);
const outlineHeadings=".md-block:is(.md-kind-h1,.md-kind-h2,.md-kind-h3,.md-kind-h4,.md-kind-h5,.md-kind-h6),#body-rich :is(h1,h2,h3,h4,h5,h6)";
const currentTab=()=>state.tabs[state.active];
const rootKey=()=>"note-tauri:"+state.root;
let toastTimer, searchCounter=0, navigating=false;
let imageUrls=[];
let markdownImages=new Map(),markdownImageOwner=null;
let markdown=null;
let database=null;
let boardEditor=null;
let cardPreviews=null;
let markdownInsertIndex=0;
let appliedWindowTheme;
let workspaceEpoch=0, lastVaultActivity=0;
let noteInput=null, noteTransaction=null;
let loginPending=false;
let folderPending=false;
let composing=false, deferredFocusSave=false;
let closing=false;

function toast(text) {
  clearTimeout(toastTimer);
  toastHost.innerHTML='<div class="toast">'+esc(text)+'</div>';
  toastTimer=setTimeout(()=>{toastHost.textContent="";},3100);
}

function savePrefs() {
  if(!state.vault)localStorage.setItem(rootKey(),JSON.stringify(state.prefs));
}

function readPrefs() {
  const saved=localStorage.getItem(rootKey());
  if(saved!==null)return JSON.parse(saved);
  const suffix="-tauri:"+state.root;
  const oldKey=Object.keys(localStorage).find(key=>key.endsWith(suffix));
  if(oldKey===undefined)return null;
  const prefs=JSON.parse(localStorage.getItem(oldKey));
  localStorage.setItem(rootKey(),JSON.stringify(prefs));
  return prefs;
}

function applyListing(listing, reset=false) {
  reset ||= Boolean(listing.locked)&&!state.locked;
  state.vault=Boolean(listing.vault);state.locked=Boolean(listing.locked);
  state.root=listing.root; state.name=listing.name||"资料库"; state.entries=listing.entries; state.trash=listing.trash;
  if(reset) {
    sqlConsole.reset();
    resetMarkdownImages();
    workspaceEpoch++;
    agentPanel.reset();
    let prefs;
    try { prefs=state.vault?null:readPrefs(); } catch { prefs=null; }
    const defaults=defaultPrefs();
    for(const key of Object.keys(defaults)){
      if(prefs&&Object.hasOwn(prefs,key))defaults[key]=prefs[key];
    }
    const shortcuts=defaults.keys;
    defaults.keys=Object.fromEntries(editableShortcuts.filter(([key])=>shortcuts&&Object.hasOwn(shortcuts,key)&&!editorChords.has(shortcuts[key])).map(([key])=>[key,shortcuts[key]]));
    if(["left","right"].includes(defaults.outline))defaults.outline="floating";
    state.prefs=defaults;
    state.embeddedTables.clear();
    Object.assign(state,{path:"",active:0,tabs:[tab("")],closed:[],expanded:new Set(["","文档"]),drafts:new Map(),scroll:new Map(),batch:new Set(),batching:false,history:null,find:false,entryUsage:null});
  }
  loadUsage(400);
}

let usageTimer=0, usagePending=false, entryUsageTimer=0, entryUsagePending=false;
function paintUsage(){
  const node=$("#usage");
  if(!node) return;
  const entry=currentEntry();
  if(entry&&entry.kind!=="folder"&&entry.kind!=="settings"){
    const own=state.entryUsage?.path===entry.path?state.entryUsage:null;
    node.hidden=!own;
    if(!own) return;
    node.textContent="本文档 "+bytes(own.total)+" · 历史 "+(own.encrypted?"含在文件内":bytes(own.history));
    node.title="本文档占用 "+bytes(own.total)+(own.encrypted?
      "，版本历史与正文一起保存在加密文件中，未单独计入。":
      "，其中版本历史 "+bytes(own.history)+(own.versions?"（"+own.versions+" 个版本）":"")+"。");
    return;
  }
  const usage=state.usage;
  node.hidden=!usage;
  if(!usage) return;
  const encrypted=state.entries.some(entry=>entry.encrypted);
  node.textContent="资料库 "+bytes(usage.total)+" · 历史 "+bytes(usage.history);
  node.title="资料库共占用 "+bytes(usage.total)+"，其中版本历史 "+bytes(usage.history)+
    (usage.versions?"（"+usage.versions+" 个版本）":"")+
    (encrypted?"。加密文件的版本历史保存在文件内，未单独计入。":"。");
}
async function loadUsage(delay=0){
  clearTimeout(usageTimer);
  if(delay){usageTimer=setTimeout(()=>loadUsage(),delay);return;}
  if(standalone||!state.signedIn||state.locked||!state.root||usagePending) return;
  const epoch=workspaceEpoch, previous=JSON.stringify(state.usage);
  usagePending=true;
  try{ state.usage=await invoke("library_usage"); }catch{ state.usage=null; }
  usagePending=false;
  if(epoch!==workspaceEpoch)return;
  if(state.path===SETTINGS&&!state.dialog&&JSON.stringify(state.usage)!==previous)render({restoreScroll:false});
  else paintUsage();
}
async function loadEntryUsage(delay=0){
  clearTimeout(entryUsageTimer);
  if(delay){entryUsageTimer=setTimeout(()=>loadEntryUsage(),delay);return;}
  if(standalone||!state.signedIn||state.locked||!state.root||entryUsagePending) return;
  const entry=currentEntry();
  if(!entry||entry.kind==="folder"||entry.kind==="settings"){state.entryUsage=null;paintUsage();return;}
  const epoch=workspaceEpoch, path=entry.path;
  entryUsagePending=true;
  try{
    const usage=await invoke("entry_usage",{path});
    if(epoch===workspaceEpoch&&state.path===path)state.entryUsage={...usage,path};
  }catch{
    if(epoch===workspaceEpoch&&state.path===path)state.entryUsage=null;
  }finally{
    entryUsagePending=false;
  }
  if(epoch!==workspaceEpoch)return;
  paintUsage();
  const latest=currentEntry();
  if(latest&&latest.kind!=="folder"&&latest.kind!=="settings"&&latest.path!==path)loadEntryUsage();
}

async function refresh() {
  const epoch=workspaceEpoch;
  const listing=await invoke("list");
  if(epoch===workspaceEpoch)applyListing(listing);
}
function saveScroll() {
  const surface=$("#main-pane");
  if(surface) state.scroll.set(surface.dataset.path,surface.scrollTop);
}

function referenceHtml(path) {
  const item=entryFor(path),draft=state.drafts.get(path);
  return '<div class="reference"><strong>'+esc(name(path))+'</strong>'+iconButton("close-split","close","关闭右侧窗格")+'</div>'+
    (draft&&isNote(item)?'<article class="article"><h1>'+esc(item.name)+'</h1><div class="doc-body">'+(item.kind==="doc"?richPreview(draft.text):"<pre>"+esc(draft.text)+"</pre>")+'</div></article>':
      '<div class="collection">'+button("open",icon(item?.kind||"doc")+" 打开 "+esc(name(path)),{value:path,cls:"secondary"})+"</div>");
}

function historyPanel() {
  if(!state.history)return "";
  return '<aside class="history-panel" aria-label="版本历史"><header><strong>版本历史</strong>'+iconButton("history-close","close","关闭版本历史")+'</header>'+
    (state.history.length?state.history.map(item=>menuRow("history-preview",new Date(item.date).toLocaleString("zh-CN"),item.id)).join(""):'<p class="note-empty">暂无历史版本</p>')+'</aside>';
}

function resourcePreview(entry,preview) {
  const value=JSON.parse(preview.text);
  let content;
  if(entry.kind==="board"){
    const preview=boardPreview(reconcileScene(value));
    content=preview?'<img alt="历史画板" src="'+esc(preview)+'">':'<p>此版本没有画板对象。</p>';
  }else{
    const cell=value=>esc(value==null?"":typeof value==="object"?JSON.stringify(value):String(value));
    content=normalizeBook(value).sheets.map(sheet=>'<h2>'+esc(sheet.name)+'</h2><table><thead><tr>'+
      sheet.fields.map(field=>'<th>'+esc(field.name)+'</th>').join("")+'</tr></thead><tbody>'+
      sheet.records.map(record=>'<tr>'+sheet.fields.map(field=>'<td>'+cell(record.values[field.id])+'</td>').join("")+'</tr>').join("")+
      '</tbody></table>').join("");
  }
  return '<article class="article"><div class="preview-banner"><span>版本预览 · '+date(preview.date)+'</span>'+
    button("restore-version","恢复此版本",{cls:"secondary"})+button("exit-version","退出",{cls:"text-button"})+'</div><div class="doc-body">'+content+'</div></article>';
}

function surface(entry,draft) {
  if(entry.encrypted&&entry.locked)return '<section class="vault-locked"><h1>'+esc(entry.name)+'</h1><p>文件已加密</p><div>'+
    (standalone?'<p>请从资料库打开此文件以解锁。</p>':
      button("file-unlock",entry.global_encryption?"解锁文件":"输入旧 PIN",{value:entry.path,cls:"primary"})+" "+
      (entry.global_encryption?"":button("file-recover","使用旧恢复密钥",{value:entry.path,cls:"secondary"})+" ")+
      (entry.global_encryption?button("file-decrypt","取消加密",{value:entry.path,cls:"text-button"}):button("file-migrate","迁移旧版加密",{value:entry.path,cls:"text-button"})))+'</div></section>';
  if(entry.kind==="folder") return folderHtml(state,entry);
  if(entry.kind==="settings") return settingsContent(state);
  if(entry.kind==="image") return '<div class="image-view"><img data-image="'+esc(entry.path)+'" alt="'+esc(entry.name)+'"></div>';
  if(!draft) return '<div class="collection muted">正在打开文件…</div>';
  if(draft.openError) return '<div class="collection"><p class="empty">'+esc(draft.openError)+'</p>'+
    (entry.kind==="db"&&!state.vault?button("database-schema","表结构",{cls:"secondary"})+" "+button("database-sql","SQL 查询",{cls:"secondary"}):"")+'</div>';
  if(draft.preview&&["db","board"].includes(entry.kind))return resourcePreview(entry,draft.preview)+historyPanel();
  if(entry.kind==="board"||draft.embeddedBoard) return '<div id="board-editor" class="board-editor"></div>'+historyPanel();
  if(entry.kind==="db") return (draft.dbOwner?'<div class="reference db-back">'+button("open",icon("back",16)+" 返回正文",{value:draft.dbOwner,cls:"text-button"})+'</div>':"")+
    '<div id="database-editor" class="database-editor"></div>'+historyPanel();
  const {titleSize,docInfo,docTheme,spellCheck}=state.prefs;
  return editorHtml(entry,draft,{...draft.ui,titleSize,docInfo,docTheme,spellCheck,pageWidth:draft.ui.pageWidth??state.prefs.pageWidth},state.prefs.comments[entry.path]||[]) +
    (state.find?findHtml(state.findMode,state.findRegex):"")+historyPanel();
}

function render({focus, query, replacement, restoreScroll=true, keepTree=false, reveal}={}) {
  imagePreview.close();
  if(state.menu?.mode==="outline")dismiss(false);
  noteInput=null;
  CSS.highlights?.delete("note-markdown-selection");
  cardPreviews?.disconnect();
  cardPreviews=null;
  const viewed=currentEntry();
  sqlConsole.keepOpen(state.signedIn&&!state.locked&&!viewed?.locked&&viewed?.kind==="db"?viewed.path:null);
  const imageOwner=state.signedIn&&!state.locked&&!viewed?.locked&&viewed?.kind==="md"?viewed.path:null;
  if(markdownImageOwner!==imageOwner)resetMarkdownImages(imageOwner);
  if(!state.signedIn){
    for(const url of imageUrls)URL.revokeObjectURL(url);
    imageUrls=[];markdown=null;database=null;boardEditor=null;
    app.innerHTML='<section class="vault-locked"><h1>登录 Note</h1><p>'+("通过 "+AUTH_HINT+" 打开资料库。")+'</p>'+
      '<div>'+button("hello-login",loginPending?"正在等待系统验证…":("使用 "+AUTH_NAME),{cls:"primary"})+'</div></section>';
    const buttonNode=$('[data-action="hello-login"]');
    buttonNode.disabled=loginPending;
    if(!loginPending)buttonNode.focus({preventScroll:true});
    return;
  }
  if(!state.root&&!standalone){
    app.innerHTML='<section class="vault-locked"><h1>选择资料库根目录</h1><p>选择一个文件夹存放 Note 文档。下次启动会打开这里。</p>'+
      (state.rootError?'<p role="alert">'+esc(state.rootError)+'</p>':"")+
      '<div>'+button("select-folder",folderPending?"正在选择文件夹…":"选择文件夹…",{cls:"primary"})+" "+button("import-library-zip","导入备份 ZIP…",{cls:"secondary"})+'</div></section>';
    const picker=$('[data-action="select-folder"]');
    picker.disabled=folderPending;
    if(!folderPending)picker.focus({preventScroll:true});
    return;
  }
  if(state.locked){
    for(const url of imageUrls) URL.revokeObjectURL(url);
    imageUrls=[];markdown=null;database=null;boardEditor=null;
    app.innerHTML='<section class="vault-locked"><h1>资料库已锁定</h1><p>'+esc(state.name)+'</p><div>'+
      button("vault-unlock","输入 PIN",{cls:"primary"})+" "+button("vault-recover","使用恢复密钥",{cls:"secondary"})+
      " "+button("copy-path","复制路径",{value:"",cls:"text-button"})+
      " "+button("select-folder","打开其他资料库…",{cls:"text-button"})+'</div></section>';
    $('[data-action="vault-unlock"]')?.focus({preventScroll:true});
    return;
  }
  const entry=currentEntry()||entryFor("");
  const draft=current();
  if(restoreScroll) saveScroll();
  applyAppearance();
  app.classList.toggle("writing",state.focus && isNote(entry));
  for(const url of imageUrls) URL.revokeObjectURL(url);
  imageUrls=[];
  const navigation=entry.kind==="settings"?"":standalone?'<header class="topbar"><div class="crumb"><strong>'+esc(entry.name)+'</strong></div>'+
    iconButton("open-markdown","folder","打开 Markdown 文件 (Ctrl+O)")+
    (state.prefs.outline!=="hidden"?outlineToggle():"")+
    iconButton("comments","comment","全文评论")+(protectedView()?"":agentToggle())+iconButton("context","more","更多",entry.path)+'</header>':chrome(state,entry,name);
  const rail=entry.kind==="settings"?settingsSidebar(state):standalone&&state.prefs.standaloneCollapsed?"":sidebar(state);
  const tree=$(".tree:not(.settings-tree)",app), treeScroll=tree?.scrollTop;
  const shell='<section class="shell">'+navigation+'<div class="panes">'+
    '<section id="main-pane" class="pane" data-path="'+esc(entry.path)+'" tabindex="-1" aria-label="'+esc(entry.name)+'">'+
    (state.focus?button("focus-mode","退出专注模式",{cls:"exit-focus secondary"}):"")+surface(entry,draft)+
    '</section>'+(currentTab().split!==null?'<section class="pane secondary-pane" aria-label="右侧窗格">'+referenceHtml(currentTab().split)+'</section>':"")+'</div></section>';
  if(keepTree&&tree&&rail&&$(".shell",app)){
    $(".shell",app).outerHTML=shell;
    for(const row of $$(".tree-line",tree))row.classList.toggle("active",row.dataset.path===state.path);
  }else{
    app.innerHTML=rail+shell;
    const nextTree=$(".tree:not(.settings-tree)",app);
    if(nextTree&&treeScroll!==undefined)nextTree.scrollTop=treeScroll;
  }
  paintUsage();
  agentPanel.mount(app,!protectedView(),entry.path,protectedView()?"":agentContext(),canAgentEdit());
  if(reveal!==undefined)treeRow(reveal)?.scrollIntoView({block:"nearest",inline:"nearest"});
  const pane=$("#main-pane");
  pane.scrollTop=state.scroll.get(entry.path)||0;
  database=entry.kind==="db"&&draft?.model&&!draft.preview?mountDatabase($("#database-editor"),draft,{
    privateLibrary:protectedView(),
    change:book=>mark(draft,JSON.stringify(book)),
    form,
    error:error=>toast(String(error.message||error)),
    notify:toast,
    notes:()=>state.entries.filter(isNote).map(note=>[relativeNote(entry.path,note.path),note.path]),
    newNote:async title=>{
      if(!await ready())throw Error("请先处理当前数据库的保存。");
      const path=await apiChange("create:doc",parent(entry.path),title);await refresh();return relativeNote(entry.path,path);
    },
    openNote:async value=>{
      const resolved=resolveNote(entry.path,value);
      if(entryFor(resolved))await navigate(resolved);
      else toast("未找到笔记。");
    },
    attach:async()=>{
      const file=await invoke("editor_file",{imageOnly:false});
      if(!file||current()!==draft)return null;
      const path=await invoke("put_markdown_asset",{document:entry.path,name:file.name,bytes:file.bytes});
      return {name:file.name,path};
    },
    csv:async()=>{
      const file=await invoke("pick_csv");
      if(!file||current()!==draft)return null;
      return new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(file.bytes));
    },
    sql:state.vault?null:openDatabaseSql,
    export:exportFile,
    save:saveCurrent
  }):null;
  if(focus) $(focus)?.focus({preventScroll:true});
  markdown=entry.kind==="md"&&draft?.ui?mountMarkdown($("#markdown-editor"),draft.ui,{
    raw:()=>draft.preview?.text??draft.text,
    editable:!draft.ui.reading&&!draft.preview,
    backToTitle:state.prefs.backToTitle,
    typewriter:draft.ui.typewriter,
    autoSpace:state.prefs.autoSpace,
    spellCheck:state.prefs.spellCheck,
    change:(text,edit)=>{changeNote(draft,text,edit);if(state.find)updateFind();queueMicrotask(updateOutline);},
    error:text=>toast(String(text)),
    slash:(query,rect,index)=>{markdownInsertIndex=index; pop(markdownMenuRows(query),rect,{mode:"slash",focus:false});},
    dismissSlash:()=>{if(state.menu?.mode==="slash")dismiss(false);},
    refreshImages:()=>loadEditorImages(entry.path),
    asset:async file=>{
      if(file.size>15_000_000)throw Error("附件大于 15 MB。");
      const bytes=Array.from(new Uint8Array(await file.arrayBuffer()));
      if(current()!==draft)return null;
      return invoke("put_markdown_asset",{document:entry.path,name:file.name||"粘贴图片.png",bytes});
    }
  }):null;
  if(query!==undefined&&$("#find-query")){$("#find-query").value=query;updateFind(0,false);}
  if(replacement!==undefined&&$("#replace-query"))$("#replace-query").value=replacement;
  const drawing=draft?.embeddedBoard||(entry.kind==="board"?draft:null);
  boardEditor=drawing?.model&&!draft.preview?mountBoardEditor($("#board-editor"),drawing,{
    privateLibrary:protectedView(),
    name:()=>entry.name,
    change:scene=>{
      if(drawing===draft)updateModel(draft);
      else changeNote(draft,updateEmbeddedBoard(draft.text,drawing.index,scene));
    },
    error:error=>toast(String(error.message||error)),
    notify:toast,
    form,
    save:saveCurrent,
    image:()=>invoke("editor_file",{imageOnly:true}),
    asset:path=>invoke("markdown_image",{document:entry.path,url:path}),
    export:exportFile,
    done:drawing!==draft?async()=>{
      if(!await ready())return;
      draft.embeddedBoard=null;render();
    }:null
  }):null;
  for(const img of $$("[data-image]")) {
    invoke("image",{path:img.dataset.image}).then(bytes=>{
      if(!img.isConnected) return;
      const data=bytes instanceof ArrayBuffer?bytes:new Uint8Array(bytes);
      const url=URL.createObjectURL(new Blob([data]));
      imageUrls.push(url); img.src=url;
    }).catch(error=>{if(img.isConnected) img.replaceWith(document.createTextNode(String(error)));});
  }
  if(markdown)loadEditorImages(entry.path);
  if(entry.kind==="doc")void loadInlineBoardImages(entry.path,pane);
  const split=currentTab().split;
  if(entryFor(split)?.kind==="doc")void loadInlineBoardImages(split,$(".secondary-pane",app));
  if(entry.kind==="folder")observeBoardCards(pane);
  updateOutline();
  if(focus?.startsWith("#board-editor"))$(focus)?.focus({preventScroll:true});
  syncSaveMark();
}

function applyAppearance(){
  const root=document.documentElement,p=state.prefs;
  root.dataset.theme=p.theme;
  if(native&&appliedWindowTheme!==p.theme){
    appliedWindowTheme=p.theme;
    void invoke("native_theme",{theme:p.theme}).catch(()=>{});
  }
  root.dataset.animation=p.animation;
  const fonts={system:"'Segoe UI','Microsoft YaHei UI',sans-serif",yahei:"'Microsoft YaHei UI', sans-serif",sans:"'Segoe UI',sans-serif",serif:"'SimSun',serif"};
  root.style.setProperty("--ui-font",fonts[p.interfaceFont]||fonts.system);
  root.style.setProperty("--doc-font",fonts[p.documentFont]||fonts.system);
  root.style.setProperty("--code-font",p.codeFont==="courier"?"'Courier New',monospace":"Consolas,monospace");
  root.style.setProperty("--ui-size",({small:13,normal:14,large:16}[p.interfaceSize]||14)+"px");
  const custom=Math.max(10,Math.min(36,Number(p.customDocumentSize)||16));
  root.style.setProperty("--doc-size",({small:14,normal:16,large:18,extra:21,custom}[p.documentSize]||16)+"px");
}

function updateOutline(){
  const toggle=$('[data-action="outline-toggle"]',app);
  if(toggle){
    toggle.setAttribute("aria-haspopup","menu");
    toggle.hidden=!$("#main-pane")?.querySelector(outlineHeadings);
  }
}

function showOutline(trigger){
  const pane=$("#main-pane"),headings=$$(outlineHeadings,pane);
  if(!headings.length)return;
  if(state.menu?.mode==="outline"){dismiss();return;}
  const md=currentEntry()?.kind==="md";
  const blocks=md?parseMarkdown(current().preview?.text??current().text).blocks:[];
  const rows=headings.map((heading,index)=>{
    const block=blocks[Number(heading.dataset.mdIndex)];
    const label=block?markdownHeadingLabel(heading.querySelector("textarea")?.value??block.text):heading.textContent.trim();
    return {index,label:label||"无标题",level:Number((block?.kind??heading.tagName).slice(1))};
  });
  const base=rows.reduce((level,row)=>Math.min(level,row.level),6);
  const top=pane.getBoundingClientRect().top;
  const currentHeading=headings.findLastIndex(heading=>!heading.hidden&&heading.getBoundingClientRect().top<=top+24);
  const markup=rows.map(({index,label,level})=>button("outline-jump",esc(label),{
    value:index,cls:"menu-row outline-level-"+(level-base)+(index===currentHeading?" current":""),title:label
  })).join("");
  pop('<div class="outline-title" aria-hidden="true">文档目录</div>'+markup,trigger.getBoundingClientRect(),{mode:"outline",trigger});
}

function resetMarkdownImages(owner=null){
  for(const asset of markdownImages.values())if(asset.url)URL.revokeObjectURL(asset.url);
  markdownImages=new Map();markdownImageOwner=owner;
}

function loadEditorImages(path,container=document){
  if(markdownImageOwner!==path)resetMarkdownImages(path);
  const cache=markdownImages;
  return Promise.all($$("[data-md-asset]:not([src])",container).map(img=>{
    if(img.dataset.loading)return img.loadingAsset;
    img.dataset.loading="1";
    let assetPath=img.dataset.mdAsset;
    try{assetPath=decodeURIComponent(assetPath);}catch{}
    let asset=cache.get(assetPath);
    if(!asset){
      asset={url:null};
      asset.promise=invoke("markdown_image",{document:path,url:assetPath}).then(bytes=>{
        if(markdownImages!==cache)return null;
        asset.url=URL.createObjectURL(new Blob([bytes instanceof ArrayBuffer?bytes:new Uint8Array(bytes)]));
        return asset.url;
      }).catch(error=>{cache.delete(assetPath);throw error;});
      cache.set(assetPath,asset);
    }
    if(asset.url)img.src=asset.url;
    img.loadingAsset=asset.promise.then(async url=>{
      if(!url||!img.isConnected||markdownImages!==cache)return;
      if(!img.hasAttribute("src"))img.src=url;
      await img.decode().catch(()=>{});
    }).catch(()=>{if(img.isConnected)img.replaceWith(document.createTextNode(img.alt+"（图片不可用）"));});
    return img.loadingAsset;
  }));
}

function loadInlineBoardImages(path,container=document){
  return Promise.all($$(".embedded-drawing[data-board-json]",container).map(async board=>{
    const image=$(".embedded-drawing-preview",board);
    if(image)await renderBoardImage(image,reconcileScene(JSON.parse(board.dataset.boardJson)),path);
  }));
}

async function renderBoardImage(image,scene,path){
  if(!image.isConnected)return;
  if(!image.hasAttribute("src")){
    const preview=boardPreview(scene);
    if(!preview)return;
    image.src=preview;
  }
  image.hidden=false;
  const files=new Set(scene.elements.filter(item=>item.type==="image"&&!item.isDeleted).map(item=>scene.files[item.fileId]));
  const updates=await Promise.all([...files].map(async file=>{
    if(!file?.path||file.dataURL)return false;
    const ext=String(file.path).split(".").at(-1).toLowerCase();
    const mime={png:"image/png",gif:"image/gif",jpg:"image/jpeg",jpeg:"image/jpeg",webp:"image/webp"}[ext];
    if(!mime)return false;
    try{
      const bytes=await invoke("markdown_image",{document:path,url:file.path});
      const content=new Blob([bytes instanceof ArrayBuffer?bytes:new Uint8Array(bytes)],{type:mime});
      file.dataURL=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);
        reader.readAsDataURL(content);
      });
      return true;
    }catch{return false;}
  }));
  if(!image.isConnected)return;
  if(updates.includes(true))image.src=boardPreview(scene);
  await image.decode().catch(()=>{});
}

function observeBoardCards(pane){
  const images=$$("[data-board-preview]",pane);
  if(!images.length)return;
  cardPreviews=new IntersectionObserver((entries,observer)=>{
    for(const {isIntersecting,target} of entries){
      if(!isIntersecting||!target.isConnected)continue;
      observer.unobserve(target);
      const image=$("[data-board-preview]",target),path=image.dataset.boardPreview;
      const kind=entryFor(path)?.kind;
      void invoke("read",{path}).then(({text})=>{
        if(!target.isConnected)return;
        const scene=kind==="doc"?firstEmbeddedBoard(text):reconcileScene(JSON.parse(text));
        if(scene)return renderBoardImage(image,scene,path);
      }).catch(()=>{});
    }
  },{root:pane});
  for(const image of images)cardPreviews.observe(image.closest(".preview"));
}

function syncSaveMark() {
  const draft=current(), field=$("#save-status");
  database?.saveState();
  if(draft?.embeddedBoard){
    draft.embeddedBoard.dirty=draft.dirty;draft.embeddedBoard.error=draft.error;draft.embeddedBoard.saved=draft.saved;draft.embeddedBoard.pending=draft.pending;
  }
  boardEditor?.saveState();
  if(field&&draft) {
    field.textContent=draft.error?"保存失败 · 处理":draft.pending?"正在保存…":draft.dirty?"有未保存的修改":draft.saved?"已保存":"";
    field.classList.toggle("error",Boolean(draft.error));
  }
}

async function load(path,reload=false) {
  const epoch=workspaceEpoch;
  const entry=entryFor(path);
  if(!entry || entry.locked || ["folder","settings","image"].includes(entry.kind)) return;
  const cached=state.drafts.get(path);
  if(reload&&markdownImageOwner===path)resetMarkdownImages(path);
  if(cached?.dirty&&!reload) return;
  try {
    const stored=await invoke("read",{path});
    if(epoch!==workspaceEpoch)return;
    if(cached?.revision===stored.revision&&!reload&&!cached.openError) return;
    const draft={...stored,path,baseline:stored.text,dirty:false,error:"",saved:false,ui:cached?.ui||{},pending:null,fresh:cached?.fresh||false};
    if(cached&&cached.text!==stored.text)delete draft.ui.editHistory;
    if(entry.kind==="board") {
      draft.model=reconcileScene(JSON.parse(stored.text));
      draft.board={};
    }
    if(entry.kind==="db") {
      draft.model=normalizeBook(JSON.parse(stored.text));
      draft.db={};
    }
    state.drafts.set(path,draft);
  } catch(error) {
    if(epoch===workspaceEpoch)state.drafts.set(path,{path,openError:String(error)});
  }
}

function mark(draft,text) {
  if(draft.text===text) return;
  draft.text=text;
  draft.dirty=Boolean(draft.pending)||text!==draft.baseline;
  if(!draft.dirty)draft.error="";
  syncSaveMark();
}

function bodyBookmark(editor=$("#body-source,#body-rich")){
  if(markdown&&!editor)return markdown.bookmark();
  if(!editor)return null;
  if(editor.id==="body-source")return {kind:"source",start:editor.selectionStart,end:editor.selectionEnd};
  const selection=document.getSelection();
  if(!selection?.rangeCount)return null;
  const range=selection.getRangeAt(0);
  if(!editor.contains(range.startContainer)||!editor.contains(range.endContainer))return null;
  const prefix=document.createRange();
  prefix.selectNodeContents(editor);
  prefix.setEnd(range.startContainer,range.startOffset);
  const start=prefix.toString().length;
  return {kind:"rich",start,end:start+range.toString().length};
}

function changeNote(draft,text,{cursor=bodyBookmark(),group=null}={}){
  if(draft.text===text)return;
  if(noteTransaction!==draft)(draft.ui.editHistory??=new EditHistory()).record({text:draft.text,cursor},group);
  mark(draft,text);
}

function editNoteTogether(callback){
  const draft=current();
  if(!draft||noteTransaction)return callback();
  const before={text:draft.text,cursor:bodyBookmark()};
  noteTransaction=draft;
  try{return callback();}
  finally{
    noteTransaction=null;
    if(before.text!==draft.text)(draft.ui.editHistory??=new EditHistory()).record(before);
  }
}

function restoreBodyBookmark(cursor){
  if(markdown){
    if(cursor?.kind==="md")markdown.activate(cursor.index,cursor.start,cursor.end);
    if(!document.activeElement?.matches("[data-md-edit]")){
      markdown.focusStart();
      if(!document.activeElement?.matches("[data-md-edit]"))$("#markdown-blocks")?.focus({preventScroll:true});
    }
    return;
  }
  const editor=$("#body-source,#body-rich");
  if(!editor)return;
  editor.focus({preventScroll:true});
  if(editor.id==="body-source"){
    if(cursor?.kind==="source")editor.setSelectionRange(cursor.start,cursor.end);
    return;
  }
  if(cursor?.kind!=="rich")return;
  const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT),range=document.createRange();
  let length=0,startSet=false,endSet=false;
  while(walker.nextNode()){
    const node=walker.currentNode,next=length+node.length;
    if(!startSet&&cursor.start<=next){range.setStart(node,cursor.start-length);startSet=true;}
    if(startSet&&cursor.end<=next){range.setEnd(node,cursor.end-length);endSet=true;break;}
    length=next;
  }
  if(!startSet){range.selectNodeContents(editor);range.collapse(false);}
  else if(!endSet)range.setEnd(editor,editor.childNodes.length);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
}

function undoNote(redo){
  const draft=current();
  if(!draft?.ui||!isNote(currentEntry())||draft.ui.reading||draft.preview||draft.openError||draft.embeddedBoard)return false;
  const previous=draft.ui.editHistory?.step({text:draft.text,cursor:bodyBookmark()},redo);
  if(previous){
    mark(draft,previous.text);
    render({query:$("#find-query")?.value,replacement:$("#replace-query")?.value});
    restoreBodyBookmark(previous.cursor);
  }
  return true;
}
function updateModel(draft) {mark(draft,JSON.stringify(draft.model));}

async function flush(draft=current()) {
  if(!draft?.dirty) return true;
  if(draft.pending) {
    const success=await draft.pending;
    return success && (!draft.dirty || await flush(draft));
  }
  const text=draft.text;
  const pending=invoke("save",{path:draft.path,text,revision:draft.revision}).then(revision=>{
    draft.revision=revision; draft.baseline=text; draft.dirty=draft.text!==text; draft.saved=true; draft.error="";
    return true;
  }).catch(error=>{draft.error=String(error);return false;});
  draft.pending=pending;
  syncSaveMark();
  const success=await pending;
  draft.pending=null;
  syncSaveMark();
  if(success){loadUsage(2500);loadEntryUsage(800);}
  return success;
}

function commitEditing(){
  if(composing)return false;
  if(database?.commit()===false)return false;
  markdown?.commit();
  boardEditor?.commit();
  return true;
}

async function saveCurrent(){
  current()?.ui?.editHistory?.stopGrouping();
  if(commitEditing()&&!await flush())saveProblem(current());
}

function saveAfterFocusChange(){
  if(!state.signedIn||state.locked||closing)return;
  if(composing){deferredFocusSave=true;return;}
  if(commitEditing())void flush();
}

async function ready() {
  if(!commitEditing())return false;
  for(const draft of state.drafts.values()) {
    while(draft.dirty) {
      if(await flush(draft)) continue;
      if(draft.path!==state.path) {
        setPath(draft.path,true);
        render();
      }
      saveProblem(draft);
      return false;
    }
  }
  return true;
}

function treeRow(path) {
  return $$('.tree-line[data-path="'+CSS.escape(path)+'"]',app).at(-1);
}

function revealTreePath(path,expandFolder=true) {
  const before=state.expanded.size;
  let folder=expandFolder&&entryFor(path)?.kind==="folder"?path:parent(path);
  for(;;folder=parent(folder)){
    state.expanded.add(folder);
    if(!folder)break;
  }
  return state.expanded.size!==before;
}

function changeTreeBranch(path,expand,recursive=false) {
  if(entryFor(path)?.kind!=="folder")return;
  const paths=recursive?[path,...state.entries.filter(entry=>entry.kind==="folder"&&entry.path!==path&&(!path||entry.path.startsWith(path+"/"))).map(entry=>entry.path)]:[path];
  for(const folder of paths){
    if(expand)state.expanded.add(folder);else state.expanded.delete(folder);
  }
  render();
  const row=treeRow(path);
  row?.querySelector(".tree-toggle")?.focus({preventScroll:true});
  if(expand&&row?.nextElementSibling?.matches(".tree-branch")){
    const motion=matchMedia("(prefers-reduced-motion: no-preference)").matches;
    animateTree(row.nextElementSibling,[{opacity:.2,transform:motion?"translateY(-6px)":"none"},{opacity:1,transform:"none"}]);
  }
}

function animateTree(element,keyframes){
  if(state.prefs.animation==="full"){
    element?.animate(keyframes,{duration:200,easing:"ease-out"});
  }
}

function setPath(path,record) {
  const active=currentTab();
  active.path=path;
  if(record&&active.trail[active.index]!==path) {
    active.trail=active.trail.slice(0,active.index+1);
    active.trail.push(path); active.index=active.trail.length-1;
  }
  state.path=path;
  state.find=false;state.history=null;state.focus=false;state.batch.clear();state.batching=false;
  if(path!==SETTINGS) {
    state.prefs.visited[path]=Date.now();
    state.prefs.lastPath=path;
    savePrefs();
  }
}

async function navigate(path,{background=false,record=true,focus,sidebarFolder=false}={}) {
  if(!entryFor(path)||navigating||state.printing||state.locked) return;
  const epoch=workspaceEpoch;
  if(background) {
    state.tabs.push(tab(path)); render();
    return;
  }
  navigating=true;
  try {
    const previousPath=state.path;
    if(path!==state.path && !await ready()) return;
    if(epoch!==workspaceEpoch)return;
    dismiss(false);
    saveScroll();
    if(current()) current().preview=null;
    if(path!==state.path&&currentTab().pinned&&record) {
      state.tabs.push(tab(path));
      state.active=state.tabs.length-1;
    }
    setPath(path,record);
    const treeChanged=path!==SETTINGS&&revealTreePath(path,!sidebarFolder);
    await load(path);
    if(epoch!==workspaceEpoch)return;
    // Keep the sidebar button mounted between the two clicks of a folder double-click.
    render({focus,restoreScroll:false,keepTree:sidebarFolder&&!treeChanged,reveal:path===SETTINGS?undefined:path});
    if(path!==previousPath&&path!==SETTINGS){
      animateTree(treeRow(path),[{backgroundColor:"transparent"},{backgroundColor:"var(--hover)"}]);
    }
    if(!focus){
      if(markdown)markdown.focusStart();
      else if(currentEntry()?.kind==="board")$("#board-editor canvas")?.focus({preventScroll:true});
    }
    loadEntryUsage();
  } finally {navigating=false;}
}

async function activateTab(index) {
  if(!state.tabs[index]||index===state.active||!await ready()) return;
  state.active=index;
  await navigate(currentTab().path,{record:false});
}

async function closeTab(index) {
  const closed=state.tabs[index];
  if(!closed||closed.pinned||!await ready()) return;
  state.closed.push(closed);state.tabs.splice(index,1);
  if(!state.tabs.length) state.tabs=[tab("")];
  if(index<=state.active) state.active=Math.max(0,state.active-1);
  await navigate(currentTab().path,{record:false});
}

async function navigateHistory(step) {
  const active=currentTab();
  let index=active.index+step;
  while(index>=0 && index<active.trail.length) {
    const target=active.trail[index];
    if(entryFor(target)) {
      await navigate(target,{record:false});
      if(state.path===target) active.index=index;
      return;
    }
    index+=step;
  }
}

function dismiss(restore=true) {
  if(restore&&state.dialog?.transaction&&state.dialog.running)return;
  const focus=state.dialog?.focus||state.menu?.focus;
  state.menu?.trigger?.setAttribute("aria-expanded","false");
  state.dialog=null;state.menu=null;overlay.textContent="";
  if(restore&&focus?.isConnected) focus.focus({preventScroll:true});
}

function pop(html,rect,{mode="",focus=true,trigger}={}) {
  const previous=trigger||state.menu?.focus||document.activeElement;
  state.menu?.trigger?.setAttribute("aria-expanded","false");
  state.dialog=null;state.menu={mode,focus:previous,trigger};
  const outline=mode==="outline";
  overlay.innerHTML='<div class="popup'+(outline?' outline-popup':'')+'"'+(outline?' aria-label="文档目录"':'')+' role="menu">'+
    (html||'<p class="note-empty">无匹配项目</p>')+'</div>';
  const panel=$(".popup");
  if(outline){
    for(const row of $$(".menu-row",panel))row.setAttribute("role","menuitem");
    $(".menu-row.current",panel)?.setAttribute("aria-current","location");
  }
  const left=Math.max(6,Math.min(outline?rect.right-panel.offsetWidth:rect.left,innerWidth-panel.offsetWidth-7));
  const bottom=mode==="slash"?Math.min(rect.bottom+3,innerHeight-panel.offsetHeight-8):rect.bottom+4;
  const top=Math.max(6,bottom+panel.offsetHeight<=innerHeight?bottom:rect.top-panel.offsetHeight-4);
  panel.style.left=left+"px";panel.style.top=top+"px";
  trigger?.setAttribute("aria-expanded","true");
  if(focus){
    const first=(outline?$(".menu-row.current",panel):null)||$(".menu-row",panel);
    first?.focus({preventScroll:true});
    if(outline)first?.scrollIntoView({block:"nearest"});
  }
  else $(".menu-row",panel)?.classList.add("active");
}

function menuKey(event) {
  const buttons=$$(".popup .menu-row");
  if(!buttons.length) return false;
  const index=buttons.findIndex(el=>el===document.activeElement||el.classList.contains("active"));
  if(["ArrowDown","ArrowUp"].includes(event.key)) {
    event.preventDefault();
    buttons[index]?.classList.remove("active");
    const next=buttons[(index+buttons.length+(event.key==="ArrowDown"?1:-1))%buttons.length];
    if(state.menu.mode==="slash") next.classList.add("active"); else next.focus({preventScroll:true});
    next.scrollIntoView({block:"nearest"});
    return true;
  }
  if(event.key==="Enter"&&state.menu.mode==="slash") {
    event.preventDefault();buttons[Math.max(0,index)].click();return true;
  }
  return false;
}

function form(title,markup,submit,{confirm="确认",focus=true,transaction=false}={}) {
  const previous=document.activeElement;
  state.menu=null;state.dialog={focus:previous,kind:"form",submit,transaction};
  overlay.innerHTML='<div class="shade"><form class="dialog" role="dialog" aria-modal="true" aria-label="'+esc(title)+'"><h2>'+esc(title)+'</h2>'+
    markup+'<div class="form-error" role="alert" hidden></div><div class="dialog-actions">'+button("dismiss","取消",{cls:"secondary"})+
    '<button class="primary" type="submit">'+esc(confirm)+'</button></div></form></div>';
  const field=$(".dialog .field");
  if(focus&&field){field.focus();if(field.tagName==="INPUT")field.select();}
  else $(".dialog [type=submit]").focus();
}
const field=(name,placeholder="",value="")=>'<input name="'+name+'" class="field" aria-label="'+esc(placeholder)+'" placeholder="'+esc(placeholder)+'" value="'+esc(value)+'" required>';
const apiChange=(action,path,value="")=>invoke("change",{action,path,value});

function searchDialog() {
  const previous=document.activeElement;
  state.menu=null;state.dialog={focus:previous,kind:"search",caseSensitive:false,titleOnly:false,index:0};
  overlay.innerHTML='<div class="shade"><section class="dialog search-dialog" role="dialog" aria-modal="true" aria-label="搜索文档"><div class="search-line">'+
    icon("search")+'<input id="search-query" aria-label="搜索文档" placeholder="搜索标题或正文" autocomplete="off">'+
    button("search-case","Aa",{title:"区分大小写"})+button("search-title","T",{title:"只搜标题"})+iconButton("dismiss","close","关闭搜索")+
    '</div><div id="search-results" class="search-results"></div></section></div>';
  $("#search-query").focus();
  void runSearch();
}

async function runSearch() {
  const dialog=state.dialog;
  if(dialog?.kind!=="search") return;
  const request=++searchCounter,query=$("#search-query").value;
  try {
    const rows=await invoke("search",{query,caseSensitive:dialog.caseSensitive,titleOnly:dialog.titleOnly});
    if(request!==searchCounter||state.dialog!==dialog) return;
    dialog.index=0;
    $("#search-results").innerHTML=rows.length?rows.map((row,index)=>button("open","<strong>"+esc(row.name)+"</strong><small>"+esc(row.excerpt||row.path)+"</small>",{value:row.path,cls:"result"+(index===0?" active":"")})).join(""):
      '<p class="note-empty">未找到匹配的文档</p>';
  } catch(error) {
    if(state.dialog===dialog) $("#search-results").textContent=String(error);
  }
}

function searchKey(event) {
  if(!["ArrowDown","ArrowUp","Enter"].includes(event.key)) return false;
  const items=$$(".result");
  if(!items.length) return false;
  event.preventDefault();
  const dialog=state.dialog;
  if(event.key==="Enter") {items[dialog.index]?.click();return true;}
  items[dialog.index]?.classList.remove("active");
  dialog.index=(dialog.index+items.length+(event.key==="ArrowDown"?1:-1))%items.length;
  items[dialog.index].classList.add("active");
  items[dialog.index].scrollIntoView({block:"nearest"});
  return true;
}

function newMenu(path,rect) {
  state.newFolder=path;
  pop((state.vault?["doc","md","board","folder"]:["doc","md","db","board","folder"]).map(kind=>
    button("create",resourceIcon({kind})+'<span>'+esc(names[kind])+'</span>',{value:kind,cls:"menu-row"})).join("")+divider+
    menuRow("import","导入文件…",path)+(state.vault?menuRow("vault-lock","锁定资料库"):menuRow("open-markdown","打开 Markdown 文件…","","Ctrl+O")),rect);
}

function copyablePath(path, relative) {
  if(!state.signedIn||!state.root||path===SETTINGS||!entryFor(path)||(state.locked&&path))return null;
  if(relative)return path||".";
  if(state.vault&&path)return null;
  const root=state.root;
  return path?root.replace(/[\\/]+$/g,"")+"\\"+path.replaceAll("/","\\"):root;
}

function pathMenuRows(path) {
  return (copyablePath(path,false)===null?"":menuRow("copy-path","复制路径",path))+
    (copyablePath(path,true)===null?"":menuRow("copy-relative","复制相对路径",path));
}

function contextMenu(path,rect,fromTree=false) {
  const entry=entryFor(path);
  if(!entry) return;
  const here=entry.path===state.path;
  let rows="";
  if(encryptable(entry)){
    if(entry.encrypted){
      rows+=entry.locked?menuRow("file-unlock",entry.global_encryption?"解锁文件":"输入旧 PIN 解锁",path):menuRow("file-lock","锁定文件",path);
      if(!entry.global_encryption)rows+=menuRow("file-recover","使用旧恢复密钥",path)+menuRow("file-migrate","改用 Note 全局保护…",path);
      if(entry.global_encryption)rows+=menuRow("file-decrypt","取消加密…",path);
      rows+=divider;
    }
    else rows+=menuRow("file-encrypt","加密此文件…",path)+divider;
  }
  if(here&&isNote(entry)&&current()?.ui){
    const d=current(), check=value=>value?"✓ ":"";
    rows+=menuRow("wide","页宽设置   ›")+ menuRow("reading",check(d.ui.reading)+"阅读模式")+
      menuRow("typewriter",check(d.ui.typewriter)+"打字机模式")+menuRow("focus-mode","专注模式")+
      divider+menuRow("start-find","查找和替换","","Ctrl+F")+divider;
    if(path&&!standalone)rows+=menuRow("move","移动到",path)+menuRow("pin",state.prefs.pinned.includes(path)?"从“置顶”移除":"添加到“置顶”",path)+menuRow("copy","创建副本",path);
    if(!protectedView())rows+=menuRow("export-pdf","下载为 PDF…");
    rows+=pathMenuRows(path);
    if(!protectedView())rows+=menuRow("agent-chat","询问 Agent…")+divider+
      menuRow("print","打印","","Ctrl+P")+divider;
    rows+=menuRow("doc-info","文档信息")+menuRow("history","版本历史","","","clock")+(protectedView()?"":menuRow("comments","历史评论"));
    if(path&&!standalone)rows+=divider+menuRow("ask-trash","删除",path,"","trash");
    pop(rows,rect);
    return;
  }
  if(standalone)rows+=menuRow("rename","重命名",path,"F2");
  if(path&&!standalone) {
    rows+=menuRow("open-tab","在新标签页中打开",path)+menuRow("split","在右侧打开",path)+divider;
    if(entry.kind!=="folder") rows+=menuRow("copy","创建副本",path)+menuRow("pin",state.prefs.pinned.includes(path)?"从“置顶”移除":"添加到“置顶”",path);
    rows+=menuRow("move","移动到",path)+menuRow("rename","重命名",path,"F2");
  }
  if(entry.kind==="folder"){
    if(fromTree)rows+=menuRow("tree-expand-all","全部展开",path)+menuRow("tree-collapse-all","全部收起",path)+divider;
    rows+=menuRow("batch","批量管理",path);
  }
  if(path===""&&!standalone)rows+=divider+menuRow("export-library","全量导出…")+menuRow("import-library-zip","导入备份 ZIP…");
  if(here&&!entry.locked&&["db","board"].includes(entry.kind)&&current()?.model)rows+=menuRow("history","版本历史","","","clock");
  const paths=pathMenuRows(path);
  if(paths)rows+=divider+paths;
  if(path&&!standalone) rows+=divider+menuRow("ask-trash","删除",path,"","trash");
  pop(rows,rect);
}

function layoutMenu(rect) {
  const mark=(active,k)=>active===k?"✓ ":"";
  pop(["grid","list","masonry"].map(key=>menuRow("view",mark(state.prefs.view,key)+labels[key],key)).join("")+divider+
    ["manual","recent","modified","created","title","type"].map(key=>menuRow("sort",mark(state.prefs.sort,key)+labels[key],key)).join("")+divider+
    menuRow("descending",(state.prefs.descending?"✓ ":"")+"降序")+menuRow("folder-first",(state.prefs.folderFirst?"✓ ":"")+"文件夹优先"),rect);
}

function uniqueName(folder,kind) {
  const root={doc:"未命名文档",md:"未命名 Markdown",db:"未命名数据库",board:"未命名画板"}[kind]||"新建文件夹";
  const entries=children(state,folder,false);
  let label=root;
  for(let i=2;entries.some(entry=>entry.name.toLowerCase()===label.toLowerCase()&&entry.kind===kind);i++)label=root+" "+i;
  return label;
}

async function create(kind,folder,name=uniqueName(folder,kind)) {
  if(!await ready()) return;
  const path=await apiChange("create:"+kind,folder,name);
  await refresh(); state.expanded.add(folder);
  await navigate(path);
  if(isNote(entryFor(path))) {
    current().fresh=true;
    render({focus:"#title"});
  }
}

function selectedText(){
  return markdown?.selectedText()||document.getSelection()?.toString()||"";
}

function selectDocumentBody(){
  if(markdown?.selectAll())return true;
  const body=$("#main-pane :is(#body-source,#body-rich,#markdown-blocks)");
  if(!body)return false;
  if(body instanceof HTMLTextAreaElement){
    body.focus({preventScroll:true});
    body.select();
  }else{
    body.focus({preventScroll:true});
    const range=document.createRange();
    range.selectNodeContents(body);
    const selection=document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return true;
}

function deleteDocumentSelection(){
  if(markdown?.deleteSelection())return true;
  const body=$("#main-pane #body-rich[contenteditable=true]"),selection=document.getSelection();
  if(!body||!selection?.rangeCount||selection.isCollapsed)return false;
  const range=selection.getRangeAt(0).cloneRange();
  if(!body.contains(range.startContainer)||!body.contains(range.endContainer))return false;
  body.focus({preventScroll:true});
  selection.removeAllRanges();
  selection.addRange(range);
  return document.execCommand("delete");
}

const passwordField=(name,label,{pin=false,required=true}={})=>'<label>'+esc(label)+
  '<input name="'+name+'" class="field" type="password" autocomplete="off" '+(required?"required ":"")+
  (pin?'inputmode="numeric" pattern="[0-9]{8,32}" maxlength="32"':'maxlength="4096"')+'></label>';

function pinPair(data){
  const pin=String(data.get("pin"));
  if(pin!==data.get("confirmPin"))throw Error("两次 PIN 不一致。");
  return pin;
}

async function globalFileDialog(operation,path){
  if(operation!=="unlock"&&!await ready())return;
  const revision=operation==="encrypt"?(await invoke("read",{path})).revision:null;
  const labels={
    encrypt:["加密此文件","正文和版本历史会被加密，文件名以 .note 结尾以防外部误改。","文件已加密。"],
    unlock:["解锁文件",("使用 "+AUTH_HINT+" 在此窗口打开文件。"),"文件已解锁。"],
    decrypt:["取消加密","正文和版本历史会恢复为明文，文件名去掉 .note 后缀。","已取消加密，版本历史已保留。"],
    migrate:["迁移旧版加密",("此旧文件还需要加密时设置的 PIN。迁移后可直接使用 "+AUTH_NAME+"。"),("文件已改用 "+AUTH_NAME+"。")]
  };
  const [title,help,success]=labels[operation];
  const oldPin=operation==="migrate"?passwordField("oldPin","旧文件 PIN",{pin:true}):"";
  form(title,'<p>'+esc(name(path))+' · '+esc(help)+'</p>'+oldPin,async data=>{
    const result=await invoke("manage_file_protection",{relative:path,operation,revision,oldPin:data.get("oldPin")||null});
    const next=result?.path||path;
    migratePath(path,next);
    await reloadProtectedFile(next);
    toast(result?.remaining?"文件已加密，有 "+result.remaining+" 个旧明文历史副本未能移除。":success);
  },{confirm:("使用 "+AUTH_NAME),transaction:true});
}

async function exportLibrary(){
  if(!await ready())return;
  form("全量导出",'<p>Note 会解密资料库文件，并把文件和历史放入一个 AES 加密的 ZIP。请设置至少 8 个字符的 ZIP 密码，供换机导入时使用。</p>'+
    passwordField("password","ZIP 密码")+passwordField("confirmation","再次输入 ZIP 密码"),async data=>{
    const password=String(data.get("password"));
    if([...password.trim()].length<8)throw Error("ZIP 密码至少需要 8 个字符。");
    if(password!==data.get("confirmation"))throw Error("两次 ZIP 密码不一致。");
    const result=await invoke("export_library",{password,preferences:state.prefs});
    if(result)toast("导出完成 · "+result);
  },{confirm:"选择保存位置…",transaction:true});
}

async function importLibraryZip(){
  if(!await ready())return;
  form("导入备份 ZIP",'<p>输入导出时设置的 ZIP 密码，然后选择备份和新资料库的保存位置。用此电脑的 '+esc(AUTH_NAME)+' 验证后，原先加密的文件会自动重新加密。</p>'+
    passwordField("password","ZIP 密码"),async data=>{
    const epoch=workspaceEpoch;
    const listing=await invoke("import_library_zip",{password:String(data.get("password"))});
    if(listing&&epoch===workspaceEpoch){state.rootError="";applyListing(listing,true);render({restoreScroll:false});toast("已导入并打开资料库");}
  },{confirm:"选择备份 ZIP…",transaction:true});
}

async function showRecoveryCode(){
  const code=await invoke("show_recovery_code");
  form("离线恢复密钥",'<p>请离线保存这串密钥，它可用于恢复旧版目录备份中的加密配置。</p>'+
    '<input class="field" readonly aria-label="离线恢复密钥" value="'+esc(code)+'">',async()=>{},{confirm:"关闭"});
}

async function openLibraryBackup(){
  if(!await ready())return;
  form("打开 Note 备份",'<p>选择全量导出生成的文件夹。Note 会打开其中的资料库副本。换机恢复密文时，请输入原电脑保存的离线恢复密钥。</p>'+
    passwordField("code","离线恢复密钥（明文导出留空）"),async data=>{
    const epoch=workspaceEpoch;
    const listing=await invoke("open_library_backup",{code:String(data.get("code")||"")});
    if(listing&&epoch===workspaceEpoch){state.rootError="";applyListing(listing,true);render({restoreScroll:false});}
  },{confirm:"选择备份文件夹…",transaction:true});
}

function importRecoveryProfile(){
  form("恢复加密配置",'<p>输入离线恢复密钥，再选择对应的 Note 恢复配置文件。已有不同配置的资料库可用独立配置打开备份。</p>'+
    passwordField("code","离线恢复密钥"),async data=>{
    if(await invoke("import_recovery_profile",{code:String(data.get("code"))}))toast("已将恢复配置绑定到这台电脑的 "+AUTH_NAME+"。");
  },{confirm:"选择恢复配置…",transaction:true});
}


async function reloadProtectedFile(path){
  discardProtectedDraft(path);
  await refresh();
  await navigate(path);
}

function unlockProtected(recover=false,path=null){
  const input=recover?passwordField("credential","恢复密钥")+passwordField("pin","新 PIN",{pin:true})+
    passwordField("confirmPin","再次输入新 PIN",{pin:true}):passwordField("credential","PIN",{pin:true});
  form(recover?(path?"恢复加密文件":"恢复加密资料库"):(path?"解锁文件":"解锁加密资料库"),input,async data=>{
    if(path){
      await invoke("unlock_file",{relative:path,credential:String(data.get("credential")),newPin:recover?pinPair(data):null});
      await reloadProtectedFile(path);
      toast(recover?"文件已恢复，新 PIN 已生效。":"文件已解锁。");
      return;
    }
    const listing=await invoke("unlock_vault",{credential:String(data.get("credential")),newPin:recover?pinPair(data):null});
    applyListing(listing,true);render({restoreScroll:false});
    toast(recover?"资料库已恢复，新 PIN 已生效。":"资料库已解锁。");
  },{confirm:recover?"恢复并设置 PIN":"解锁"});
}

function discardProtectedDraft(path){
  state.drafts.delete(path);
  state.scroll.delete(path);
  if(path===state.path){state.find=false;state.history=null;state.findBookmark=null;}
}

function showLocked(listing){
  dismiss(false);
  document.getSelection()?.removeAllRanges();
  toastHost.replaceChildren();
  applyListing(listing,true);render({restoreScroll:false});
}

function applyProtectedLocks(listing){
  const paths=listing.entries.filter(item=>item.encrypted&&item.locked&&state.drafts.has(item.path)).map(item=>item.path);
  for(const path of paths)discardProtectedDraft(path);
  applyListing(listing);
  if(paths.includes(state.path)||paths.includes(currentTab().split)){
    dismiss(false); document.getSelection()?.removeAllRanges();render();
  }
}

async function configureAgent(){
  const config=await invoke("agent_settings");
  form("配置 Agent",'<label>模型名称'+field("modelName","model_name",config.model_name)+'</label>'+
    '<label>API URL'+field("apiUrl","apiurl",config.api_url)+'</label>'+
    passwordField("apiKey",config.has_key?"API Key（留空保留已保存的密钥）":"API Key（本机服务可留空）",{required:false})+
    (config.has_key?'<label class="db-tick"><input type="checkbox" name="clearKey">删除已保存的 API Key</label>':"")+
    '<p>支持兼容 OpenAI Chat Completions 的 API 基址或完整地址。密钥用'+(IS_MAC?"Mac 钥匙串":"当前 Windows 用户凭据")+'加密存储。</p>',async data=>{
    const saved=await invoke("save_agent_settings",{modelName:String(data.get("modelName")),apiUrl:String(data.get("apiUrl")),
      apiKey:data.get("apiKey")||null,clearKey:data.has("clearKey")});
    agentPanel.setConfig(saved);
    toast("已保存 Agent 配置");
  },{confirm:"保存"});
}

function agentContext(withSelection=false){
  const entry=currentEntry();
  if(!isNote(entry)||current()?.openError)return "";
  const selection=withSelection?selectedText():"";
  return selection||(entry.kind==="md"?current()?.text:$("#body-rich")?.innerText)||"";
}

function canAgentEdit(){
  const draft=current();
  return state.signedIn&&!state.locked&&!protectedView()&&isNote(currentEntry())&&Boolean(draft?.revision)&&
    !draft.ui?.reading&&!draft.preview&&!draft.embeddedBoard&&!draft.openError;
}

async function prepareAgentEdit(){
  if(!canAgentEdit()||!commitEditing())throw Error("当前文档无法授权修改。");
  const draft=current(),epoch=workspaceEpoch;
  if(!await flush(draft))throw Error("请先处理文档的保存冲突，再交给 Agent 修改。");
  if(epoch!==workspaceEpoch||draft!==current()||!canAgentEdit())throw Error("当前文档已切换，请重新授权。");
  if(draft.dirty)throw Error("正文仍有未保存的修改，请保存后再授权。");
  return {draft,epoch,text:draft.text,revision:draft.revision,format:currentEntry().kind};
}

async function openDatabaseSql(schema=false,table){
  const draft=current(),entry=currentEntry();
  if(entry?.kind!=="db"||entry.locked||state.vault||draft?.preview||!await ready())return;
  if(draft!==current())return;
  sqlConsole.show(entry.path,draft?.revision??null,schema,table);
}

async function runDatabaseSql(target,sql,allowWrite){
  const draft=current(),epoch=workspaceEpoch;
  if(state.path!==target.path||currentEntry()?.locked||!state.signedIn||state.locked||state.vault)throw Error("请先打开要操作的数据库。");
  const response=await invoke("database_sql",{path:target.path,sql,allowWrite,revision:target.revision});
  if(response.written&&epoch===workspaceEpoch&&draft===current()){
    const dbOwner=draft?.dbOwner;
    await load(target.path,true);
    if(epoch===workspaceEpoch&&state.path===target.path){
      if(dbOwner&&current())current().dbOwner=dbOwner;
      render();
    }
  }
  return response;
}

async function applyAgentEdit(target,text){
  const {draft}=target;
  if(target.epoch!==workspaceEpoch||draft!==current()||!canAgentEdit()||draft.text!==target.text||draft.revision!==target.revision){
    throw Error("文档在 Agent 回复前已修改或切换。请基于当前内容重新发送。");
  }
  if(target.format==="doc"&&!validNoteXml(text))throw Error("模型返回的 XML 格式无效，原文已保留。");
  changeNote(draft,text,{cursor:null});
  render();
  if(!await flush(draft))throw Error("Agent 修改未能保存。请检查磁盘冲突或撤销本次修改。");
}

async function testAgent(){
  const config=await invoke("agent_settings");
  if(!config.model_name||!config.api_url){await configureAgent();return;}
  const endpoint='<p>'+esc(config.model_name)+' · '+esc(new URL(config.api_url).host)+'</p>';
  form("测试 Agent 连接",endpoint+'<p>发送「请只回复 OK。」测试连接。</p>',async()=>{
    const pending=state.dialog;
    await invoke("agent_chat",{prompt:"请只回复 OK。",context:null});
    if(state.dialog===pending)toast("Agent 连接成功");
  },{confirm:"测试连接"});
}


function migratePath(from,to) {
  const migrate=path=>path===from?to:path?.startsWith(from+"/")?to+path.slice(from.length):path;
  for(const [key,value] of [...state.drafts]) {
    const next=migrate(key);
    if(next===key) continue;
    state.drafts.delete(key);value.path=next;
    if(value.revision) state.drafts.set(next,value);
  }
  for(const tab of state.tabs) {tab.path=migrate(tab.path);tab.split=migrate(tab.split);tab.trail=tab.trail.map(migrate);}
  state.expanded=new Set([...state.expanded].map(migrate));
  state.prefs.pinned=state.prefs.pinned.map(migrate);
  for(const key of Object.keys(state.prefs.comments)) {
    const next=migrate(key);
    if(next===key) continue;
    state.prefs.comments[next]=state.prefs.comments[key];
    delete state.prefs.comments[key];
  }
  state.path=migrate(state.path);savePrefs();
}

async function rename(path,label) {
  if(!await ready()) throw Error("请先处理未保存的修改。");
  const result=await apiChange("rename",path,label);
  migratePath(path,result);
  await refresh();
  if(entryFor(result)?.kind==="doc") {
    await load(result);
    const draft=state.drafts.get(result);
    if(draft?.revision&&!draft.openError) {
      mark(draft,renameXml(draft.text,label.trim()));
      await flush(draft);
    }
  }
  render();
  return result;
}

async function moveItems(paths,destination) {
  if(!await ready()) return;
  const errors=[];
  for(const path of paths) {
    try {
      const next=await apiChange("move",path,destination);
      migratePath(path,next);
    } catch(error) {errors.push(name(path)+" · "+error);}
  }
  await refresh();state.expanded.add(destination);state.batch.clear();state.batching=false;
  if(errors.length) toast(errors.join("\n")); else toast("已移动");
  render();
}

function moveDialog(paths) {
  const folders=[entryFor(""),...state.entries.filter(entry=>entry.kind==="folder"&&!paths.some(path=>entry.path===path||entry.path.startsWith(path+"/")))];
  form("移动到",'<select class="field" name="destination" aria-label="目标文件夹">'+folders.map(folder=>'<option value="'+esc(folder.path)+'">'+esc(folder.path||folder.name)+'</option>').join("")+"</select>",
    async data=>moveItems(paths,String(data.get("destination"))),{confirm:"移动"});
}

async function trashItems(paths) {
  if(!await ready()) return;
  const errors=[];
  let fallback=null;
  for(const path of paths) {
    try {
      await apiChange("trash",path);
      if(state.path===path||state.path.startsWith(path+"/"))fallback=parent(path);
      for(const key of state.drafts.keys()) if(key===path||key.startsWith(path+"/"))state.drafts.delete(key);
    } catch(error){errors.push(String(error));}
  }
  await refresh();
  if(fallback!==null) await navigate(fallback);
  state.batch.clear();state.batching=false;render();
  if(errors.length) toast(errors.join("\n"));else toast("已移到回收站");
}

async function copyItems(paths) {
  if(!await ready()) return;
  const errors=[];
  for(const path of paths) {
    try {await apiChange("copy",path);} catch(error){errors.push(String(error));}
  }
  await refresh();state.batch.clear();state.batching=false;render();
  toast(errors.length?errors.join("\n"):"已创建副本");
}

function saveProblem(draft) {
  const previous=document.activeElement;
  state.menu=null;state.dialog={focus:previous,kind:"problem"};
  overlay.innerHTML='<div class="shade"><section class="dialog" role="dialog" aria-modal="true" aria-label="保存失败"><h2>保存失败</h2><p>'+esc(draft.error)+'</p><div class="dialog-actions">'+
    button("dismiss","取消",{cls:"secondary"})+button("save-reload","从磁盘重新载入",{value:draft.path,cls:"secondary"})+
    button("save-recovery","保存恢复副本",{value:draft.path,cls:"secondary"})+button("save-retry","重试",{value:draft.path,cls:"primary"})+'</div></section></div>';
  $('[data-action="save-retry"]').focus();
}

function updateFind(step=0,select=false,reset=step===0) {
  if(!$("#find-query")) return;
  CSS.highlights?.delete("note-find");
  $(".find-current")?.classList.remove("find-current");
  let matches;
  try{matches=noteMatches();$("#find-query").removeAttribute("aria-invalid");}
  catch{ $("#find-query").setAttribute("aria-invalid","true");$("#match-count").textContent="正则无效";return;}
  if(reset)state.findIndex=0;
  else if(!step)state.findIndex=Math.min(state.findIndex,Math.max(0,matches.length-1));
  if(matches.length&&step)state.findIndex=(state.findIndex+matches.length+step)%matches.length;
  $("#match-count").textContent=matches.length?(state.findIndex+1)+" / "+matches.length:"0 / 0";
  const match=matches[state.findIndex];
  if(markdown&&match){
    const block=$('[data-md-index="'+match.index+'"]');
    if(block)highlightMatch({host:block,root:block.querySelector(".md-rendered, code"),index:match.offset,length:match.length});
  }else if(match)highlightMatch(match);
  if(select)$("#find-query")?.focus({preventScroll:true});
}

function noteMatches(){
  const query=$("#find-query")?.value||"";
  return markdown?markdownFind(current().preview?.text??current().text,query,state.findRegex):findMatches(query,state.findRegex);
}

function openFind(mode){
  if(!isNote(currentEntry())||!current()?.ui)return;
  if(!state.find)state.findBookmark=bodyBookmark();
  const source=$("#body-source");
  const activeEditor=document.activeElement?.closest("#body-rich,#body-source,#markdown-blocks");
  const selected=activeEditor?(source?source.value.slice(source.selectionStart,source.selectionEnd):selectedText()):"";
  const query=$("#find-query")?.value??(/\r|\n/.test(selected)?"":selected);
  const replacement=$("#replace-query")?.value;
  if(markdown)current().ui.mdActive=null;
  state.find=true;state.findMode=mode;
  const focus=mode==="replace"&&query?"#replace-query":"#find-query";
  render({focus,query,replacement});
  $(focus)?.select();
}

function closeFind(){
  const previous=state.findBookmark;
  CSS.highlights?.delete("note-find");
  state.find=false;state.findBookmark=null;
  render();
  restoreBodyBookmark(previous);
}

async function printNote(exportPdf){
  if(protectedView()){toast("加密文件暂不提供打印和导出。");return;}
  const entry=currentEntry(),draft=current();
  if(!isNote(entry)||!draft||state.printing||!await ready())return;
  dismiss(false);
  state.printing=true;
  const print=document.createElement("main");
  print.id="print-document";
  print.innerHTML=editorHtml(entry,draft,{reading:true,source:false,mdProps:true},[]);
  for(const el of $$("button, .page-tools, .doc-info, .editor-toolbar, .md-table-actions",print)){
    if(el.matches(".md-link"))el.replaceWith(document.createTextNode(el.textContent));
    else el.remove();
  }
  const title=$(".doc-title",print);
  if(title){const heading=document.createElement("h1");heading.className="print-title";heading.textContent=title.value||entry.name;title.replaceWith(heading);}
  document.body.append(print);
  const cleanup=()=>{print.remove();state.printing=false;};
  try{
    const diagrams=renderDiagrams(print);
    await Promise.all([diagrams,loadEditorImages(entry.path,print),loadInlineBoardImages(entry.path,print),document.fonts.ready]);
    if(exportPdf){
      if(await invoke("export_pdf",{name:entry.name+".pdf"}))toast("已保存 PDF");
      cleanup();
    } else {
      window.addEventListener("afterprint",cleanup,{once:true});
      window.print();
    }
  }catch(error){cleanup();throw error;}
}

function resolveNote(source,value){
  const trail=parent(source).split("/").filter(Boolean);
  value.replaceAll("\\","/").split("/").forEach(part=>{if(!part||part===".")return;if(part==="..")trail.pop();else trail.push(part);});
  return trail.join("/");
}

function relativeNote(source,target){
  const from=parent(source).split("/").filter(Boolean),to=target.split("/");
  while(from.length&&to.length&&from[0]===to[0]){from.shift();to.shift();}
  return [...from.map(()=>".."),...to].join("/");
}

function exportFile(name,text){
  const bytes=typeof text==="string"?new TextEncoder().encode(text):new Uint8Array(text);
  return invoke("save_export",{name,bytes:Array.from(bytes)});
}

function commentAction(action,id) {
  const threads=state.prefs.comments[state.path]??=[];
  const thread=threads.find(comment=>comment.id===id);
  const persist=()=>{savePrefs();render();};
  const author=state.prefs.commentAuthor.trim()||"本机";
  if(action==="send-comment") {
    const input=$("#comment-form [name=text]"), text=input.value.trim();
    if(!text) return;
    threads.push({id:uid(),text,author,replies:[],resolved:false});persist();$("#comment-form [name=text]")?.focus();
  } else if(thread) {
    if(action==="comment-resolve"){thread.resolved=!thread.resolved;persist();}
    else if(action==="comment-delete")form("删除评论","<p>删除这条评论和它的回复？</p>",async()=>{threads.splice(threads.indexOf(thread),1);persist();},{confirm:"删除"});
    else form(action==="comment-reply"?"回复评论":"编辑评论",field("text","评论内容",action==="comment-edit"?thread.text:""),async data=>{
      const text=String(data.get("text")).trim();
      if(!text)throw Error("请输入评论内容。");
      if(action==="comment-reply")thread.replies.push({author,text});else thread.text=text;
      persist();
    });
  }
}


async function handle(action,value,control,event) {
  const rect=control.getBoundingClientRect();
  const draft=current(), entry=currentEntry();
  const closeMenu=()=>dismiss(false);
  if(protectedView()&&(action.startsWith("comment-")||["comments","send-comment","copy-selection","save-recovery"].includes(action))){
    toast("当前操作暂不能用于加密文件。");return;
  }
  if(action.startsWith("comment-")||action==="send-comment") {
    closeMenu();commentAction(action,value);return;
  }
  switch(action) {
    case "hello-login":await helloLogin();break;
    case "history-policy": {
      const policy=await invoke("history_policy");
      const numberField=(key,label)=>'<label>'+esc(label)+'<input class="field" name="'+key+'" type="number" min="0" max="4294967295" step="1" required value="'+esc(policy[key])+'"></label>';
      const own=state.entryUsage?.path===state.path?state.entryUsage:null;
      const current=own?'本文档占用 '+bytes(own.total)+(own.encrypted?'，版本历史含在加密文件内':('，其中版本历史 '+bytes(own.history)+(own.versions?'（'+own.versions+' 个版本）':''))):
        state.usage?'资料库占用 '+bytes(state.usage.total)+'，其中版本历史 '+bytes(state.usage.history)+
        (state.usage.versions?'（'+state.usage.versions+' 个版本）':''):"";
      const usage=current?'<p>'+esc(current)+'。</p>':"";
      form("版本历史保留规则",'<p>此规则适用于每份文档、画板和数据库。同时按天数和条数保留：超过任意一项的版本会被删除。填 0 可关闭对应限制。</p>'+
        usage+'<p>保存后立即清理超出范围的历史。</p>'+
        numberField("days","保留天数")+numberField("latest","保留最近的版本数"),async data=>{
        if(!await ready())throw Error("请先处理未保存的修改。");
        const days=Number(data.get("days")),latest=Number(data.get("latest"));
        if(!days&&!latest)throw Error("保留天数和版本数不能同时为 0。");
        const report=await invoke("set_history_policy",{policy:{days,latest}});
        state.drafts.clear();
        state.history=null;
        loadUsage();
        loadEntryUsage();
        toast("保留规则已保存 · 清理 "+report.removed+" 个版本"+(report.deferred?" · "+report.deferred+" 个加密项目待解锁":"")+(report.failures?" · "+report.failures+" 处暂未清理":""));
      },{confirm:"保存并清理",transaction:true});
      break;
    }
    case "note-lock":if(await ready())await invoke("hello_lock");break;
    case "export-library":closeMenu();await exportLibrary();break;
    case "import-library-zip":closeMenu();await importLibraryZip();break;
    case "open-library-backup":closeMenu();await openLibraryBackup();break;
    case "show-recovery-code":closeMenu();await showRecoveryCode();break;
    case "import-recovery-profile":closeMenu();importRecoveryProfile();break;
    case "outline-toggle":showOutline(control);break;
    case "outline-jump":{
      const pane=$("#main-pane"),index=Number(value),heading=$$(outlineHeadings,pane)[index];
      closeMenu();
      if(heading?.hidden&&heading.dataset.mdIndex!==undefined)markdown?.revealHeading(Number(heading.dataset.mdIndex));
      pane.focus({preventScroll:true});
      $$(outlineHeadings,pane)[index]?.scrollIntoView({block:"start",behavior:"instant"});
      break;
    }
    case "copy-cli":
      await navigator.clipboard.writeText('.\\note.exe --cli --library "<资料库完整路径>" ls | Out-Host');toast("已复制 CLI 命令");break;
    case "file-encrypt":closeMenu();await globalFileDialog("encrypt",value);break;
    case "file-migrate":closeMenu();await globalFileDialog("migrate",value);break;
    case "file-decrypt":closeMenu();await globalFileDialog("decrypt",value);break;
    case "file-unlock":
      if(entryFor(value)?.global_encryption)await globalFileDialog("unlock",value);else unlockProtected(false,value);
      break;
    case "file-recover":unlockProtected(true,value);break;
    case "file-lock":
      closeMenu();
      if(await ready()){
        await invoke("lock_file",{relative:value});discardProtectedDraft(value);await refresh();render();
      }
      break;
    case "vault-unlock":unlockProtected();break;
    case "vault-recover":unlockProtected(true);break;
    case "vault-lock":
      if(await ready()){
        const listing=await invoke("lock_vault");
        if(listing.locked)showLocked(listing);else { applyProtectedLocks(listing);render(); }
      }
      break;
    case "agent-config":closeMenu();await configureAgent();break;
    case "database-sql":closeMenu();await openDatabaseSql();break;
    case "database-schema":closeMenu();await openDatabaseSql(true);break;
    case "agent-test":closeMenu();if(!state.vault)await testAgent();break;
    case "agent-toggle":case "agent-chat":{
      if(protectedView())break;
      const text=agentContext(true);
      closeMenu();
      if(action==="agent-toggle"&&agentPanel.visible)agentPanel.close();
      else await agentPanel.show(text);
      break;
    }
    case "web-search":
      closeMenu();await invoke("web_search",{provider:state.prefs.webSearch,query:value});break;
    case "copy-selection":
      dismiss();await navigator.clipboard.writeText(markdown?.clipboardText(true)||value);break;
    case "print":case "export-pdf":await printNote(action==="export-pdf");break;
    case "find-mode":openFind(value);break;
    case "find-regex":state.findRegex=!state.findRegex;openFind(state.findMode);updateFind();break;
    case "doc-info":
      closeMenu();form("文档信息",'<p>'+esc(entry.name)+'</p><p>创建于 '+date(entry.created)+'<br>修改于 '+date(entry.modified)+'<br>'+draft.text.length+' 字符</p>',async()=>{}, {confirm:"关闭"});break;
    case "typewriter":closeMenu();draft.ui.typewriter=!draft.ui.typewriter;render();markdown?.focusStart();break;
    case "open-markdown":closeMenu();await invoke("open_markdown");break;
    case "preference":{
      const [key,setting]=JSON.parse(value);
      if(Object.hasOwn(state.prefs,key)){state.prefs[key]=setting;savePrefs();render();}
      break;
    }
    case "settings-back":await navigate(entryFor(state.prefs.lastPath)?state.prefs.lastPath:"");break;
    case "shortcut-reset":
      form("恢复默认快捷键","<p>恢复本机所有自定义快捷键？</p>",async()=>{state.prefs.keys={};savePrefs();render();},{confirm:"恢复"});break;
    case "shortcut-edit":{
      const definition=editableShortcuts.find(([key])=>key===value);
      if(!definition)break;
      let candidate=state.prefs.keys[value]??value;
      form("修改快捷键",'<p>'+esc(definition[1])+'</p><input class="field" id="capture-shortcut" readonly aria-label="按下新的快捷键" value="'+esc(showShortcut(candidate))+'">',async()=>{
        if(editorChords.has(candidate))throw Error("这个快捷键已保留给正文编辑。");
        const used=editableShortcuts.find(([key])=>key!==value&&(state.prefs.keys[key]??key)===candidate);
        if(candidate&&used)throw Error("这个快捷键已用于「"+used[1]+"」。");
        state.prefs.keys[value]=candidate;savePrefs();render();
      });
      $("#capture-shortcut").addEventListener("keydown",event=>{
        if(event.key==="Escape"||event.key==="Tab"&&!event.ctrlKey)return;
        event.preventDefault();event.stopPropagation();
        if(event.key==="Backspace"||event.key==="Delete")candidate="";
        else if(event.ctrlKey&&!event.altKey&&!event.isComposing&&/^[a-z0-9.]$/i.test(event.key))candidate=(event.shiftKey?"shift:":"")+event.key.toLowerCase();
        event.target.value=showShortcut(candidate);
      });
      break;
    }
    case "embedded-board-open":{
      const board=control.closest(".embedded-drawing");
      await openInlineDrawing(board);
      break;
    }
    case "embedded-db-open":{
      const attrs=JSON.parse(control.closest(".embedded-table").dataset.tableSource);
      await openEmbeddedDatabase(entry.path,attrs);break;
    }
    case "md-plus":
      markdownInsertIndex=Number(value);markdown?.activate(markdownInsertIndex);
      markdown?.slash(markdownInsertIndex,true);break;
    case "md-block-menu":{
      const index=Number(value),block=parseMarkdown(draft.text).blocks[index];
      if(!block)break;
      const controls=[menuRow("md-move-up","向上移动",index),menuRow("md-move-down","向下移动",index)];
      if(/^h[1-6]$/.test(block.kind))controls.push(menuRow("md-fold","折叠或展开内容",index));
      pop(controls.join("")+divider+markdownBlocks.slice(0,8).map(([kind,label])=>menuRow("md-convert","转换为 "+label,JSON.stringify([index,kind]))).join(""),rect);
      break;
    }
    case "md-move-up":case "md-move-down":
      closeMenu();markdown?.move(Number(value),action==="md-move-up"?-1:1);break;
    case "md-fold":closeMenu();markdown?.fold(Number(value));break;
    case "md-convert":{
      closeMenu();const [index,kind]=JSON.parse(value);markdown?.format(kind,index);break;
    }
    case "md-insert":{
      const controller=markdown,index=markdownInsertIndex;
      closeMenu();
      if(["image","file"].includes(value)){
        const selected=await invoke("editor_file",{imageOnly:value==="image"});
        if(selected&&controller===markdown){
          const path=await invoke("put_markdown_asset",{document:entry.path,name:selected.name,bytes:selected.bytes});
          controller.format(value,index,true,{name:selected.name,url:path.split("/").map(encodeURIComponent).join("/")});
        }
      }else controller?.format(value,index,true);
      break;
    }
    case "md-format":{
      const selection=markdown?.selection();
      const index=draft.ui.mdActive??selection?.index??0;
      markdown?.activate(index);markdown?.format(value,index);break;
    }
    case "md-table-row":case "md-table-col":case "md-table-drop-row":case "md-table-drop-col":
      markdown?.table({"md-table-row":"add-row","md-table-col":"add-col","md-table-drop-row":"drop-row","md-table-drop-col":"drop-col"}[action],Number(value));break;
    case "md-property-new":
      form("添加属性",field("name","属性名称")+'<div style="height:8px"></div>'+field("value","YAML 值"),async data=>{
        changeNote(draft,setFrontMatter(draft.text,String(data.get("name")).trim(),String(data.get("value"))));
        draft.ui.mdProps=true;render();
      },{confirm:"添加"});break;
    case "md-property-delete":{
      const prop=frontMatter(draft.text)?.props[Number(value)];
      if(prop)form("删除属性","<p>"+esc(prop.name)+"</p>",async()=>{
        changeNote(draft,setFrontMatter(draft.text,prop.name,"",{existing:prop.name,remove:true}));render();
      },{confirm:"删除"});
      break;
    }
    case "md-follow":{
      let target=value.replace(/#.*$/,"").replace(/^<|>$/g,"");
      try{target=decodeURIComponent(target);}catch{}
      const match=entryFor(resolveNote(entry.path,target))||state.entries.find(item=>isNote(item)&&item.name.toLowerCase()===target.toLowerCase());
      if(match)await navigate(match.path);else toast("当前资料库中找不到此链接目标。");
      break;
    }
    case "open": {
      const sidebarFolder=control.matches(".tree-open")&&entryFor(value)?.kind==="folder";
      if(sidebarFolder&&event.detail>1&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey)break;
      if(event.shiftKey&&entry.kind==="folder"&&entryFor(value)?.parent===entry.path) {
        state.batching=true;
        const list=children(state,entry.path), target=list.findIndex(row=>row.path===value);
        const start=list.findIndex(row=>row.path===state.batchAnchor);
        for(const item of list.slice(start<0?target:Math.min(start,target),start<0?target+1:Math.max(start,target)+1)) state.batch.add(item.path);
        render();break;
      }
      if(state.batching&&entryFor(value)?.parent===entry.path&&!control.matches(".tree-open")) {
        if(state.batch.has(value))state.batch.delete(value);else state.batch.add(value);
        state.batchAnchor=value;render();break;
      }
      closeMenu();
      state.batchAnchor=value;
      await navigate(value,{background:event.ctrlKey||event.button===1,sidebarFolder});
      break;
    }
    case "side":state.side=!state.side;render();break;
    case "settings":await navigate(SETTINGS);loadUsage();break;
    case "settings-section":state.settings=value;render();break;
    case "toggle-folder":
      changeTreeBranch(value,!state.expanded.has(value));break;
    case "tree-expand-all":case "tree-collapse-all":
      closeMenu();changeTreeBranch(value,action==="tree-expand-all",true);break;
    case "select-folder": {
      closeMenu();
      if(folderPending||!state.signedIn)break;
      const epoch=workspaceEpoch;
      folderPending=true;
      try{
        if(!await ready()||epoch!==workspaceEpoch)break;
        if(!state.root)render();
        const listing=await invoke("select_folder");
        if(epoch!==workspaceEpoch)break;
        if(listing){state.rootError="";applyListing(listing,true);render({restoreScroll:false});}
      }finally{
        folderPending=false;
        if(state.signedIn&&!state.root)render();
      }
      break;
    }
    case "new":newMenu(value,rect);break;
    case "create":
      closeMenu();
      if(value==="folder") {
        const target=state.newFolder;
        form("新建文件夹",field("name","文件夹名称"),async data=>create("folder",target,String(data.get("name"))),{confirm:"创建"});
      } else {await create(value,state.newFolder);state.prefs.lastNewType=value;savePrefs();}
      break;
    case "import": {
      closeMenu();
      if(!await ready())break;
      const items=await invoke("import_files",{folder:value});
      if(items.length){await refresh();render();toast("已导入 "+items.length+" 个文件");}
      break;
    }
    case "context":contextMenu(value,rect,Boolean(control.closest(".tree-line")));break;
    case "views":layoutMenu(rect);break;
    case "view":case "sort":
      closeMenu();state.prefs[action]=value;savePrefs();render();break;
    case "descending":case "folder-first": {
      closeMenu();
      const key=action==="folder-first"?"folderFirst":"descending";
      state.prefs[key]=!state.prefs[key];savePrefs();render();break;
    }
    case "rename":
      closeMenu();form("重命名",field("name","新名称",name(value)),async data=>rename(value,String(data.get("name"))));break;
    case "move":closeMenu();moveDialog([value]);break;
    case "copy":closeMenu();await copyItems([value]);break;
    case "pin":
      closeMenu();
      state.prefs.pinned=state.prefs.pinned.includes(value)?state.prefs.pinned.filter(path=>path!==value):[...state.prefs.pinned,value];
      savePrefs();render();break;
    case "batch":
      closeMenu();
      if(state.path!==value)await navigate(value);
      state.batching=true;state.batch.clear();render();break;
    case "end-batch":state.batching=false;state.batch.clear();render();break;
    case "batch-copy":await copyItems([...state.batch]);break;
    case "batch-move":moveDialog([...state.batch]);break;
    case "ask-trash":case "batch-trash": {
      closeMenu();
      const paths=action==="batch-trash"?[...state.batch]:[value];
      form("移到回收站",'<p>将 '+(paths.length===1?"「"+esc(name(paths[0]))+"」":paths.length+" 项")+" 移到回收站？</p>",async()=>trashItems(paths),{confirm:"删除"});
      break;
    }
    case "ask-restore":case "ask-purge": {
      const purge=action==="ask-purge", item=state.trash.find(item=>item.id===value);
      form(purge?"彻底删除":"恢复",'<p>'+esc(item.path)+'</p>',async()=>{
        await apiChange(purge?"purge":"restore",value);await refresh();render();
        toast(purge?"已彻底删除":"已恢复");
      },{confirm:purge?"彻底删除":"恢复"});
      break;
    }
    case "copy-relative":case "copy-path": {
      closeMenu();
      const path=copyablePath(value,action==="copy-relative");
      if(path===null)break;
      await navigator.clipboard.writeText(path);
      toast("已复制路径");break;
    }
    case "open-tab":closeMenu();await navigate(value,{background:true});break;
    case "new-tab":
      closeMenu();
      if(!await ready())break;
      state.tabs.push(tab(""));state.active=state.tabs.length-1;await navigate("",{record:false});break;
    case "switch-tab":await activateTab(Number(value));break;
    case "close-tab":await closeTab(Number(value));break;
    case "pin-tab":closeMenu();state.tabs[Number(value)].pinned=!state.tabs[Number(value)].pinned;render();break;
    case "split": {
      closeMenu();
      if(!await ready())break;
      if(value===state.path) {
        const reference=state.tabs.find(tab=>tab.path!==value&&entryFor(tab.path)?.kind!=="settings");
        if(!reference){toast("先打开另一篇文档，再选择“在右侧打开”。");break;}
        value=reference.path;
      }
      await load(value);
      revealTreePath(value);currentTab().split=value;render({reveal:value});break;
    }
    case "close-split":currentTab().split=null;render();break;
    case "search":searchDialog();break;
    case "search-case":case "search-title": {
      const key=action==="search-case"?"caseSensitive":"titleOnly";
      state.dialog[key]=!state.dialog[key];control.classList.toggle("on",state.dialog[key]);
      $("#search-query").focus();await runSearch();break;
    }
    case "dismiss":dismiss();break;
    case "save-status":
      if(draft?.error)saveProblem(draft);else await saveCurrent();
      break;
    case "save-retry": {
      const currentDraft=state.drafts.get(value);
      if(await flush(currentDraft)){dismiss();toast("已保存");}
      else saveProblem(currentDraft);
      break;
    }
    case "save-reload":
      await load(value,true);dismiss(false);render();toast("已从磁盘重新载入");break;
    case "save-recovery": {
      const recovery=await apiChange("recovery",value,state.drafts.get(value).text);
      await load(value,true);await refresh();dismiss(false);await navigate(recovery);toast("已保存恢复副本");break;
    }
    case "comments":
      closeMenu();if(!draft?.ui)break;
      draft.ui.comments=!draft.ui.comments;render({focus:draft.ui.comments?"#comment-form [name=text]":undefined});break;
    case "reading":
      closeMenu();draft.ui.reading=!draft.ui.reading;draft.ui.source=false;render();break;
    case "focus-mode":closeMenu();state.focus=!state.focus;render();break;
    case "wide":
      pop([["default","默认"],["wide","较宽"],["full","全宽"]].map(([key,label])=>
        menuRow("set-width",((draft.ui.pageWidth??state.prefs.pageWidth)===key?"✓ ":"")+label,key)).join(""),rect);break;
    case "set-width":closeMenu();draft.ui.pageWidth=value;render();break;
    case "source":
      draft.ui.source=!draft.ui.source;
      render({focus:draft.ui.reading?undefined:"#body-source"});break;
    case "add-property":
      form("添加属性",field("name","属性名称")+'<div style="height:8px"></div>'+field("value","属性值"),async data=>{
        changeNote(draft,addProperty(draft.text,String(data.get("name")).trim(),String(data.get("value"))));
        render();$(".properties")?.setAttribute("open","");
      },{confirm:"添加"});break;
    case "slash": {
      const context=slashContext(true);
      if(context)pop(slashRows(context.query),rect,{mode:"slash",focus:false});
      break;
    }
    case "insert":{
      closeMenu();
      editNoteTogether(()=>applyFormat(value,true));
      if(value==="board"){
        const blocks=$$(".embedded-drawing",$("#body-rich"));
        const newest=blocks.findIndex(block=>block.querySelector('[data-action="embedded-board-open"][data-value=""]'));
        if(newest>=0)openEmbeddedBoard(draft,newest);
      }
      break;
    }
    case "format":editNoteTogether(()=>applyFormat(value,false));break;
    case "start-find":
      closeMenu();openFind("find");break;
    case "close-find":closeFind();break;
    case "find-prev":case "find-next":updateFind(action==="find-prev"?-1:1,true);break;
    case "replace-one":case "replace-all": {
      if(draft.ui.reading||draft.preview){toast("当前文档为只读。");break;}
      let matches;
      try{matches=noteMatches();}catch{break;}
      const index=state.findIndex;
      const selection=action==="replace-all"?matches:matches.slice(index,index+1);
      if(markdown){
        const replacement=$("#replace-query").value.replace(/\r?\n/g," ");
        const text=[...selection].reverse().reduce((raw,match)=>raw.slice(0,match.from)+replacement+raw.slice(match.to),draft.text);
        markdown.replace(text);
      }else replaceMatches(selection,$("#replace-query").value);
      state.findIndex=index;updateFind(0,false,false);break;
    }
    case "history":
      closeMenu();
      if(!await ready())break;
      state.history=await invoke("history",{path:entry.path});render();break;
    case "history-close":state.history=null;draft.preview=null;render();break;
    case "history-preview": {
      const text=await apiChange("snapshot",entry.path,value);
      draft.preview={text,date:state.history.find(item=>item.id===value).date};render();break;
    }
    case "exit-version":draft.preview=null;render();break;
    case "restore-version":
      form("恢复此版本","<p>当前内容会保存在版本历史中。</p>",async()=>{
        if(isNote(entry))changeNote(draft,draft.preview.text);else mark(draft,draft.preview.text);
        if(!await flush(draft))throw Error(draft.error);draft.preview=null;
        if(["db","board"].includes(entry.kind))await load(entry.path,true);
        state.history=await invoke("history",{path:entry.path});render();
      },{confirm:"恢复"});break;
  }
}

function openEmbeddedBoard(draft,index){
  const raw=embeddedBoardAt(draft.text,index);
  if(!raw){toast("无法读取此内嵌画板。");return;}
  draft.embeddedBoard={index,model:reconcileScene(JSON.parse(raw)),board:{},error:draft.error,dirty:draft.dirty,saved:draft.saved};
  state.find=false;state.history=null;render({focus:"#board-editor canvas"});
}

async function openInlineDrawing(board){
  if(!board?.closest('#body-rich[contenteditable="true"]')||!await ready())return;
  const index=$$(".embedded-drawing",$("#body-rich")).indexOf(board);
  if(index>=0)openEmbeddedBoard(current(),index);
}

async function openEmbeddedDatabase(owner,attrs){
  const target=resolveNote(owner,attrs.src), existing=entryFor(target);
  if(!existing)state.embeddedTables.set(target,{path:target,parent:parent(target),name:stem(target),kind:"db"});
  await navigate(target);
  const draft=state.drafts.get(target);
  if(!draft||state.path!==target)return;
  draft.dbOwner=owner;
  if(draft.model&&attrs.table){
    const sheet=draft.model.sheets.find(sheet=>sheet.name===attrs.table);
    if(sheet)draft.db.sheet=sheet.id;
  }
  render();
}

function dismissHistoryPanel(){
  if(!state.history||current()?.preview)return;
  state.history=null;$(".history-panel")?.remove();
}

document.addEventListener("pointerdown",event=>{
  current()?.ui?.editHistory?.stopGrouping();
  if(!event.target.closest(".history-panel"))dismissHistoryPanel();
  if(event.target.closest('[data-action="format"],[data-action="slash"],[data-action="insert"],[data-action="md-format"],[data-action="md-insert"]')) event.preventDefault();
  if(state.menu&&!event.target.closest(".popup, [data-action='new'],[data-action='views'],[data-action='context'],[data-action='slash'],[data-action='outline-toggle']")) {
    const keepSlash=state.menu.mode==="slash"&&event.target.closest("#body-source,#body-rich,[data-md-edit]");
    if(!keepSlash)dismiss(false);
  }
});
window.addEventListener("resize",()=>{if(state.menu?.mode==="outline")dismiss();});
document.addEventListener("click",event=>{
  const control=event.target.closest("button[data-action]");
  if(!control) {if(event.target.matches(".shade"))dismiss();return;}
  const {action,value}=control.dataset;
  handle(action,value,control,event).catch(error=>toast(String(error)));
});
document.addEventListener("dblclick",event=>{
  const image=event.target.closest("#main-pane #markdown-editor img[data-md-asset]");
  if(image){event.preventDefault();imagePreview.show(image);return;}
  const row=event.target.closest('.tree-line[data-folder="true"]');
  if(row&&!state.dialog&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey&&
    !event.target.closest("button:not(.tree-open)")){
    event.preventDefault();const path=row.dataset.path;
    changeTreeBranch(path,!state.expanded.has(path));return;
  }
  const board=event.target.closest(".embedded-drawing");
  if(board&&!event.target.closest("button"))void openInlineDrawing(board).catch(error=>toast(String(error)));
});

document.addEventListener("auxclick",event=>{
  if(event.button!==1)return;
  const control=event.target.closest(".tree-open,.card-open,[data-action='switch-tab']");
  if(!control)return;
  event.preventDefault();
  if(control.dataset.action==="switch-tab")void closeTab(Number(control.dataset.value));
  else void navigate(control.dataset.value,{background:true});
});

document.addEventListener("contextmenu",event=>{
  const row=event.target.closest("[data-drag],.tree-line,.tab");
  const text=event.target.closest("#markdown-editor,#body-rich")&&selectedText().trim();
  if(text&&!protectedView()){
    event.preventDefault();
    pop(menuRow("copy-selection","复制",markdown?.clipboardText()||text)+menuRow("web-search","网页搜索",text),{top:event.clientY,bottom:event.clientY,left:event.clientX});
    return;
  }
  if(protectedView()&&!row){event.preventDefault();return;}
  if(!row)return;
  event.preventDefault();
  const rect={top:event.clientY,bottom:event.clientY,left:event.clientX};
  if(row.matches(".tab")) {
    const index=Number(row.dataset.tab), tab=state.tabs[index];
    pop(menuRow("pin-tab",tab.pinned?"取消固定":"固定标签页",index)+menuRow("close-tab","关闭标签页",index),rect);
  } else contextMenu(row.dataset.path??row.dataset.drag,rect,row.matches(".tree-line"));
});

for(const type of ["copy","cut","paste"]){
  document.addEventListener(type,event=>markdown?.clipboard(event));
}

document.addEventListener("submit",async event=>{
  if(event.target.id==="comment-form"){
    event.preventDefault();commentAction("send-comment");return;
  }
  if(!event.target.matches(".dialog"))return;
  event.preventDefault();
  const dialog=state.dialog, buttons=[...event.target.querySelectorAll("[type=submit]")];
  if(dialog.running)return;
  dialog.running=true;
  buttons.forEach(button=>button.disabled=true);
  try {
    await dialog.submit(new FormData(event.target));
    if(state.dialog===dialog)dismiss(false);
  }catch(error){
    if(state.dialog===dialog){
      dialog.running=false;
      const output=$(".form-error");output.textContent=String(error);output.hidden=false;buttons.forEach(button=>button.disabled=false);
    }else toast(String(error));
  }
});

function editEvent(target) {
  const draft=current(), entry=currentEntry();
  if(!draft||draft.openError)return;
  if(target.matches("#body-source,#body-rich")||target.closest("#body-rich")?.isContentEditable) {
    const editor=target.matches("#body-source")?target:$("#body-rich");
    if(draft.ui.reading||draft.preview)return;
    if(editor.id==="body-rich")editor.classList.toggle("is-empty",!editor.textContent.trim()&&!editor.querySelector("hr,table,.task"));
    const previous=noteInput?.editor===editor?noteInput:null;
    noteInput=null;
    const group=previous?typingGroup(previous.type,editor.id,previous.cursor,bodyBookmark(editor)):null;
    changeNote(draft,readEditor(draft,entry,editor),{cursor:previous?.cursor??bodyBookmark(editor),group});
    updateOutline();
    const context=slashContext(false);
    if(context)pop(slashRows(context.query),context.anchor,{mode:"slash",focus:false});
    else if(state.menu?.mode==="slash")dismiss(false);
    if(state.find)updateFind();
  }
}

document.addEventListener("beforeinput",event=>{
  const target=event.target,editor=target.closest("#main-pane :is(#body-source,#body-rich)");
  if(event.cancelable&&(event.inputType==="historyUndo"||event.inputType==="historyRedo")&&
    (editor||target.matches("#main-pane [data-md-edit],#main-pane .md-selection-input"))&&undoNote(event.inputType==="historyRedo")){
    event.preventDefault();return;
  }
  if(editor&&(!event.isComposing||noteInput?.editor!==editor)){
    noteInput={editor,cursor:bodyBookmark(editor),type:event.inputType};
  }
});

document.addEventListener("input",event=>{
  const target=event.target;
  if(target.id==="search-query"){if(!event.isComposing)void runSearch();return;}
  if(target.id==="find-query"){updateFind();return;}
  if(target.closest("#main-pane"))dismissHistoryPanel();
  if(!event.isComposing)editEvent(target);
});
document.addEventListener("compositionend",event=>{
  composing=false;
  if(event.target.id==="search-query")void runSearch();else editEvent(event.target);
  if(deferredFocusSave){deferredFocusSave=false;queueMicrotask(saveAfterFocusChange);}
});
document.addEventListener("compositionstart",()=>{composing=true;});
document.addEventListener("change",event=>{
  const target=event.target;
  if(target.dataset.pref&&Object.hasOwn(state.prefs,target.dataset.pref)){
    state.prefs[target.dataset.pref]=target.type==="checkbox"?target.checked:target.value;
    savePrefs();applyAppearance();return;
  }
  if(target.matches(".task input")&&target.closest("#body-rich")?.isContentEditable)editEvent(target);
});

document.addEventListener("keydown",event=>{
  if(event.defaultPrevented||composing||event.isComposing||event.keyCode===229)return;
  const key=event.key.toLowerCase(), entry=currentEntry(), draft=current();
  if((key==="enter"||key===" ")&&event.target.matches("#main-pane #markdown-editor img[data-md-asset]")){
    event.preventDefault();imagePreview.show(event.target);return;
  }
  if(key==="escape") {
    if(state.dialog||state.menu){dismiss();return;}
    if(state.find){closeFind();return;}
    if(state.history){state.history=null;draft.preview=null;render();return;}
    if(state.focus){state.focus=false;render();return;}
    if(state.batching){state.batching=false;state.batch.clear();render();return;}
    if(event.target.id==="title"){
      event.target.value=draft.fresh?"":entry.name;event.target.blur();
    }
    return;
  }
  if(state.dialog?.kind==="search"&&searchKey(event))return;
  if(state.menu&&menuKey(event))return;
  if(state.dialog||!state.signedIn||(!state.root&&!standalone))return;
  if(state.locked)return;
  if(["arrowleft","arrowright","arrowup","arrowdown","home","end","pageup","pagedown"].includes(key))draft?.ui?.editHistory?.stopGrouping();
  const windowFocus=event.target===document.body||event.target===document.documentElement||event.target===app||event.target===$("#main-pane");
  const bodyFocus=event.target.closest("#main-pane :is(#body-source,#body-rich,#markdown-blocks,[data-action=replace-one],[data-action=replace-all])")&&
    !event.target.matches("[data-md-cell],[data-md-check]");
  if((windowFocus||bodyFocus)&&(event.ctrlKey||event.metaKey)&&!event.altKey&&["z","y"].includes(key)&&undoNote(key==="y"||event.shiftKey)){
    event.preventDefault();return;
  }
  if(windowFocus&&isNote(entry)){
    if(key==="a"&&(event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&selectDocumentBody()){
      event.preventDefault();return;
    }
    if((key==="delete"||key==="backspace")&&deleteDocumentSelection()){
      event.preventDefault();return;
    }
  }
  if(event.target.id==="find-query"&&key==="enter"){event.preventDefault();updateFind(event.shiftKey?-1:1,true);return;}
  if(key==="f3"&&isNote(entry)&&draft?.ui){
    event.preventDefault();
    if(state.find)updateFind(event.shiftKey?-1:1,true);else openFind("find");
    return;
  }
  if(markdown?.key(event))return;
  if(event.target.id==="title"&&key==="enter"){
    event.preventDefault();event.target.blur();if(markdown)markdown.activate(0,0);else $("#body-source,#body-rich")?.focus();return;
  }
  if(event.key===" "&&event.target.matches("#body-rich[contenteditable]")&&editNoteTogether(()=>markdownShortcut(event)))return;
  if(event.altKey&&["arrowleft","arrowright"].includes(key)){
    event.preventDefault();void navigateHistory(key==="arrowleft"?-1:1);return;
  }
  if(event.shiftKey&&key==="f10"){
    const row=event.target.closest("[data-drag],.tree-line");
    if(row){event.preventDefault();contextMenu(row.dataset.path??row.dataset.drag,row.getBoundingClientRect(),row.matches(".tree-line"));}
    return;
  }
  if(key==="f2"){
    const target=event.target.closest("[data-drag]")?.dataset.drag??state.path;
    if(target&&target!==SETTINGS){event.preventDefault();form("重命名",field("name","新名称",name(target)),async data=>rename(target,String(data.get("name"))));}
    return;
  }
  if(key==="f6"){
    event.preventDefault();
    if(event.target.closest(".tree"))$("#main-pane").focus();
    else $(".tree-line.active .tree-open, .tree-open")?.focus();
    return;
  }
  if(!(event.ctrlKey||(IS_MAC&&event.metaKey))||event.altKey)return;
  const strong=event.shiftKey;
  const shortcuts={
    "j":()=>searchDialog(),
    "f":()=>openFind("find"),
    "p":()=>printNote(false),
    "s":saveCurrent,
    "w":async()=>{if(standalone){if(await ready())await invoke("exit");}else await closeTab(state.active);},
    "o":()=>invoke("open_markdown"),
    "n":()=>create(state.prefs.newType==="remember"?state.prefs.lastNewType:state.prefs.newType,entry.kind==="folder"?entry.path:parent(state.path)),
    "t":()=>handle("new-tab",undefined,app,event),
    "tab":()=>activateTab((state.active+1)%state.tabs.length),
    "shift:tab":()=>activateTab((state.active+state.tabs.length-1)%state.tabs.length),
    "shift:t":async()=>{
      if(!await ready())return;
      while(state.closed.length){
        const tab=state.closed.pop();
        if(entryFor(tab.path)){state.tabs.push(tab);state.active=state.tabs.length-1;await navigate(tab.path,{record:false});break;}
      }
    },
    "shift:h":()=>openFind("replace"),
    "shift:b":()=>{
      state.side=true;
      revealTreePath(state.path);render({reveal:state.path});treeRow(state.path)?.querySelector(".tree-open")?.focus({preventScroll:true});
    },
    ".":()=>{if(isNote(entry)){state.focus=!state.focus;render();}}
  };
  if(standalone&&["n","j","t","tab"].includes(key))return;
  const chord=(strong?"shift:":"")+key;
  const binding=editableShortcuts.find(([id])=>(state.prefs.keys[id]??id)===chord)?.[0];
  const alias=chord==="h"&&(state.prefs.keys["shift:h"]??"shift:h")==="shift:h"?"shift:h":chord;
  const run=shortcuts[binding||(!editableShortcuts.some(([id])=>id===chord)?alias:"")];
  if(run){event.preventDefault();Promise.resolve().then(run).catch(error=>toast(String(error)));}
});

document.addEventListener("focusout",event=>{
  if(event.target.id!=="title"||!event.target.isConnected)return;
  const path=state.path, title=event.target.value.trim();
  if(!title||title===name(path))return;
  rename(path,title).catch(error=>{toast(String(error));if(event.target.isConnected){event.target.focus();event.target.select();}});
});

document.addEventListener("focusout",event=>{
  const editor=event.target.closest(".article,.database-editor,.board-editor");
  if(!editor||editor.contains(event.relatedTarget)||event.relatedTarget?.closest(".popup"))return;
  queueMicrotask(()=>{if(editor.isConnected&&!editor.contains(document.activeElement))saveAfterFocusChange();});
});
window.addEventListener("blur",saveAfterFocusChange);
document.addEventListener("visibilitychange",()=>{
  if(document.hidden)saveAfterFocusChange();
});

document.addEventListener("dragstart",event=>{
  if(protectedView()){event.preventDefault();return;}
  const row=event.target.closest("[data-drag]");
  if(!row)return;
  state.drag=row.dataset.drag;
  event.dataTransfer.setData("text/plain",state.drag);
  event.dataTransfer.effectAllowed="move";
});
document.addEventListener("dragover",event=>{
  const row=event.target.closest("[data-drop]");
  if(!row||state.drag===null||row.dataset.drop===state.drag)return;
  event.preventDefault();
  event.dataTransfer.dropEffect="move";
  $$(".drop-target").forEach(previous=>{if(previous!==row)previous.classList.remove("drop-target");});
  row.classList.add("drop-target");
});
document.addEventListener("dragend",()=>{
  state.drag=null;$$(".drop-target").forEach(el=>el.classList.remove("drop-target"));
});
document.addEventListener("drop",event=>{
  const row=event.target.closest("[data-drop]"), from=state.drag;
  if(!row||from===null)return;
  event.preventDefault();
  state.drag=null;row.classList.remove("drop-target");
  const to=row.dataset.drop;
  if(from===to)return;
  if(row.dataset.folder==="true") void moveItems([from],to).catch(error=>toast(String(error)));
  else if(parent(from)===parent(to)&&state.prefs.sort==="manual"){
    const folder=parent(from), order=children(state,folder).map(entry=>entry.path).filter(path=>path!==from);
    order.splice(order.indexOf(to),0,from);state.prefs.order[folder]=order;savePrefs();render();
  }
});

function clearWorkspace(){
  state.signedIn=false;
  state.rootError="";
  state.focus=false;
  state.drag=null;
  state.findBookmark=null;
  state.printing=false;
  composing=false;deferredFocusSave=false;
  dismiss(false);
  document.getSelection()?.removeAllRanges();
  toastHost.replaceChildren();
  applyListing({root:"",name:"Note",entries:[],trash:[]},true);
  render({restoreScroll:false});
}

async function openWorkspace(){
  const epoch=workspaceEpoch;
  let listing, rootError="";
  try{listing=await invoke(standalone?"list":"startup_library");}
  catch(error){if(standalone)throw error;rootError=String(error);}
  if(epoch!==workspaceEpoch)return;
  state.signedIn=true;
  state.rootError=rootError;
  if(!listing){render({restoreScroll:false});return;}
  applyListing(listing,true);
  if(standalone&&state.entries[0])await navigate(state.entries[0].path);
  else if(state.prefs.startup==="last"&&state.prefs.lastPath&&entryFor(state.prefs.lastPath))await navigate(state.prefs.lastPath);
  else render();
}

async function helloLogin(){
  if(loginPending)return;
  loginPending=true;
  render();
  try{
    await invoke("hello_login");
    await openWorkspace();
  }catch(error){toast(String(error));}
  finally{loginPending=false;if(!state.signedIn)render();}
}

async function boot() {
  if(!native) {
    app.innerHTML='<div class="boot">请从桌面程序打开 Note。</div>';
    return;
  }
  await native.event.listen("request-close",async()=>{
    if(closing||state.dialog?.transaction&&state.dialog.running)return;
    closing=true;
    try{
      if(composing){toast("请先完成正在输入的文字，再关闭 Note。");return;}
      if(await ready())await invoke("exit");
    }catch(error){toast(String(error));}
    finally{closing=false;}
  });
  await native.event.listen("window-focus-lost",saveAfterFocusChange);
  await native.event.listen("save-before-idle-lock",saveAfterFocusChange);
  if(!standalone)await native.event.listen("history-cleanup-warning",event=>toast(event.payload));
  await native.event.listen("note-locked",clearWorkspace);
  if(!standalone)await native.event.listen("vault-locked",async()=>{
    if(!state.signedIn||!state.root)return;
    const epoch=workspaceEpoch;
    try{
      const listing=await invoke("list");
      if(epoch!==workspaceEpoch)return;
      if(listing.locked)showLocked(listing);
      else applyProtectedLocks(listing);
    }catch(error){if(epoch===workspaceEpoch)toast(String(error));}
  });
  if(await invoke("hello_session"))await openWorkspace();else clearWorkspace();
}

for(const kind of ["copy","cut","contextmenu"]){
  document.addEventListener(kind,event=>{
    if(!protectedView()||state.locked||event.target.closest(".dialog input"))return;
    if(kind!=="contextmenu"||!event.target.closest("[data-drag],.tree-line,.tab")){
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },true);
}
for(const kind of ["pointerdown","keydown","wheel"]){
  document.addEventListener(kind,event=>{
    if(!state.signedIn||!event.isTrusted||Date.now()-lastVaultActivity<5000)return;
    lastVaultActivity=Date.now();
    void invoke("vault_activity").catch(()=>{});
  },true);
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change",()=>{
  if(document.documentElement.dataset.theme==="system"){
    boardEditor?.redraw();
    void renderDiagrams();
  }
});

boot().catch(error=>{
  app.innerHTML='<div class="boot" role="alert">无法打开资料库 · '+esc(error)+'</div>';
});

