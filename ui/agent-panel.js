import {$,button,esc,iconButton} from "./common.js";
import {markdownMessage} from "./markdown.js";

const encoder=new TextEncoder();
const contextLimit=128*1024;
const historyLimit=64*1024;

export function createAgentPanel(invoke,toast,edit){
  const panel=document.createElement("aside");
  panel.id="agent-panel";
  panel.className="agent-panel";
  panel.setAttribute("aria-label","询问 Agent");
  panel.hidden=true;
  panel.innerHTML='<header class="agent-header"><div><h2>询问 Agent</h2><p class="agent-provider"></p></div>'+
    iconButton("agent-clear","trash","清空对话")+iconButton("agent-close","close","关闭 Agent 侧栏")+'</header>'+
    '<div class="agent-messages" role="log" aria-label="对话消息"></div>'+
    '<form class="agent-composer"><div class="agent-context-option"></div><label class="agent-edit-option" hidden><input type="checkbox" name="allow-edit"> 允许本次修改当前文档<span>会发送完整文档给配置的模型。</span></label><p class="agent-error" role="alert" hidden></p>'+
    '<textarea class="field" name="prompt" aria-label="问题" placeholder="输入问题" maxlength="4000" rows="2" required></textarea>'+
    '<div class="agent-actions">'+button("agent-config","配置 Agent",{cls:"text-button"})+
    '<button type="submit" class="primary">发送</button></div></form>';
  const form=$("form",panel),input=$("textarea",panel),messages=$(".agent-messages",panel);
  const contextOption=$(".agent-context-option",panel),error=$(".agent-error",panel);
  const editOption=$(".agent-edit-option",panel),editCheckbox=$("input",editOption);
  const submit=$('[type="submit"]',panel),clear=$('[data-action="agent-clear"]',panel);
  let open=false,available=false,canEdit=false,config=null,context="",source=null,turns=[],pending=null,generation=0;

  function syncVisibility(){
    panel.hidden=!open||!available;
    const toggle=$('[data-action="agent-toggle"]');
    if(toggle)toggle.setAttribute("aria-expanded",String(!panel.hidden));
  }

  function showError(text=""){
    error.textContent=text;
    error.hidden=!text;
  }

  function update(){
    const configured=Boolean(config?.model_name&&config?.api_url);
    $(".agent-provider",panel).textContent=configured?config.model_name+" · "+new URL(config.api_url).host:"";
    input.disabled=!configured;
    input.readOnly=Boolean(pending);
    submit.disabled=!configured||Boolean(pending);
    editCheckbox.disabled=!configured||Boolean(pending);
    clear.disabled=!turns.length&&!pending;
    messages.innerHTML=turns.map((turn,index)=>
      '<article class="agent-message user"><strong>你</strong><div>'+esc(turn.prompt)+'</div>'+
      (turn.attached?'<small>已附上笔记内容</small>':"")+'</article>'+
      '<article class="agent-message"><header><strong>Agent</strong>'+iconButton("agent-copy","copy","复制回复",index)+'</header><div class="agent-reply">'+markdownMessage(turn.reply)+'</div>'+
      (turn.saved?'<small>已保存修改，可在版本历史中查看原文。</small>':"")+'</article>'
    ).join("")+(pending?'<article class="agent-message user"><strong>你</strong><div>'+esc(pending.prompt)+'</div></article><p class="agent-status">Agent 正在回复…</p>':
      !turns.length&&config&&!configured?'<p class="agent-status">配置模型服务后开始对话。</p>':"");
    messages.scrollTop=messages.scrollHeight;
  }

  function setContext(text){
    context=text.trim();
    const sendable=context&&encoder.encode(context).length<=contextLimit;
    contextOption.innerHTML=sendable?'<label><input name="context" type="checkbox"> 附上笔记内容</label>'+
      '<details><summary>查看内容</summary><pre>'+esc(context)+'</pre></details>':context?
      '<p>笔记内容超过 128 KiB，可在正文中选取较短的段落再打开助手。</p>':"";
  }

  function clearChat(){
    generation++;
    turns=[];
    pending=null;
    editCheckbox.checked=false;
    input.value="";
    showError();
    update();
  }

  function setConfig(value){
    if(config&&(config.api_url!==value.api_url||config.model_name!==value.model_name))clearChat();
    config=value;
    update();
  }

  function close(){
    open=false;
    syncVisibility();
    $('[data-action="agent-toggle"]')?.focus({preventScroll:true});
  }

  async function show(text){
    open=true;
    editCheckbox.checked=false;
    setContext(text);
    showError();
    syncVisibility();
    const active=generation;
    try{
      const value=await invoke("agent_settings");
      if(active!==generation||!open)return;
      setConfig(value);
      (input.disabled?$('[data-action="agent-config"]',panel):input)?.focus({preventScroll:true});
    }catch(failure){
      if(active===generation)showError(String(failure));
    }
  }

  form.addEventListener("submit",async event=>{
    event.preventDefault();
    const prompt=input.value.trim();
    if(!available||panel.hidden||!prompt||submit.disabled)return;
    const allowed=canEdit&&editCheckbox.checked;
    const attached=allowed||Boolean($('[name="context"]',form)?.checked);
    const history=[];
    let bytes=0;
    for(const {prompt,reply} of turns.slice(-12).reverse()){
      bytes+=encoder.encode(prompt).length+encoder.encode(reply).length;
      if(bytes>historyLimit)break;
      history.unshift({prompt,reply});
    }
    const request={prompt,attached};
    pending=request;
    editCheckbox.checked=false;
    input.value="";
    showError();
    update();
    try{
      let reply,saved=false;
      if(allowed){
        const target=await edit.prepare();
        if(pending!==request)return;
        const result=await invoke("agent_edit",{prompt,document:target.text,format:target.format,history});
        if(pending!==request)return;
        reply=result.reply||(result.text==null?"没有修改文档。":"已按要求修改文档。");
        if(result.text!==null&&result.text!==undefined){await edit.apply(target,result.text);saved=true;}
      }else reply=await invoke("agent_chat",{prompt,context:attached?context:null,history});
      if(pending===request){
        turns.push({...request,reply,saved});
        const checkbox=$('[name="context"]',form);
        if(checkbox)checkbox.checked=false;
      }
    }catch(failure){
      if(pending===request){input.value=prompt;showError(String(failure));}
    }finally{
      if(pending===request){
        pending=null;
        update();
        if(!panel.hidden&&panel.contains(document.activeElement))input.focus({preventScroll:true});
      }
    }
  });

  input.addEventListener("keydown",event=>{
    event.stopPropagation();
    if(event.isComposing)return;
    if(event.key==="Escape"){event.preventDefault();close();return;}
    if(event.key!=="Enter"||event.shiftKey)return;
    event.preventDefault();
    if(!submit.disabled)form.requestSubmit();
  });

  panel.addEventListener("click",event=>{
    const control=event.target.closest("button[data-action]");
    switch(control?.dataset.action){
      case "agent-close":close();break;
      case "agent-clear":clearChat();input.focus({preventScroll:true});break;
      case "agent-copy":{
        const reply=turns[Number(control.dataset.value)]?.reply;
        if(reply)void navigator.clipboard.writeText(reply).then(()=>toast("已复制回复"),error=>toast(String(error)));
        break;
      }
    }
  });

  update();
  return {
    mount(host,enabled,path,text,editable=false){
      available=enabled;
      canEdit=editable;
      editOption.hidden=!editable;
      if(path!==source){source=path;setContext(text);editCheckbox.checked=false;}
      if(panel.parentNode!==host)host.append(panel);
      syncVisibility();
    },
    reset(){open=false;available=false;source=null;setContext("");clearChat();syncVisibility();},
    get visible(){return !panel.hidden;},
    show,close,setConfig
  };
}
