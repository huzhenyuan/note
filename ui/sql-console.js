import {$,button,esc,iconButton} from "./common.js";

const pageSize=64;
const historyLimit=20;
const storageKey="note.sql.history";

function readHistory(path){
  try{
    const all=JSON.parse(localStorage.getItem(storageKey)||"{}");
    return Array.isArray(all[path])?all[path].filter(item=>typeof item==="string"):[];
  }catch{return [];}
}
function writeHistory(path,list){
  try{
    const all=JSON.parse(localStorage.getItem(storageKey)||"{}");
    all[path]=list.slice(0,historyLimit);
    localStorage.setItem(storageKey,JSON.stringify(all));
  }catch{}
}

function csvCell(value){
  if(value===null||value===undefined)return "";
  const text=String(value);
  return /[",\n\r]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;
}
function csvText({columns,rows}){
  return "\ufeff"+[columns.map(csvCell).join(","),...rows.map(row=>row.map(csvCell).join(","))].join("\r\n");
}
function tsvText({columns,rows}){
  return [columns.join("\t"),...rows.map(row=>row.map(value=>value===null?"":String(value)).join("\t"))].join("\n");
}

export function createSqlConsole(execute,saveAs){
  const dialog=document.createElement("dialog");
  dialog.className="sql-console";
  dialog.setAttribute("aria-label","SQL 查询");
  dialog.innerHTML='<header class="sql-header"><div><h2>SQL 查询</h2><p class="sql-path"></p></div><div class="sql-actions">'+
    button("sql-schema","表结构",{cls:"text-button",expanded:false})+
    '<span class="sql-more">'+button("sql-history","历史",{cls:"text-button",expanded:false})+
    '<div class="sql-popup" hidden role="menu" aria-label="查询历史"></div></span>'+
    iconButton("sql-close","close","关闭 SQL 查询")+'</div></header>'+
    '<div class="sql-layout"><aside id="sql-schema-panel" class="sql-schema" aria-label="表结构" hidden>'+
    '<div class="sql-schema-tools"><label>表<select class="field" aria-label="表"></select></label>'+
    '<button type="button" class="text-button" data-action="schema-insert" title="把查询语句插入编辑器">插入</button>'+
    iconButton("schema-refresh","refresh","刷新表结构")+'</div><div class="sql-schema-pages" hidden>'+
    button("schema-prev","上一页",{cls:"text-button"})+button("schema-next","下一页",{cls:"text-button"})+'</div>'+
    '<div class="sql-schema-details" aria-live="polite"></div></aside><div class="sql-main"><form>'+
    '<textarea class="field" aria-label="SQL" placeholder="输入 SQL，按 Ctrl/⌘ + Enter 执行" spellcheck="false" autofocus></textarea>'+
    '<div class="sql-examples" aria-label="示例查询"></div>'+
    '<div class="sql-actions"><label class="sql-write"><input type="checkbox" name="write"> 允许写入</label>'+
    '<span class="db-spacer"></span><span class="sql-hint">Ctrl/⌘ + Enter 执行</span>'+
    '<button type="submit" class="primary">执行</button></div></form>'+
    '<div class="sql-output" aria-live="polite"></div></div></div>';
  const form=$("form",dialog),query=$("textarea",dialog),allowWrite=$("[name=write]",dialog),run=$("[type=submit]",dialog),result=$(".sql-output",dialog);
  const closeButton=$('[data-action="sql-close"]',dialog);
  const schema=$(".sql-schema",dialog),tableSelect=$("select",schema),details=$(".sql-schema-details",schema);
  const toggle=$('[data-action="sql-schema"]',dialog),pages=$(".sql-schema-pages",schema);
  const prev=$('[data-action="schema-prev"]',schema),next=$('[data-action="schema-next"]',schema);
  const historyButton=$('[data-action="sql-history"]',dialog),historyList=$(".sql-popup",dialog);
  const examples=$(".sql-examples",dialog);
  toggle.setAttribute("aria-controls",schema.id);
  let target=null,currentTable="",lastResults=[];

  function table({columns,rows}){
    if(!columns.length)return "";
    const header=columns.map(name=>"<th scope=col>"+esc(name)+"</th>").join("");
    const body=rows.map(row=>"<tr>"+row.map(value=>"<td>"+(value===null?'<span class="muted">NULL</span>':esc(value))+"</td>").join("")+"</tr>").join("");
    return '<div class="sql-grid"><table><thead><tr>'+header+'</tr></thead><tbody>'+body+'</tbody></table></div>';
  }

  function examplesFor(){
    const name=currentTable||tableSelect.selectedOptions[0]?.dataset.name||"";
    const quoted=name?'"'+name.replaceAll('"','""')+'"':"";
    return [
      ["列出所有表","SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"],
      ["查看记录",quoted?"SELECT * FROM "+quoted+" LIMIT 100;":"SELECT * FROM sqlite_schema LIMIT 100;"],
      ["统计行数",quoted?"SELECT count(*) AS 行数 FROM "+quoted+";":"SELECT type, count(*) AS 数量 FROM sqlite_schema GROUP BY type;"]
    ];
  }
  function paintExamples(){
    if(query.value.trim()){examples.innerHTML="";return;}
    const list=examplesFor();
    examples.innerHTML=list.map(([label])=>'<button type="button" class="sql-example" data-sql-example="'+esc(label)+'">'+esc(label)+"</button>").join("");
  }

  let schemaRequest=0,tablePage=0,columnPage=0,preferredTable;
  const columns=["字段名","类型","约束","默认值"];
  async function readSchema(active,sql){
    const response=await execute({...active,revision:null},sql,false);
    return response.statements;
  }

  async function loadColumns(id,page=0){
    const active=target,ticket=++schemaRequest;
    if(!/^-?\d+$/.test(id))return;
    details.textContent="正在读取字段…";
    const table=`(SELECT name FROM main.sqlite_schema WHERE rowid=${id})`;
    try{
      const statements=await readSchema(active,
        `SELECT name, type, "notnull", dflt_value, pk, hidden
         FROM pragma_table_xinfo(${table}, 'main')
         WHERE substr(name,1,1) <> '_'
         ORDER BY cid LIMIT ${pageSize+1} OFFSET ${page*pageSize};
         SELECT count(*) FROM pragma_table_xinfo(${table}, 'main') WHERE substr(name,1,1) = '_'`);
      if(target!==active||ticket!==schemaRequest)return;
      columnPage=page;
      const {rows,truncated}=statements[0];
      const internal=Number(statements[1]?.rows?.[0]?.[0]??0);
      const hasMore=truncated||rows.length>pageSize;
      const formatted=rows.slice(0,pageSize).map(([field,type,required,fallback,pk,hidden])=>[field,type||"—",
        [pk!=="0"&&"主键 "+pk,required==="1"&&"非空",hidden==="1"&&"隐藏",Number(hidden)>1&&"生成列"].filter(Boolean).join(" · ")||"—",fallback??"—"]);
      details.innerHTML=formatted.length?table({columns,rows:formatted}):'<p class="muted">暂无字段。</p>';
      if(internal)details.insertAdjacentHTML("beforeend",'<p class="muted">另有 '+internal+' 个 Note 内部列（_order、_created_at 等）已隐藏。</p>');
      if(page||hasMore)details.insertAdjacentHTML("beforeend",'<div class="sql-schema-pages">'+
        button("schema-column-prev","上一页字段",{cls:"text-button",disabled:!page})+
        button("schema-column-next","下一页字段",{cls:"text-button",disabled:!hasMore})+'</div>');
    }catch(error){
      if(target===active&&ticket===schemaRequest)details.innerHTML='<p class="danger" role="alert">'+esc(String(error))+'</p>';
    }
  }

  async function loadTables(page=0,preferred=tableSelect.selectedOptions[0]?.dataset.name??preferredTable){
    const active=target,ticket=++schemaRequest;
    tableSelect.disabled=true;
    prev.disabled=next.disabled=true;
    details.textContent="正在读取表结构…";
    try{
      const statements=await readSchema(active,
        `SELECT rowid, name, type FROM main.sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*'
         ORDER BY name COLLATE NOCASE, name LIMIT ${pageSize+1} OFFSET ${page*pageSize}`);
      if(target!==active||ticket!==schemaRequest)return;
      const {rows,truncated}=statements[0];
      tablePage=page;
      const hasMore=truncated||rows.length>pageSize;
      pages.hidden=!page&&!hasMore;
      prev.disabled=!page;
      next.disabled=!hasMore;
      tableSelect.replaceChildren(...rows.slice(0,pageSize).map(([id,name,type])=>{
        const option=new Option(type==="view"?name+"（视图）":name,id);
        option.dataset.name=name;
        return option;
      }));
      tableSelect.disabled=!rows.length;
      const chosen=Array.from(tableSelect.options).find(option=>option.dataset.name===preferred);
      if(chosen)tableSelect.value=chosen.value;
      if(rows.length)await loadColumns(tableSelect.value);
      else details.textContent="此数据库暂无表。";
    }catch(error){
      if(target!==active||ticket!==schemaRequest)return;
      tableSelect.replaceChildren();
      pages.hidden=true;
      details.innerHTML='<p class="danger" role="alert">'+esc(String(error))+'</p>';
    }
  }

  function showSchema(open,preferred){
    schema.hidden=!open;
    toggle.setAttribute("aria-expanded",String(open));
    dialog.classList.toggle("with-schema",open);
    if(open)void loadTables(0,preferred);
    else schemaRequest++;
  }

  function closeHistory(){
    historyList.hidden=true;
    historyButton.setAttribute("aria-expanded","false");
  }
  function openHistory(){
    const list=target?readHistory(target.path):[];
    if(!list.length){
      historyList.innerHTML='<p class="sql-history-empty">还没有执行过查询。</p>';
    }else{
      historyList.innerHTML=list.map((sql,index)=>'<button type="button" class="sql-history-row" data-sql-history="'+index+'" title="'+esc(sql)+'">'+esc(sql.replace(/\s+/g," ").slice(0,90))+"</button>").join("")+
        '<button type="button" class="sql-history-clear" data-sql-history="clear">清空历史</button>';
    }
    historyList.hidden=false;
    historyButton.setAttribute("aria-expanded","true");
  }

  function remember(sql){
    if(!target)return;
    const list=readHistory(target.path).filter(item=>item!==sql);
    list.unshift(sql);
    writeHistory(target.path,list);
  }

  function insert(text,replace=false){
    const value=query.value.trim();
    query.value=replace||!value?text:value.replace(/\s*;?\s*$/,";")+"\n"+text;
    query.focus();
    query.setSelectionRange(query.value.length,query.value.length);
  }

  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!target||run.disabled||!query.value.trim())return;
    const active=target,sql=query.value,started=performance.now();
    remember(sql);
    closeHistory();
    run.disabled=true;query.readOnly=true;allowWrite.disabled=true;closeButton.disabled=true;
    result.textContent="正在执行 SQL…";
    try{
      const response=await execute(active,sql,allowWrite.checked);
      if(target!==active)return;
      const elapsed=Math.round(performance.now()-started);
      active.revision=response.revision;
      lastResults=response.statements;
      const total=response.statements.reduce((sum,item)=>sum+item.rows.length,0);
      result.innerHTML='<p class="sql-meta">'+response.statements.length+' 条语句 · '+total+' 行 · '+elapsed+' ms</p>'+
        response.statements.map((statement,index)=>{
          const heading=(response.statements.length>1?(index+1)+". ":"")+(statement.columns.length?statement.rows.length+" 行":statement.affected+" 行受影响")+
            (statement.truncated?"（结果已截断）":"");
          const actions=statement.columns.length?'<span class="sql-result-actions">'+
            '<button type="button" class="text-button" data-sql-copy="'+index+'">复制</button>'+
            '<button type="button" class="text-button" data-sql-csv="'+index+'">导出 CSV</button></span>':"";
          return '<section><div class="sql-result-head"><h3>'+heading+'</h3>'+actions+'</div>'+table(statement)+"</section>";
        }).join("")+(response.written?'<p class="sql-done">修改已提交。</p>':"");
      if(response.written&&!schema.hidden)void loadTables(tablePage);
    }catch(error){
      lastResults=[];
      if(target===active)result.innerHTML='<p class="sql-error" role="alert">'+esc(String(error.message||error))+"</p>";
    }finally{
      if(target===active){run.disabled=false;query.readOnly=false;allowWrite.disabled=false;closeButton.disabled=false;}
    }
  });

  dialog.addEventListener("keydown",event=>{
    event.stopPropagation();
    if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)){event.preventDefault();form.requestSubmit();}
    if(event.key==="Escape"&&run.disabled)event.preventDefault();
    else if(event.key==="Escape"&&!historyList.hidden){event.preventDefault();closeHistory();}
  });
  dialog.addEventListener("click",event=>{
    event.stopPropagation();
    const historyRow=event.target.closest("[data-sql-history]");
    if(historyRow){
      if(historyRow.dataset.sqlHistory==="clear"){
        if(target)writeHistory(target.path,[]);
        closeHistory();
      }else{
        const value=readHistory(target?.path||"")[Number(historyRow.dataset.sqlHistory)];
        if(value!==undefined)insert(value,true);
        closeHistory();
      }
      return;
    }
    const example=event.target.closest("[data-sql-example]");
    if(example){
      const item=examplesFor().find(([label])=>label===example.dataset.sqlExample);
      if(item)insert(item[1],true);
      return;
    }
    const copy=event.target.closest("[data-sql-copy]");
    if(copy){
      const statement=lastResults[Number(copy.dataset.sqlCopy)];
      if(statement)void navigator.clipboard.writeText(tsvText(statement)).then(()=>{
        copy.textContent="已复制";
        setTimeout(()=>{copy.textContent="复制";},1400);
      }).catch(()=>{copy.textContent="复制失败";});
      return;
    }
    const csv=event.target.closest("[data-sql-csv]");
    if(csv){
      const statement=lastResults[Number(csv.dataset.sqlCsv)];
      if(statement&&saveAs){
        const stamp=new Date().toISOString().slice(0,19).replaceAll(":","-");
        try{void Promise.resolve(saveAs("查询结果 "+stamp+".csv",csvText(statement))).catch(()=>{});}catch{}
      }
      return;
    }
    if(!event.target.closest(".sql-more"))closeHistory();
    switch(event.target.closest("button")?.dataset.action){
      case "sql-close":if(!run.disabled)dialog.close();break;
      case "sql-schema":showSchema(schema.hidden);break;
      case "schema-refresh":void loadTables();break;
      case "schema-prev":void loadTables(tablePage-1);break;
      case "schema-next":void loadTables(tablePage+1);break;
      case "schema-column-prev":void loadColumns(tableSelect.value,columnPage-1);break;
      case "schema-column-next":void loadColumns(tableSelect.value,columnPage+1);break;
      case "schema-insert":{
        const name=tableSelect.selectedOptions[0]?.dataset.name;
        if(name)insert('SELECT * FROM "'+name.replaceAll('"','""')+'" LIMIT 100;');
        break;
      }
      case "sql-history":historyList.hidden?openHistory():closeHistory();break;
    }
  });
  tableSelect.addEventListener("change",()=>{
    currentTable=tableSelect.selectedOptions[0]?.dataset.name||"";
    paintExamples();
    void loadColumns(tableSelect.value);
  });
  query.addEventListener("input",()=>{if(query.value.trim())examples.innerHTML="";else paintExamples();});
  dialog.addEventListener("cancel",event=>{if(run.disabled)event.preventDefault();});
  dialog.addEventListener("close",()=>{if(!dialog.open){target=null;closeHistory();}});
  document.body.append(dialog);
  return {
    show(path,revision,openSchema=false,preferred){
      if(dialog.open)return;
      target={path,revision};
      preferredTable=preferred;
      currentTable=preferred||"";
      $(".sql-path",dialog).textContent=path;
      query.value=readHistory(path)[0]||"";
      run.disabled=false;query.readOnly=false;allowWrite.checked=false;allowWrite.disabled=false;closeButton.disabled=false;
      result.replaceChildren();tableSelect.replaceChildren();details.replaceChildren();pages.hidden=true;
      lastResults=[];closeHistory();
      paintExamples();
      dialog.showModal();
      showSchema(openSchema,preferred);
      (openSchema?toggle:query).focus();
    },
    close(){if(dialog.open){target=null;dialog.close();}},
    keepOpen(path){if(target?.path!==path)this.close();},
    reset(){this.close();}
  };
}
