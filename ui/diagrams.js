let runtime;
let sequence=0;
let queue=Promise.resolve();
let activeTheme;
const cache=new Map();

function load(){
  if(!runtime){
    runtime=new Promise((resolve,reject)=>{
      const script=document.createElement("script");
      script.src="./vendor/mermaid.min.js";
      script.onload=()=>{
        const mermaid=window.mermaid;
        if(!mermaid){reject(Error("Mermaid 运行时不可用。"));return;}
        resolve(mermaid);
      };
      script.onerror=()=>reject(Error("无法加载本地 Mermaid 运行时。"));
      document.head.append(script);
    });
  }
  return runtime;
}

function drawing(source,theme){
  const key=theme+"\n"+source;
  if(cache.has(key))return cache.get(key);
  const task=queue.then(async()=>{
    const mermaid=await load();
    if(activeTheme!==theme){
      mermaid.initialize({startOnLoad:false,securityLevel:"strict",htmlLabels:false,theme,
        maxTextSize:18000,maxEdges:250,suppressErrorRendering:true,
        secure:["secure","securityLevel","startOnLoad","htmlLabels","maxTextSize","maxEdges","suppressErrorRendering"]});
      activeTheme=theme;
    }
    const {svg}=await mermaid.render("quiet-mermaid-"+(++sequence),source);
    return svg;
  });
  queue=task.catch(()=>{});
  if(cache.size>=30)cache.delete(cache.keys().next().value);
  cache.set(key,task);
  return task;
}

export async function renderDiagrams(container=document){
  const diagrams=[...container.querySelectorAll("[data-mermaid]")];
  await Promise.all(diagrams.map(async target=>{
    const theme=target.closest("#print-document")||getComputedStyle(target).colorScheme!=="dark"?"neutral":"dark";
    if(target.dataset.mermaidTheme===theme)return target.rendering;
    const source=target.dataset.mermaid;
    if(!source?.trim())return;
    target.dataset.mermaidTheme=theme;
    const current=()=>target.isConnected&&target.dataset.mermaidTheme===theme;
    target.rendering=(async()=>{
      try{
        const svg=await drawing(source,theme);
        if(!current())return;
        const img=document.createElement("img");
        img.alt="Mermaid 图表";
        const url=URL.createObjectURL(new Blob([svg],{type:"image/svg+xml"}));
        img.src=url;
        try{await img.decode();if(current())target.replaceChildren(img);}
        finally{URL.revokeObjectURL(url);}
      }catch(error){
        if(current())target.textContent="Mermaid 图表无法渲染，请检查代码。";
      }
    })();
    return target.rendering;
  }));
}

