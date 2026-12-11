import {$,button,esc,iconButton} from "./common.js";

const pageSize=64;

export function createSqlConsole(execute){
  const dialog=document.createElement("dialog");
  dialog.className="sql-console";
  dialog.setAttribute("aria-label","SQLite 命令");
  dialog.innerHTML='<header class="sql-header"><div><h2>SQLite 命令</h2><p class="sql-path"></p></div><div class="sql-actions">'+
    button("sql-schema","表结构",{cls:"text-button",expanded:false})+iconButton("sql-close","close","关闭 SQL 控制台")+'</div></header>'+
    '<div class="sql-layout"><aside id="sql-schema-panel" class="sql-schema" aria-label="表结构" hidden>'+
    '<div class="sql-schema-tools"><label>表与视图<select class="field" aria-label="表与视图"></select></label>'+
    iconButton("schema-refresh","refresh","刷新表结构")+'</div><div class="sql-schema-pages" hidden>'+
    button("schema-prev","上一页",{cls:"text-button"})+button("schema-next","下一页",{cls:"text-button"})+'</div>'+
    '<div class="sql-schema-details" aria-live="polite"></div></aside><div class="sql-main"><form>'+
    '<textarea class="field" aria-label="SQL" placeholder="SELECT name FROM sqlite_schema;" spellcheck="false" autofocus></textarea>'+
    '<div class="sql-actions"><label><input type="checkbox" name="write"> 允许写入</label>'+
    '<button type="submit" class="primary" title="执行 (Ctrl+Enter)">执行</button></div></form>'+
    '<div class="sql-output" aria-live="polite"></div></div></div>';
  const form=$("form",dialog),query=$("textarea",dialog),allowWrite=$("[name=write]",dialog),run=$("[type=submit]",dialog),result=$(".sql-output",dialog);
  const closeButton=$('[data-action="sql-close"]',dialog);
  const schema=$(".sql-schema",dialog),tableSelect=$("select",schema),details=$(".sql-schema-details",schema);
  const toggle=$('[data-action="sql-schema"]',dialog),pages=$(".sql-schema-pages",schema);
  const prev=$('[data-action="schema-prev"]',schema),next=$('[data-action="schema-next"]',schema);
  toggle.setAttribute("aria-controls",schema.id);
  let target=null;
  const history=new Map();

  function table({columns,rows}){
    if(!columns.length)return "";
    const header=columns.map(name=>"<th scope=col>"+esc(name)+"</th>").join("");
    const body=rows.map(row=>"<tr>"+row.map(value=>"<td>"+(value===null?'<span class="muted">NULL</span>':esc(value))+"</td>").join("")+"</tr>").join("");
    return '<div class="sql-grid"><table><thead><tr>'+header+'</tr></thead><tbody>'+body+'</tbody></table></div>';
  }

  let schemaRequest=0,tablePage=0,columnPage=0,preferredTable;
  const columns=["字段名","类型","约束","默认值"];
  async function readSchema(active,sql){
    const response=await execute({...active,revision:null},sql,false);
    return response.statements[0];
  }

  async function loadColumns(id,page=0){
    const active=target,ticket=++schemaRequest;
    if(!/^-?\d+$/.test(id))return;
    details.textContent="正在读取字段…";
    try{
      const {rows,truncated}=await readSchema(active,
        `SELECT name, type, "notnull", dflt_value, pk, hidden
         FROM pragma_table_xinfo((SELECT name FROM main.sqlite_schema WHERE rowid=${id}), 'main')
         ORDER BY cid LIMIT ${pageSize+1} OFFSET ${page*pageSize}`);
      if(target!==active||ticket!==schemaRequest)return;
      columnPage=page;
      const hasMore=truncated||rows.length>pageSize;
      const formatted=rows.slice(0,pageSize).map(([field,type,required,fallback,pk,hidden])=>[field,type||"—",
        [pk!=="0"&&"主键 "+pk,required==="1"&&"非空",hidden==="1"&&"隐藏",Number(hidden)>1&&"生成列"].filter(Boolean).join(" · ")||"—",fallback??"—"]);
      details.innerHTML=formatted.length?table({columns,rows:formatted}):'<p class="muted">暂无字段。</p>';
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
      const {rows,truncated}=await readSchema(active,
        `SELECT rowid, name, type FROM main.sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*'
         ORDER BY name COLLATE NOCASE, name LIMIT ${pageSize+1} OFFSET ${page*pageSize}`);
      if(target!==active||ticket!==schemaRequest)return;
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
      else details.textContent="此数据库暂无表或视图。";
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

  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!target||run.disabled||!query.value.trim())return;
    const active=target;
    history.delete(active.path);
    history.set(active.path,query.value);
    if(history.size>20)history.delete(history.keys().next().value);
    run.disabled=true;query.readOnly=true;allowWrite.disabled=true;closeButton.disabled=true;
    result.textContent="正在执行 SQL…";
    try{
      const response=await execute(active,query.value,allowWrite.checked);
      if(target!==active)return;
      active.revision=response.revision;
      result.innerHTML=response.statements.map((statement,index)=>{
        const heading=(response.statements.length>1?(index+1)+". ":"")+(statement.columns.length?statement.rows.length+" 行":statement.affected+" 行受影响");
        return '<section><h3>'+heading+(statement.truncated?"（结果已截断）":"")+'</h3>'+table(statement)+'</section>';
      }).join("")+(response.written?'<p class="sql-done">修改已提交。</p>':"");
      if(response.written&&!schema.hidden)void loadTables(tablePage);
    }catch(error){
      if(target===active)result.innerHTML='<p class="danger" role="alert">'+esc(String(error))+'</p>';
    }finally{
      if(target===active){run.disabled=false;query.readOnly=false;allowWrite.disabled=false;closeButton.disabled=false;}
    }
  });

  dialog.addEventListener("keydown",event=>{
    event.stopPropagation();
    if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)){event.preventDefault();form.requestSubmit();}
    if(event.key==="Escape"&&run.disabled)event.preventDefault();
  });
  dialog.addEventListener("click",event=>{
    event.stopPropagation();
    switch(event.target.closest("button")?.dataset.action){
      case "sql-close":if(!run.disabled)dialog.close();break;
      case "sql-schema":showSchema(schema.hidden);break;
      case "schema-refresh":void loadTables();break;
      case "schema-prev":void loadTables(tablePage-1);break;
      case "schema-next":void loadTables(tablePage+1);break;
      case "schema-column-prev":void loadColumns(tableSelect.value,columnPage-1);break;
      case "schema-column-next":void loadColumns(tableSelect.value,columnPage+1);break;
    }
  });
  tableSelect.addEventListener("change",()=>void loadColumns(tableSelect.value));
  dialog.addEventListener("cancel",event=>{if(run.disabled)event.preventDefault();});
  dialog.addEventListener("close",()=>{if(!dialog.open)target=null;});
  document.body.append(dialog);
  return {
    show(path,revision,openSchema=false,preferred){
      if(dialog.open)return;
      target={path,revision};
      preferredTable=preferred;
      $(".sql-path",dialog).textContent=path;
      query.value=history.get(path)||"";
      run.disabled=false;query.readOnly=false;allowWrite.checked=false;allowWrite.disabled=false;closeButton.disabled=false;
      result.replaceChildren();tableSelect.replaceChildren();details.replaceChildren();pages.hidden=true;
      dialog.showModal();
      showSchema(openSchema,preferred);
      (openSchema?toggle:query).focus();
    },
    close(){if(dialog.open){target=null;dialog.close();}},
    keepOpen(path){if(target?.path!==path)this.close();},
    reset(){history.clear();this.close();}
  };
}
