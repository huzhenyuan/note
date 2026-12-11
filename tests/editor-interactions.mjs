import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
import {mkdtemp,readFile,realpath,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {basename,dirname,join,resolve} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

const browser=process.env.NOTE_BROWSER||[
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].find(existsSync);
const frontend=fileURLToPath(new URL("../ui/",import.meta.url));
const files={
  "笔记.md":"# 编辑测试\n\n开头\n\n相同 相同\n\n![图片](.assets/photo.png)\n\n图片后面\n\n1. 第一项\n2. 第二项\n\n- [ ] 待办\n\n| 名称 | 状态 |\n| --- | --- |\n| 任务 | 未完成 |\n",
  "富文本.xml":"<title>富文本</title><p>富文本正文</p><p>另一段</p>",
  "表格.sqlite":JSON.stringify({fields:["名称","备注"],rows:[["甲","原值"],["乙","原值"]]}),
  "画板.excalidraw":JSON.stringify({type:"excalidraw",version:2,appState:{viewBackgroundColor:"#ffffff"},files:{},elements:[
    {id:"a",type:"rectangle",x:20,y:20,width:100,height:60,strokeColor:"#242526",backgroundColor:"transparent",opacity:100}
  ]})
};
const fixture=JSON.stringify(files);
const png=JSON.stringify([...Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==","base64")]);
const mock='const saved='+fixture+';const png='+png+`;window.noteTest={calls:[],saved,versions:{}};
window.print=()=>noteTest.calls.push({command:'print'});
const kinds={xml:'doc',md:'md',sqlite:'db',excalidraw:'board'};
const entries=Object.keys(saved).map(path=>({path,name:path.split('.')[0],parent:'',kind:kinds[path.split('.').at(-1)]}));
const revisions={};
window.__TAURI__={event:{listen:async()=>()=>{}},core:{invoke:async(command,args={})=>{
  noteTest.calls.push({command,...args});
  if(command==='hello_session')return true;
  if(command==='startup_library'||command==='list')return {root:'C:/NoteFixture',name:'测试资料库',entries,trash:[]};
  if(command==='read')return {text:saved[args.path],revision:String(revisions[args.path]||0)};
  if(command==='save'){(noteTest.versions[args.path]??=[]).push(saved[args.path]);saved[args.path]=args.text;return String(revisions[args.path]=(revisions[args.path]||0)+1);}
  if(command==='editor_file')return {name:'刚插入.png',bytes:png};
  if(command==='put_markdown_asset')return '.assets/刚插入.png';
  if(command==='change'&&args.action==='create:doc'){
    const path=args.value+'.xml';saved[path]='<p></p>';entries.push({path,name:args.value,parent:args.path,kind:'doc'});return path;
  }
  if(command==='markdown_image'){await new Promise(resolve=>setTimeout(resolve,100));return png;}
  if(command==='search')return entries.filter(entry=>entry.name.includes(args.query)).map(entry=>({...entry,excerpt:''}));
  if(command==='agent_settings')return {model_name:'Test',api_url:'https://example.invalid/v1'};
  if(command==='agent_chat')return '只回答问题。';
  if(command==='agent_edit'){
    if(args.prompt==='并发检查')await new Promise(resolve=>setTimeout(resolve,350));
    if(args.prompt==='无效 XML')return {reply:'错误的建议',text:'<p>不完整'};
    return {reply:'已更新正文。',text:args.document.replace(args.format==='md'?'图片后面':'另一段','Agent 已修改')};
  }
  if(command==='database_sql'){
    if(args.sql.includes('pragma_table_xinfo')){
      const order=args.sql.includes("rowid=2");
      return {statements:[{rows:order?[['数量','INTEGER','1','1','0','0']]:[['id','INTEGER','0',null,'1','0']],truncated:false}],written:false};
    }
    if(args.sql.includes('main.sqlite_schema'))return {statements:[{rows:[['1','记录','table'],['2',"订单'明细",'table'],['3','汇总','view']],truncated:false}],written:false};
    if(args.sql.includes('UPDATE')&&!args.allowWrite)throw '请先勾选允许写入';
    const written=args.sql.includes('UPDATE');
    if(written){const book=JSON.parse(saved[args.path]),sheet=book.sheets[0];sheet.records[0].values[sheet.fields[0].id]='SQL 已更新';saved[args.path]=JSON.stringify(book);revisions[args.path]++;}
    return {statements:[{columns:['值'],rows:[[written?'SQL 已更新':'查询成功']],affected:written?1:0,truncated:false}],written,revision:String(revisions[args.path]||0)};
  }
}}};`;

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function wait(condition){
  for(let attempt=0;attempt<120;attempt++){
    const value=await condition();
    if(value)return value;
    await pause(35);
  }
  throw new Error("界面等待超时："+condition);
}

async function openEditor(){
  const server=createServer(async (request,response)=>{
    try{
      const location=new URL(request.url,"http://localhost").pathname;
      const file=resolve(frontend,"."+(location==="/"?"/index.html":location));
      if(location==="/mock.js"){response.writeHead(200,{"Content-Type":"text/javascript; charset=utf-8"}).end(mock);return;}
      if(!file.startsWith(resolve(frontend)+"/")&&!file.startsWith(resolve(frontend)+"\\")){response.writeHead(404).end();return;}
      const body=await readFile(file);
      const mime=file.endsWith(".html")?"text/html":file.endsWith(".js")?"text/javascript":"text/css";
      response.writeHead(200,{"Content-Type":mime+"; charset=utf-8"});
      response.end(location==="/"?body.toString().replace('<script type="module"','<script src="/mock.js"></script><script type="module"'):body);
    }catch{response.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const temp=await realpath(tmpdir());
  const profile=await realpath(await mkdtemp(join(temp,"note-editor-test-")));
  const child=spawn(browser,["--headless=new","--disable-gpu","--no-first-run","--disable-extensions","--remote-debugging-port=0","--window-size=1450,900","--user-data-dir="+profile,"about:blank"],{windowsHide:true,stdio:"ignore"});
  const exited=new Promise(resolve=>{child.once("exit",resolve);child.once("error",resolve);});
  let socket;
  const close=async()=>{
    socket?.close();
    child.kill();
    server.closeAllConnections();server.close();
    await Promise.race([exited,pause(500)]);
    if(dirname(profile)===temp&&basename(profile).startsWith("note-editor-test-")){
      await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{});
    }
  };
  try{
    const debug=await wait(()=>readFile(join(profile,"DevToolsActivePort"),"utf8").catch(()=>null));
    const targets=await (await fetch("http://127.0.0.1:"+parseInt(debug,10)+"/json/list")).json();
    socket=new WebSocket(targets.find(target=>target.type==="page").webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.addEventListener("open",resolve,{once:true});socket.addEventListener("error",reject,{once:true});});
    const pending=new Map(),errors=[];
    let seq=0;
    socket.addEventListener("message",event=>{
      const reply=JSON.parse(event.data);
      pending.get(reply.id)?.(reply);
      if(reply.method==="Runtime.exceptionThrown")errors.push(reply.params.exceptionDetails.exception?.description||reply.params.exceptionDetails.text);
    });
    async function call(method,params={}){
      const id=++seq;
      let timer;
      try{
        const reply=await new Promise((resolve,reject)=>{
          timer=setTimeout(()=>reject(new Error("浏览器调用超时："+method)),5000);
          pending.set(id,resolve);socket.send(JSON.stringify({id,method,params}));
        });
        if(reply.error)throw new Error(reply.error.message);
        return reply.result;
      }finally{clearTimeout(timer);pending.delete(id);}
    }
    async function evaluate(expression){
      const result=await call("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});
      if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
      return result.result.value;
    }
    const exists=selector=>wait(()=>evaluate("!!document.querySelector("+JSON.stringify(selector)+")"));
    const click=async selector=>{
      await exists(selector);
      await evaluate("document.querySelector("+JSON.stringify(selector)+").click()");
    };
    const key=async (key,code,number,modifiers=0)=>{
      const data={key,code,windowsVirtualKeyCode:number,nativeVirtualKeyCode:number,modifiers};
      await call("Input.dispatchKeyEvent",{type:"rawKeyDown",...data});
      await call("Input.dispatchKeyEvent",{type:"keyUp",...data});
    };
    const ctrl=(letter,shift=false)=>key(shift?letter.toUpperCase():letter,"Key"+letter.toUpperCase(),letter.toUpperCase().charCodeAt(0),shift?10:2);
    const type=text=>call("Input.insertText",{text});
    await call("Runtime.enable");
    await call("Page.navigate",{url:"http://127.0.0.1:"+server.address().port});
    return {call,evaluate,exists,click,key,ctrl,type,errors,close};
  }catch(error){await close();throw error;}
}

test("编辑器真实按键、焦点、附件及快捷键回归",{skip:!browser,timeout:45000},async t=>{
  const client=await openEditor();
  t.after(client.close);
  const {evaluate,exists,click,key,ctrl,type}=client;
  const markdown='[data-path="笔记.md"] .tree-open';
  const rich='[data-path="富文本.xml"] .tree-open';
  const input=()=>evaluate('document.activeElement.matches("[data-md-edit]")?document.activeElement.value:null');
  // The host browser reserves some tab and window shortcuts before the page receives them.
  const appKey=(key,shiftKey=false)=>evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)},ctrlKey:true,shiftKey:${shiftKey},bubbles:true,cancelable:true}))`);
  const focusAt=async(selector,start,end=start)=>evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});input.focus();input.setSelectionRange(${start},${end});})()`);
  const setValue=async(selector,value)=>evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});input.focus();input.value=${JSON.stringify(value)};input.dispatchEvent(new InputEvent("input",{bubbles:true}));})()`);

  await t.test("Markdown 连续撤销、两种重做、光标与重做分支",async()=>{
    await click(markdown);
    await exists("[data-md-edit]");
    await click('[data-md-index="2"] .md-rendered');
    await focusAt('[data-md-edit="2"]',2);
    await type("甲");await type("乙");
    assert.equal(await input(),"开头甲乙");
    await key("Enter","Enter",13);await type("新行");
    assert.equal(await input(),"新行");
    await ctrl("z");assert.equal(await input(),"");
    await ctrl("z");assert.equal(await input(),"开头甲乙");
    await ctrl("z");assert.equal(await input(),"开头");
    await ctrl("y");assert.equal(await input(),"开头甲乙");
    await ctrl("z",true);assert.equal(await input(),"");
    await ctrl("y");assert.equal(await input(),"新行");
    await ctrl("z");await type("分支");await ctrl("y");
    assert.equal(await input(),"分支");
    await ctrl("s");
    await wait(()=>evaluate('noteTest.saved["笔记.md"].includes("开头甲乙\\n分支")'));
  });

  await t.test("图片在普通点击、编辑图片所在行和打开查找后保持可见",async()=>{
    const image='img[data-md-asset]';
    await wait(()=>evaluate('document.querySelector("img[data-md-asset]")?.naturalWidth>0'));
    await evaluate('window.previousImage=document.querySelector("img[data-md-asset]");window.previousSrc=previousImage.src;');
    for(const text of ["开头甲乙","图片后面","相同 相同","图片后面"]){
      await evaluate(`Array.from(document.querySelectorAll(".md-rendered")).find(node=>node.textContent===${JSON.stringify(text)}).click()`);
      assert.ok(await evaluate('document.querySelector("img[data-md-asset]")===previousImage && previousImage.complete && previousImage.naturalWidth>0'));
    }
    await evaluate('previousImage.click()');
    assert.ok(await evaluate('document.querySelector("img[data-md-asset]")===previousImage'));
    const imageLine=await evaluate('previousImage.closest("[data-md-index]").dataset.mdIndex');
    await click(`[data-md-index="${imageLine}"] .md-rendered`);
    assert.equal(await input(),"![图片](.assets/photo.png)");
    assert.ok(await evaluate('document.querySelector(".md-active-images img")===previousImage && previousImage.naturalWidth>0'));
    await ctrl("f");await exists("#find-query");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(image)}).src`),await evaluate("previousSrc"));
    assert.equal(await evaluate('noteTest.calls.filter(call=>call.command==="markdown_image").length'),1);
    await key("Escape","Escape",27);
    await click('#markdown-blocks .md-block:last-child .md-rendered');
    await type("/");
    await click('.popup [data-action="md-insert"][data-value="image"]');
    await wait(()=>evaluate('document.querySelector(\'img[alt="刚插入.png"]\')?.naturalWidth>0'));
    await evaluate('window.insertedImage=document.querySelector(\'img[alt="刚插入.png"]\');');
    await evaluate('Array.from(document.querySelectorAll(".md-rendered")).find(node=>node.textContent==="图片后面").click()');
    assert.ok(await evaluate('document.querySelector(\'img[alt="刚插入.png"]\')===insertedImage&&insertedImage.complete'));
  });

  await t.test("查找、F3、正则错误、Ctrl+H 全部替换及一次撤销",async()=>{
    await ctrl("f");
    await setValue("#find-query","相同");
    assert.equal(await evaluate('document.querySelector("#match-count").textContent'),"1 / 2");
    await key("F3","F3",114);
    assert.equal(await evaluate('document.querySelector("#match-count").textContent'),"2 / 2");
    await key("F3","F3",114,8);
    assert.equal(await evaluate('document.querySelector("#match-count").textContent'),"1 / 2");
    await ctrl("h");
    await setValue("#replace-query","不同");
    await click('[data-action="replace-all"]');
    assert.match(await evaluate('document.querySelector("#markdown-blocks").textContent'),/不同 不同/);
    await evaluate('document.querySelector(\'[data-action="replace-all"]\').focus()');
    await ctrl("z");
    assert.match(await evaluate('document.querySelector("#markdown-blocks").textContent'),/相同 相同/);
    assert.equal(await evaluate('document.querySelector("#replace-query").value'),"不同");
    await click('[data-action="find-regex"]');
    await setValue("#find-query","[");
    assert.equal(await evaluate('document.querySelector("#find-query").getAttribute("aria-invalid")'),"true");
    await key("Escape","Escape",27);
    assert.ok(await evaluate('!document.querySelector("#find-query")'));
  });

  await t.test("Markdown 格式按钮保留选区，Tab 缩进，任务与表格可撤销",async()=>{
    await evaluate('Array.from(document.querySelectorAll(".md-rendered")).find(node=>node.textContent==="相同 相同")?.click()');
    const selector="[data-md-edit]";
    await focusAt(selector,0,2);
    await click('[data-action="md-format"][data-value="bold"]');
    assert.equal(await input(),"**相同** 相同");
    await ctrl("z");assert.equal(await input(),"相同 相同");
    await ctrl("i");assert.equal(await input(),"*相同* 相同");
    await ctrl("z");
    await click('.md-kind-ol .md-rendered');
    await key("Tab","Tab",9);
    await ctrl("s");assert.match(await evaluate('noteTest.saved["笔记.md"]'),/\n    1\. 第一项/);
    await key("Tab","Tab",9,8);
    await ctrl("s");assert.match(await evaluate('noteTest.saved["笔记.md"]'),/\n1\. 第一项/);
    await click("[data-md-check]");
    assert.ok(await evaluate('document.querySelector("[data-md-check]").checked'));
    await evaluate('document.querySelector("#main-pane").focus()');await ctrl("z");
    assert.equal(await evaluate('document.querySelector("[data-md-check]").checked'),false);
    const table=await evaluate('document.querySelector("[data-md-cell]").closest("[data-md-index]").dataset.mdIndex');
    await focusAt(`[data-md-cell="${table},1,0"]`,0,2);
    await type("新任务");await key("Tab","Tab",9);
    assert.equal(await evaluate("document.activeElement.dataset.mdCell"),table+",1,1");
    await evaluate('document.querySelector("#main-pane").focus()');await ctrl("z");
    assert.equal(await evaluate(`document.querySelector('[data-md-cell="${table},1,0"]').value`),"任务");
  });

  await t.test("源码与富文本共用各自文档的历史，切换视图后仍可连续撤销",async()=>{
    await click('[data-action="source"]');
    const offset=await evaluate('document.querySelector("#body-source").value.length');
    await focusAt("#body-source",offset);await type("末尾");
    await click('[data-action="source"]');
    assert.match(await evaluate('document.querySelector("#markdown-blocks").textContent'),/末尾/);
    await evaluate('document.querySelector("#main-pane").focus()');await ctrl("z");
    assert.doesNotMatch(await evaluate('document.querySelector("#markdown-blocks").textContent'),/末尾/);

    await click(rich);await exists("#body-rich");
    await evaluate('(()=>{const body=document.querySelector("#body-rich");body.focus();const s=getSelection();s.collapse(body.querySelector("p").firstChild,5);})()');
    await type(" 甲");await key("Enter","Enter",13);await type("乙");
    assert.match(await evaluate('document.querySelector("#body-rich").textContent'),/甲乙/);
    await ctrl("f");await key("Escape","Escape",27);
    await ctrl("z");assert.doesNotMatch(await evaluate('document.querySelector("#body-rich").textContent'),/乙/);
    await ctrl("z");await ctrl("z");
    assert.equal(await evaluate('document.querySelector("#body-rich").firstElementChild.textContent'),"富文本正文");
    await ctrl("y");assert.match(await evaluate('document.querySelector("#body-rich").firstElementChild.textContent'),/甲/);
    await ctrl("s");
    await click(markdown);
    assert.doesNotMatch(await evaluate('document.querySelector("#markdown-blocks").textContent'),/富文本正文/);
  });

  await t.test("Ctrl+Home、Ctrl+End、输入法提交及剪贴板动作",async()=>{
    await ctrl("a");
    await key("Home","Home",36,2);
    assert.deepEqual(await evaluate('[document.activeElement.value,document.activeElement.selectionStart]'),["编辑测试",0]);
    await key("End","End",35,2);
    assert.ok(await evaluate('document.activeElement.selectionStart===document.activeElement.value.length'));
    await evaluate('Array.from(document.querySelectorAll(".md-rendered")).find(node=>node.textContent==="图片后面").click()');
    let active=await evaluate('document.activeElement.dataset.mdEdit');
    await focusAt(`[data-md-edit="${active}"]`,4);
    await client.call("Input.imeSetComposition",{text:"zhong",selectionStart:5,selectionEnd:5});
    await client.call("Input.imeSetComposition",{text:"中文",selectionStart:2,selectionEnd:2});
    await type("中文");
    assert.equal(await input(),"图片后面中文");
    await ctrl("z");assert.equal(await input(),"图片后面");
    active=await evaluate('document.activeElement.dataset.mdEdit');
    await focusAt(`[data-md-edit="${active}"]`,0,2);
    assert.equal(await evaluate('(()=>{const data=new DataTransfer();document.activeElement.dispatchEvent(new ClipboardEvent("cut",{bubbles:true,cancelable:true,clipboardData:data}));window.lastClipboard=data.getData("text/plain");return lastClipboard;})()'),"图片");
    assert.equal(await input(),"后面");
    await evaluate('(()=>{const data=new DataTransfer();data.setData("text/plain",lastClipboard);if(document.activeElement.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:data})))document.execCommand("insertText",false,lastClipboard);})()');
    assert.equal(await input(),"图片后面");
  });

  await t.test("窗口与输入框全选、标签键、全库搜索和预留键防冲突",async()=>{
    await evaluate('document.querySelector("#main-pane").focus()');await ctrl("a");
    assert.equal(await evaluate("document.activeElement.className"),"md-selection-input");
    const clipboard=await evaluate('(()=>{const data=new DataTransfer();document.activeElement.dispatchEvent(new ClipboardEvent("copy",{clipboardData:data,bubbles:true,cancelable:true}));return data.getData("text/plain");})()');
    assert.match(clipboard,/编辑测试/);assert.doesNotMatch(clipboard,/富文本正文/);
    await appKey("t");await wait(()=>evaluate('document.querySelectorAll(".tab").length===2'));
    await appKey("Tab");
    await wait(()=>evaluate('document.querySelector("#main-pane").dataset.path==="笔记.md"'));
    await appKey("w");await wait(()=>evaluate('document.querySelectorAll(".tab").length===0'));
    await appKey("T",true);await exists(".tab");
    await ctrl("j");await exists("#search-query");
    await setValue("#search-query","笔记");await ctrl("a");
    assert.equal(await evaluate('document.activeElement.value.slice(document.activeElement.selectionStart,document.activeElement.selectionEnd)'),"笔记");
    await key("Escape","Escape",27);
    await click('.sidebar-foot [data-action="settings"]');
    await click('.settings-tree [data-value="快捷键"]');
    await click('[data-action="shortcut-edit"][data-value="j"]');
    await ctrl("z");await click('.dialog [type="submit"]');
    await wait(()=>evaluate('document.querySelector(".form-error")?.textContent.includes("保留")'));
    await key("Escape","Escape",27);
    assert.deepEqual(client.errors,[]);
  });

  await t.test("新建、打开、打印、重命名和在侧栏定位",async()=>{
    await click('[data-action="settings-back"]');
    await exists('.tree-line[data-path="笔记.md"]');
    await click(markdown);
    await appKey("o");
    await wait(()=>evaluate('noteTest.calls.some(call=>call.command==="open_markdown")'));
    await appKey("p");
    await wait(()=>evaluate('noteTest.calls.some(call=>call.command==="print")'));
    await evaluate('window.dispatchEvent(new Event("afterprint"))');
    await key("F2","F2",113);
    await exists('.dialog[aria-label="重命名"]');
    await key("Escape","Escape",27);
    await click('.rail [data-action="side"]');
    assert.equal(await evaluate('!!document.querySelector(".sidebar")'),false);
    await ctrl("b",true);
    await exists(".sidebar");
    assert.equal(await evaluate('document.activeElement.dataset.action'),"open");
    await key("F6","F6",117);
    assert.equal(await evaluate("document.activeElement.id"),"main-pane");
    await appKey("n");
    await wait(()=>evaluate('noteTest.calls.some(call=>call.command==="change"&&call.action==="create:doc")'));
    await wait(()=>evaluate('document.querySelector("#main-pane").dataset.path.startsWith("未命名")'));
    assert.deepEqual(client.errors,[]);
  });

  await t.test("独立数据库表格的编辑、撤销、重做与 Ctrl+Tab",async()=>{
    const database='.tree-line[data-path="表格.sqlite"] .tree-open';
    await click(database);
    const cell=(row,col)=>`[data-db-cell][data-y="${row}"][data-x="${col}"]`;
    for(const [row,value] of [[0,"新甲"],[1,"新乙"]]){
      await click(cell(row,1));
      await key("F2","F2",113);
      await exists(".db-cell-editor");
      await ctrl("a");await type(value);
      await key("Enter","Enter",13);
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cell(row,1))}).textContent`),value);
    }
    await ctrl("z");await ctrl("z");
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(\'[data-db-cell][data-x="1"]\')).map(cell=>cell.textContent)'),["原值","原值"]);
    await ctrl("y");assert.equal(await evaluate(`document.querySelector(${JSON.stringify(cell(0,1))}).textContent`),"新甲");
    const tabsBefore=await evaluate('document.querySelectorAll(".tab").length || 1');
    await appKey("t");await wait(()=>evaluate('document.querySelectorAll(".tab").length==='+String(tabsBefore+1)));
    await appKey("Tab",true);await exists(cell(0,1));
    await click(cell(0,1));await appKey("Tab");
    await wait(()=>evaluate('document.querySelector("#main-pane").dataset.path===""'));
  });

  await t.test("画板全选、移动、复制对象、撤销重做与持久化",async()=>{
    await click('.tree-line[data-path="画板.excalidraw"] .tree-open');
    await exists(".board-live canvas");
    await ctrl("a");await key("ArrowRight","ArrowRight",39);await appKey("d");
    await ctrl("z");await ctrl("z");await ctrl("y");await ctrl("s");
    const elements=await wait(()=>evaluate('(()=>{const objects=JSON.parse(noteTest.saved["画板.excalidraw"]).elements;return objects[0].x===21&&objects;})()'));
    assert.equal(elements.filter(object=>!object.isDeleted).length,1);
    assert.equal(elements[0].x,21);
    assert.deepEqual(client.errors,[]);
  });

  await t.test("双击 Markdown 图片可缩放，关闭后继续编辑",async()=>{
    await click(markdown);
    await wait(()=>evaluate('document.querySelector("#markdown-editor img")?.naturalWidth>0'));
    await evaluate('document.querySelector("#markdown-editor img").dispatchEvent(new MouseEvent("dblclick",{bubbles:true,cancelable:true}))');
    await exists(".image-lightbox[open] img[src]");
    await wait(()=>evaluate('Number(document.querySelector(".image-lightbox").dataset.scale)>0'));
    const scale=await evaluate('Number(document.querySelector(".image-lightbox").dataset.scale)');
    await click('[data-action="image-zoom-in"]');
    assert.ok(await evaluate('Number(document.querySelector(".image-lightbox").dataset.scale)')>scale);
    await click('[data-action="image-actual"]');
    assert.equal(await evaluate('document.querySelector(".image-lightbox output").value'),"100%");
    await key("Escape","Escape",27);
    assert.equal(await evaluate('!!document.querySelector(".image-lightbox[open]")'),false);
  });

  await t.test("普通文档的斜杠仍能插入画板，菜单不再提供数据库",async()=>{
    await click(rich);await exists("#body-rich");
    await click('[data-action="slash"]');
    await exists('.popup [data-action="insert"][data-value="board"]');
    assert.equal(await evaluate('!!document.querySelector(\'.popup [data-action="insert"][data-value="database"]\')'),false);
    await key("Escape","Escape",27);
  });

  await t.test("查看表名、字段和约束，并从 SQL 控制台切换表结构",async()=>{
    await click('.tree-line[data-path="表格.sqlite"] .tree-open');
    await click('[data-db="schema"]');
    await wait(()=>evaluate('document.querySelector(".sql-schema-details table")?.textContent.includes("主键 1")'));
    assert.equal(await evaluate('document.querySelector(".sql-schema select").options[2].textContent'),"汇总（视图）");
    await setValue(".sql-schema select","2");
    await evaluate('document.querySelector(".sql-schema select").dispatchEvent(new Event("change",{bubbles:true}))');
    await wait(()=>evaluate('document.querySelector(".sql-schema-details table")?.textContent.includes("数量INTEGER非空1")'));
    await click('[data-action="sql-schema"]');
    assert.equal(await evaluate('document.querySelector(".sql-schema").hidden'),true);
    await click('[data-action="sql-schema"]');
    await wait(()=>evaluate('document.querySelector(".sql-schema-details table")?.textContent.includes("数量")'));
    await click('[data-action="sql-close"]');
  });

  await t.test("SQL 查询、明确授权写入后刷新数据库表格",async()=>{
    await click('.tree-line[data-path="表格.sqlite"] .tree-open');
    await click('[data-db="sql"]');
    const console='.sql-console[open]';
    await exists(console);
    await setValue(console+" textarea","SELECT 1;");
    await key("Enter","Enter",13,2);
    await wait(()=>evaluate('document.querySelector(".sql-output table")?.textContent.includes("查询成功")'));
    await setValue(console+" textarea","UPDATE demo SET value = 'changed';");
    await click(console+' [type="submit"]');
    await wait(()=>evaluate('document.querySelector(".sql-output [role=alert]")?.textContent.includes("允许写入")'));
    await click(console+' [name="write"]');
    await click(console+' [type="submit"]');
    await wait(()=>evaluate('document.querySelector(".sql-done")?.textContent.includes("已提交")'));
    assert.equal(await evaluate('document.querySelector(\'[data-db-cell][data-x="0"][data-y="0"]\').textContent'),"SQL 已更新");
    await click('[data-action="sql-close"]');
  });

  await t.test("Agent 逐次授权、Markdown/XML 保存版本、拒绝无效 XML 与过时修改",async()=>{
    const send=async(prompt,allowed)=>{
      await setValue(".agent-composer textarea",prompt);
      if(allowed)await click('.agent-composer [name="allow-edit"]');
      await click('.agent-composer [type="submit"]');
    };
    await click(markdown);
    await click('[data-action="agent-toggle"]');
    await wait(()=>evaluate('document.querySelector(".agent-composer textarea").disabled===false'));
    assert.ok(await evaluate('document.querySelector(\'[data-action="agent-toggle"] svg rect[fill]\')'));
    await send("只提问",false);
    await wait(()=>evaluate('document.querySelector(".agent-messages").textContent.includes("只回答问题")'));
    assert.equal(await evaluate('noteTest.calls.filter(call=>call.command==="agent_edit").length'),0);
    await send("修改 Markdown",true);
    await wait(()=>evaluate('noteTest.saved["笔记.md"].includes("Agent 已修改")'));
    assert.ok(await evaluate('noteTest.versions["笔记.md"].at(-1).includes("图片后面")'));
    assert.equal(await evaluate('document.querySelector(\'[name="allow-edit"]\').checked'),false);

    await click(rich);
    await send("修改 XML",true);
    await wait(()=>evaluate('noteTest.saved["富文本.xml"].includes("<p>Agent 已修改</p>")'));
    assert.ok(await evaluate('noteTest.versions["富文本.xml"].at(-1).includes("<p>另一段</p>")'));
    await send("无效 XML",true);
    await wait(()=>evaluate('document.querySelector(".agent-error").textContent.includes("格式无效")'));
    assert.ok(await evaluate('noteTest.saved["富文本.xml"].includes("<p>Agent 已修改</p>")'));
    await send("并发检查",true);
    await wait(()=>evaluate('noteTest.calls.some(call=>call.command==="agent_edit"&&call.prompt==="并发检查")'));
    await evaluate('document.querySelector("#body-rich").focus()');await type("用户正在输入");
    await wait(()=>evaluate('document.querySelector(".agent-error").textContent.includes("已修改或切换")'));
    assert.match(await evaluate('document.querySelector("#body-rich").textContent'),/用户正在输入/);
    assert.deepEqual(client.errors,[]);
  });
});
