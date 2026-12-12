/* 数据库编辑器：一张表 = 一块网格 + 右侧两个抽屉（字段 / 记录详情）。
 *
 * 分工：
 * - 本文件只管交互与渲染；类型、公式、筛选、CSV、模板都在 `database-model.js`
 * - 唯一的结构入口是字段抽屉；首列是主字段，禁止删除或隐藏
 * - 所有改动走 `change()`（记 undo 栈并通知外层保存），不要改完 `book` 自行保存
 * - 视图状态存在 `draft.db`，随文件持久化（当前表、滚动、选中）
 */
import {$,$$,esc,icon} from "./common.js";
import {fieldTypes,calculated,numerics,palette,dbId,newField,newSheet,newRecord,parseCell,computedValue,recalculate,displayCell,conditionNames,condition,filteredRecords,parseDelimited,formatDelimited,formatMarkdownTable,templates,buildSheet,uniqueName,copySheet,typeGroups,fieldHints} from "./database-model.js";

const ctl=(action,label,value="",cls="text-button",title="")=>'<button type="button" class="'+cls+'" data-db="'+action+'" data-value="'+esc(value)+'"'+(title?' aria-label="'+esc(title)+'" title="'+esc(title)+'"':"")+'>'+label+"</button>";
const option=(key,label,selected)=>'<option value="'+esc(key)+'" '+(String(key)===String(selected)?"selected":"")+'>'+esc(label)+'</option>';
const options=(items,selected)=>items.map(([id,label])=>option(id,label,selected)).join("");
const fieldItems=items=>items.map(item=>[item.id,item.name]);
const input=(id,label,value="",type="text")=>'<label class="db-form-label">'+esc(label)+'<input class="field" type="'+type+'" name="'+id+'" value="'+esc(value)+'"></label>';
const select=(id,label,items,selected)=>'<label class="db-form-label">'+esc(label)+'<select class="field" name="'+id+'">'+options(items,selected)+'</select></label>';
const tick=(id,label,checked)=>'<label class="db-tick"><input type="checkbox" name="'+id+'" '+(checked?"checked":"")+'>'+esc(label)+'</label>';
const editable=col=>!calculated.has(col.type);
const ids=value=>String(value).split(",").map(Number);
const color=index=>palette[Number(index)%palette.length]||palette[0];
const heightLabels=[["short","低"],["medium","中等"],["tall","高"],["extra_tall","超高"],["fit","适应内容"]];
const suggestionFields=[["状态","single_select",["未开始","进行中","已完成"]],["优先级","single_select",["高","中","低"]],["截止日期","date"],["负责人","person"]];

export function mountDatabase(host,draft,actions){
  let book=draft.model;
  const state=draft.db;
  state.sheet??=book.sheets[0].id;
  state.undo??=[];state.redo??=[];state.search??="";
  state.selection??=new Set();state.panel??=null;state.detail??=null;
  let menu=null,editing=null,selected=state.selected||null,anchor=selected,rows=[],fields=[];
  let draggingField=null,draggingRow=null;

  const sheet=()=>book.sheets.find(item=>item.id===state.sheet)||book.sheets[0];
  const settings=()=>sheet().config??={};
  const col=id=>sheet().fields.find(field=>field.id===Number(id));
  const row=id=>sheet().records.find(item=>item.id===Number(id));
  const primary=()=>sheet().fields[0];
  const related=field=>book.sheets.find(item=>item.id===field.options.link_table);
  const valueOf=(record,field)=>record.values[field.id]??null;
  const computed=(record,field)=>computedValue(book,sheet(),record,field);
  const output=(record,field)=>{
    let value;try{value=computed(record,field);}catch{value=valueOf(record,field);}
    return Array.isArray(value)?JSON.stringify(value):value??"";
  };
  const matrix=(records,columns,header=true)=>[...(header?[columns.map(field=>field.name)]:[]),...records.map(record=>columns.map(field=>output(record,field)))];
  const reorderable=()=>{
    const cfg=settings();
    return !state.search.trim()&&!(cfg.sorts?.length)&&!(cfg.groups?.length)&&!(cfg.filter?.conds?.length);
  };

  function history(redo=false){
    const from=redo?state.redo:state.undo,to=redo?state.undo:state.redo;
    if(!from.length)return;
    to.push(JSON.stringify(book));book=JSON.parse(from.pop());
    state.selection.clear();state.detail=null;state.panel=null;selected=anchor=state.selected=null;
    finishPaint(false);
  }
  function finishPaint(compute=true,paint=true){
    if(compute)recalculate(book);
    draft.model=book;actions.change(book);
    if(paint)render(true);
  }
  function change(callback,{compute=true,paint=true}={}){
    const snapshot=JSON.stringify(book);
    callback();
    if(JSON.stringify(book)===snapshot)return;
    state.undo.push(snapshot);
    if(state.undo.length>60)state.undo.shift();
    state.redo.length=0;finishPaint(compute,paint);
  }

  function valueMarkup(record,field){
    let value;try{value=computed(record,field);}catch(error){
      if(valueOf(record,field)===null)return '<span class="db-error" title="'+esc(String(error.message||error))+'">#错误</span>';
      value=valueOf(record,field);
    }
    if(field.type==="checkbox")return '<input class="db-check" type="checkbox" data-db-check="'+record.id+","+field.id+'" aria-label="'+esc(field.name)+'" '+(value?"checked":"")+'>';
    if(["single_select","multi_select","person","attachment","link"].includes(field.type)&&value!==null){
      const target=related(field);
      return (Array.isArray(value)?value:[value]).map(item=>{
        const meta=field.options.options?.find(entry=>entry.name===item);
        const label=field.type==="attachment"?item.name:field.type==="link"?(target?.records.find(entry=>entry.id===item)?.values[target.fields[0].id]??item):item;
        return '<span class="db-tag" style="--db-tint:'+color(meta?.color)+'">'+esc(label)+'</span>';
      }).join("");
    }
    if(field.type==="progress"&&Number.isFinite(value))return '<span class="db-progress"><progress max="1" value="'+value+'"></progress>'+esc(displayCell(value,field))+'</span>';
    if(field.type==="rating"&&Number.isInteger(value))return '<span class="db-stars">'+esc(displayCell(Math.max(0,value),field))+'</span>';
    if(field.type==="note")return value?ctl("open-note",icon("doc",14)+" "+esc(String(value).split("/").at(-1)),value,"db-note","打开笔记"):'<span class="faint">＋</span>';
    return '<span class="db-content">'+esc(displayCell(value,field))+'</span>';
  }

  function range(){
    if(!selected)return null;
    const start=anchor||selected;
    return {top:Math.min(start.y,selected.y),bottom:Math.max(start.y,selected.y),left:Math.min(start.x,selected.x),right:Math.max(start.x,selected.x)};
  }

  function sheetsBar(current){
    return '<div class="db-sheets" role="tablist" aria-label="表">'+
      book.sheets.map(item=>ctl("switch-table",esc(item.name),item.id,"db-tab"+(item.id===current.id?" on":""),"切换到表 "+item.name)).join("")+
      ctl("new-table",icon("plus",14)+" 新建表","","db-tab-add","新建表")+
      '<span class="db-spacer"></span>'+ctl("table-menu",icon("more",16),"","icon","表操作")+'</div>';
  }
  function chip(action,label,count,active){
    return ctl(action,label+(count?" "+count:""),"","db-chip"+(count||active?" on":""));
  }
  function toolsBar(current,cfg){
    return '<div class="db-tools">'+
      ctl("add",icon("plus",15)+" 添加记录","","db-primary","添加记录")+
      '<label class="db-search-box">'+icon("search",15)+'<input id="db-search" type="search" placeholder="搜索记录" value="'+esc(state.search)+'" autocomplete="off" aria-label="搜索记录"></label>'+
      chip("filter","筛选",cfg.filter?.conds?.length||0)+
      chip("sorts","排序",cfg.sorts?.length||0)+
      chip("groups","分组",cfg.groups?.length||0)+
      ctl("fields","字段","","db-chip"+(state.panel==="fields"?" on":""),"字段面板")+
      chip("colors","填色",cfg.colors?.length||0)+
      chip("height","行高",0,Boolean(cfg.row_height&&cfg.row_height!=="short"))+
      '<span class="db-spacer"></span>'+
      (actions.sql?ctl("sql",icon("code",15)+" SQL 查询","","db-chip db-sql-chip","用 SQL 查询这个数据库")+" ":"")+
      ctl("undo",icon("undo",16),"","icon"+(state.undo.length?"":" dim"),"撤销")+
      ctl("redo",icon("undo",16),"","icon db-redo"+(state.redo.length?"":" dim"),"重做")+
      ctl("more",icon("more",16),"","icon","更多")+'</div>';
  }
  function batchBar(){
    if(!state.selection.size)return "";
    return '<div class="db-batch"><span>已选 '+state.selection.size+' 条</span>'+
      ctl("batch-duplicate","创建副本","","text-button")+
      ctl("batch-clear","清空所选","","text-button")+
      ctl("batch-delete","删除","","text-button danger")+
      '<span class="db-spacer"></span>'+ctl("batch-none","取消选择","","text-button")+'</div>';
  }
  function statusBar(current){
    return '<footer class="db-status"><span>'+rows.length+(rows.length!==current.records.length?" / "+current.records.length:"")+' 条记录 · '+current.fields.length+' 个字段</span>'+
      ctl("save","","","text-button db-save-status")+'</footer>';
  }

  function fieldRow(field,index){
    const cfg=settings(),hidden=(cfg.hidden||[]).includes(field.id),locked=index===0;
    return '<div class="db-field-row'+(locked?" primary":"")+(hidden?" is-hidden":"")+'" data-field-row="'+field.id+'" draggable="'+(!locked)+'">'+
      '<span class="db-drag" aria-hidden="true">⠿</span>'+
      '<button type="button" class="db-field-name" data-db="field-edit" data-value="'+field.id+'"><span class="db-type-badge">'+esc(fieldTypes[field.type]||"文本")+'</span><span class="db-field-label">'+esc(field.name)+'</span>'+
      (locked?'<span class="db-primary-badge">主字段</span>':"")+'</button>'+
      (locked?"":'<button type="button" class="db-vis" data-db="field-hide" data-value="'+field.id+'" aria-pressed="'+(!hidden)+'">'+(hidden?"隐藏":"显示")+'</button>')+
      (locked?"":'<button type="button" class="icon db-field-trash" data-db="drop-field" data-value="'+field.id+'" title="删除字段" aria-label="删除字段">'+icon("trash",15)+'</button>')+
      '</div>';
  }
  function fieldsPanel(current){
    return '<aside class="db-drawer" aria-label="字段"><header class="db-drawer-head"><strong>字段</strong><span class="db-drawer-count">'+current.fields.length+'</span>'+
      '<span class="db-spacer"></span>'+ctl("close-panel",icon("close",16),"","icon","关闭")+'</header>'+
      '<div class="db-field-list">'+current.fields.map((field,index)=>fieldRow(field,index)).join("")+'</div>'+
      '<div class="db-field-foot">'+ctl("field-add",icon("plus",15)+" 添加字段","","db-primary")+
      '<p class="db-hint">拖动可调整顺序。首列是主字段，不能删除或隐藏；它同时是关联记录显示的名称。</p></div></aside>';
  }

  function tagEditor(id,value,names,label){
    const current=Array.isArray(value)?value:[];
    const left=names.filter(name=>!current.includes(name));
    const tags=current.map((name,index)=>'<span class="db-tag">'+esc(name)+'<button type="button" data-db="detail-remove" data-value="'+id+','+index+'" aria-label="移除 '+esc(name)+'">×</button></span>').join("");
    return '<div class="db-detail-tags">'+(tags||'<span class="faint">未选择</span>')+'</div>'+
      (left.length?'<select class="field" data-drawer-add="'+id+'" aria-label="添加'+esc(label)+'"><option value="">＋ 添加</option>'+left.map(name=>option(name,name,"")).join("")+'</select>':"");
  }
  function linkEditor(id,field,value){
    const target=related(field),current=Array.isArray(value)?value:[];
    const items=(target?.records||[]).map(record=>({value:record.id,name:String(record.values[target.fields[0]?.id]??"#"+record.auto)}));
    const left=items.filter(item=>!current.includes(item.value));
    const tags=current.map((item,index)=>{
      const label=items.find(entry=>entry.value===item)?.name??"#"+item;
      return '<span class="db-tag">'+esc(label)+'<button type="button" data-db="detail-remove" data-value="'+id+','+index+'" aria-label="移除">×</button></span>';
    }).join("");
    return '<div class="db-detail-tags">'+(tags||'<span class="faint">未关联</span>')+'</div>'+
      (left.length?'<select class="field" data-drawer-add="'+id+'" aria-label="关联'+esc(field.name)+'"><option value="">＋ 关联记录</option>'+left.map(item=>option(item.value,item.name,"")).join("")+'</select>':"");
  }
  function detailField(record,field){
    const id=record.id+","+field.id,value=valueOf(record,field);
    const label='<span class="db-detail-label">'+esc(field.name)+(field.description?'<small>'+esc(field.description)+'</small>':"")+'<i>'+esc(fieldTypes[field.type]||"")+'</i></span>';
    let editor;
    if(calculated.has(field.type)){
      let text;try{text=displayCell(computed(record,field),field);}catch{text="#错误";}
      editor='<span class="db-detail-value" data-detail-value="'+id+'">'+esc(text)+'</span>';
    }else if(field.type==="checkbox"){
      editor='<input type="checkbox" data-drawer="'+id+'" aria-label="'+esc(field.name)+'" '+(value?"checked":"")+'>';
    }else if(field.type==="single_select"){
      editor='<select class="field" data-drawer="'+id+'" aria-label="'+esc(field.name)+'"><option value="">—</option>'+(field.options.options||[]).map(entry=>option(entry.name,entry.name,value)).join("")+'</select>';
    }else if(["multi_select","person"].includes(field.type)){
      editor=tagEditor(id,value,(field.options.options||[]).map(entry=>entry.name),field.name);
    }else if(field.type==="link"){
      editor=linkEditor(id,field,value);
    }else if(field.type==="attachment"){
      const files=Array.isArray(value)?value:[];
      editor='<div class="db-detail-tags">'+files.map((file,index)=>'<span class="db-tag">'+esc(file.name||"附件")+'<button type="button" data-db="detail-remove" data-value="'+id+','+index+'" aria-label="移除">×</button></span>').join("")+'</div>'+
        ctl("detail-attach","＋ 添加附件",id,"text-button");
    }else if(field.type==="note"){
      editor='<div class="db-detail-tags">'+(value?'<span class="db-tag">'+esc(String(value).split("/").at(-1))+'<button type="button" data-db="detail-clear" data-value="'+id+'" aria-label="清除">×</button></span>':"")+'</div>'+
        ctl("open-note",value?"打开笔记":"选择笔记",value||"","text-button"+(value?"":" dim"));
    }else if(field.type==="date"){
      const text=String(value||"").replace(" ","T").slice(0,field.options.time?16:10);
      editor='<input class="field" type="'+(field.options.time?"datetime-local":"date")+'" data-drawer="'+id+'" aria-label="'+esc(field.name)+'" value="'+esc(text)+'">';
    }else if(numerics.has(field.type)){
      editor='<input class="field" type="number" step="'+(field.type==="rating"?"1":"any")+'" data-drawer="'+id+'" aria-label="'+esc(field.name)+'" value="'+esc(value??"")+'">';
    }else{
      editor='<input class="field" type="'+(field.type==="email"?"email":field.type==="url"?"url":"text")+'" data-drawer="'+id+'" aria-label="'+esc(field.name)+'" value="'+esc(value??"")+'"'+(field.type==="url"?' placeholder="https://"':"")+'>';
    }
    return '<div class="db-detail-field" data-detail-field="'+id+'">'+label+editor+'</div>';
  }
  function detailPanel(current,record){
    const list=rows.some(item=>item.id===record.id)?rows:current.records;
    const at=list.findIndex(item=>item.id===record.id);
    return '<aside class="db-drawer" aria-label="记录详情"><header class="db-drawer-head"><strong>记录详情</strong><span class="db-drawer-count">#'+(at+1)+'</span>'+
      '<span class="db-spacer"></span>'+ctl("close-panel",icon("close",16),"","icon","关闭")+'</header>'+
      '<div class="db-detail-body">'+current.fields.map(field=>detailField(record,field)).join("")+'</div>'+
      '<footer class="db-detail-foot"><button type="button" class="text-button" data-db="detail-prev" '+(at<=0?"disabled":"")+'>‹ 上一条</button>'+
      '<button type="button" class="text-button" data-db="detail-next" '+(at<0||at>=list.length-1?"disabled":"")+'>下一条 ›</button>'+
      '<span class="db-spacer"></span><button type="button" class="text-button danger" data-db="detail-delete">删除</button></footer></aside>';
  }
  function drawerMarkup(current){
    if(state.panel==="fields")return fieldsPanel(current);
    const record=state.panel==="detail"?row(state.detail):null;
    return record?detailPanel(current,record):"";
  }

  function emptyMarkup(current){
    if(current.records.length){
      return '<div class="db-empty-card"><strong>没有符合筛选条件的记录</strong><p>调整筛选或搜索条件，或者直接添加一条新记录。</p><div class="db-empty-actions">'+
        ctl("clear-conditions","清除筛选与搜索","","secondary")+ctl("add","＋ 添加记录","","secondary")+'</div></div>';
    }
    const existing=new Set(current.fields.map(field=>field.name));
    const suggestions=suggestionFields.filter(([name])=>!existing.has(name));
    return '<div class="db-empty-card"><strong>这张表还没有记录</strong><p>先添加一条记录，或者补充几个常用字段，让表更好用。</p><div class="db-empty-actions">'+
      ctl("add","＋ 添加第一条记录","","secondary")+
      '<button type="button" class="secondary" data-db="csv-import">导入 CSV</button>'+
      (actions.privateLibrary?"":'<button type="button" class="secondary" data-db="new-table">用模板新建一张表</button>')+'</div>'+
      (suggestions.length?'<div class="db-suggest"><span class="db-hint">添加常用字段</span>'+suggestions.map(([name,type,choices])=>
        '<button type="button" class="db-chip-tag" data-db="suggest-field" data-value="'+name+"|"+type+"|"+(choices||[]).join(",")+'">＋ '+esc(name)+'<i>'+esc(fieldTypes[type])+'</i></button>').join("")+'</div>':"")+
      '</div>';
  }

  function gridMarkup(current,cfg){
    const folded=cfg.folded||[],groups=cfg.groups||[],lastKeys=[];
    const checked=range(),span=fields.length+2;
    const canDrag=reorderable()&&current.records.length>0;
    const rowMarkup=(record,y)=>{
      const headers=[],keys=groups.filter(group=>col(group.field)).map(group=>{
        const field=col(group.field);
        try{return displayCell(computed(record,field),field)||"空白";}catch{return displayCell(valueOf(record,field),field)||"空白";}
      });
      let different=false;
      for(const [level,label] of keys.entries()){
        const key=JSON.stringify(keys.slice(0,level+1));
        if(different||lastKeys[level]!==label){
          different=true;lastKeys[level]=label;
          headers.push('<tr class="db-group"><td colspan="'+span+'">'+ctl("fold",(folded.includes(key)?"▸ ":"▾ ")+esc(label),key,"db-group-button")+"</td></tr>");
        }
        if(folded.includes(key))return headers.join("");
      }
      const tint=(cfg.colors||[]).find(rule=>{
        const conds=rule.filter?.conds||[];
        const match=cond=>condition(record.values[cond.field],cond);
        return conds.length&&(rule.filter.all===false?conds.some(match):conds.every(match));
      });
      const chosen=state.selection.has(record.id);
      const columns=fields.map((field,x)=>{
        const active=selected?selected.y===y&&selected.x===x:!y&&!x;
        const marked=checked&&y>=checked.top&&y<=checked.bottom&&x>=checked.left&&x<=checked.right;
        const width=Math.max(90,Math.min(620,Number(cfg.widths?.[field.id])||145));
        return '<td role="gridcell" data-db-cell="'+record.id+','+field.id+'" data-y="'+y+'" data-x="'+x+'" tabindex="'+(active?0:-1)+'" style="width:'+width+'px;min-width:'+width+'px" class="'+
        (marked?"selected ":"")+(active&&selected?"db-active ":"")+((cfg.nowrap||[]).includes(field.id)?"nowrap":"")+'">'+valueMarkup(record,field)+'</td>';
      }).join("");
      return headers.join("")+'<tr class="db-record'+(chosen?" is-chosen":"")+'" data-db-row="'+record.id+'"'+(tint?' style="--db-tint:'+color(tint.color)+'"':"")+'>'+
        '<td class="db-row-head"><div class="db-row-head-inner"><input type="checkbox" class="db-row-check" data-row-check="'+record.id+'" aria-label="选择第 '+(y+1)+' 行" '+(chosen?"checked":"")+'>'+
        (canDrag?'<span class="db-drag" draggable="true" data-row-drag="'+record.id+'" title="拖动调整顺序">⠿</span>':"")+
        '<button type="button" class="db-row-index" data-db="detail" data-value="'+record.id+'" title="查看记录详情">'+(y+1)+'</button></div></td>'+
        columns+'<td class="db-row-tail"></td></tr>';
    };
    const allChosen=rows.length>0&&rows.every(record=>state.selection.has(record.id));
    return '<div class="data-wrap db-grid-wrap"><table class="data db-grid db-height-'+(heightLabels.some(([key])=>key===cfg.row_height)?cfg.row_height:"short")+'" role="grid" aria-label="'+esc(current.name)+'"><thead><tr>'+
      '<th class="db-check-head"><input type="checkbox" id="db-check-all" aria-label="选择全部记录" '+(allChosen?"checked":"")+'></th>'+
      fields.map(field=>'<th>'+ctl("field-menu",'<span class="db-type">'+esc(fieldTypes[field.type]||"文本")+'</span>'+esc(field.name)+' <span class="faint">⌄</span>',field.id,"db-column-title","字段 "+field.name)+"</th>").join("")+
      '<th class="db-field-add">'+ctl("field-add","＋ 字段","","db-add-field","添加字段")+'</th></tr></thead><tbody>'+
      (rows.length?rows.map(rowMarkup).join(""):'<tr class="db-empty-row"><td colspan="'+span+'">'+emptyMarkup(current)+"</td></tr>")+
      (rows.length?'<tr class="db-add-row"><td colspan="'+span+'">'+ctl("add","＋ 添加记录","","db-row-add","在末尾添加记录")+"</td></tr>":"")+"</tbody></table></div>";
  }

  function render(focus=false){
    closeMenu();
    const current=sheet(),cfg=settings();
    const active=document.activeElement,searchFocus=active?.id==="db-search",caret=searchFocus?active.selectionStart:0;
    const scroller=$(".data-wrap",host),left=scroller?.scrollLeft||0,top=scroller?.scrollTop||0;
    rows=filteredRecords(book,current,state.search);
    const order=cfg.order||[],rank=field=>order.includes(field.id)?order.indexOf(field.id):order.length+current.fields.indexOf(field);
    fields=current.fields.filter(field=>!(cfg.hidden||[]).includes(field.id)).sort((a,b)=>rank(a)-rank(b));
    if(!fields.length)fields=[current.fields[0]];
    if(state.panel==="detail"&&!row(state.detail)){state.panel=null;state.detail=null;}
    host.innerHTML='<div class="db-shell"><div class="db-main">'+sheetsBar(current)+toolsBar(current,cfg)+
      batchBar()+gridMarkup(current,cfg)+statusBar(current)+'</div>'+drawerMarkup(current)+'</div>';
    $(".data-wrap",host)?.scrollTo(left,top);
    saveState();
    if(searchFocus){
      const searchBox=$("#db-search",host);searchBox?.focus({preventScroll:true});searchBox?.setSelectionRange(caret,caret);
    }else if(focus&&selected)cellAt(selected.y,selected.x)?.focus({preventScroll:true});
  }
  function saveState(){
    const field=$(".db-save-status",host);
    if(field)field.textContent=draft.error?"保存失败 · 处理":draft.pending?"正在保存…":draft.dirty?"有未保存的修改":draft.saved?"已保存":"";
  }
  function cellAt(y,x){return $('[data-y="'+y+'"][data-x="'+x+'"]',host);}
  function choose(y,x,extend=false){
    if(!rows.length||!fields.length)return;
    selected={y:Math.max(0,Math.min(rows.length-1,y)),x:Math.max(0,Math.min(fields.length-1,x))};
    if(!extend)anchor=selected;
    state.selected=selected;
    const highlight=range();
    for(const cell of $$("[data-db-cell]",host)){
      const [y,x]=[Number(cell.dataset.y),Number(cell.dataset.x)],active=selected.y===y&&selected.x===x;
      cell.classList.toggle("db-active",active);
      cell.classList.toggle("selected",y>=highlight.top&&y<=highlight.bottom&&x>=highlight.left&&x<=highlight.right);
      cell.tabIndex=active?0:-1;
    }
    const cell=cellAt(selected.y,selected.x);
    cell?.focus({preventScroll:true});cell?.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  function update(record,field,raw){
    const value=parseCell(field,raw);
    if(JSON.stringify(value)===JSON.stringify(valueOf(record,field)))return;
    record.values[field.id]=value;record.updated=new Date().toISOString();
    if(["single_select","multi_select","person"].includes(field.type)){
      const entries=field.options.options??=[];
      for(const name of Array.isArray(value)?value:[value]){
        if(name&&!entries.some(entry=>entry.name===name))entries.push({id:dbId(),name,color:entries.length%palette.length});
      }
    }
  }
  function refreshRow(record){
    for(const cell of $$("[data-db-cell]",host)){
      const [recordId,fieldId]=ids(cell.dataset.dbCell);
      if(recordId!==record.id||cell.contains(document.activeElement))continue;
      const field=col(fieldId);
      if(field)cell.innerHTML=valueMarkup(record,field);
    }
    for(const node of $$("[data-detail-value]",host)){
      const [recordId,fieldId]=ids(node.dataset.detailValue);
      if(recordId!==record.id)continue;
      const field=col(fieldId);
      if(!field)continue;
      try{node.textContent=displayCell(computed(record,field),field);}catch{node.textContent="#错误";}
    }
  }
  function commitDrawer(target){
    const [recordId,fieldId]=ids(target.dataset.drawer);
    const record=row(recordId),field=col(fieldId);
    if(!record||!field||!editable(field))return;
    let raw=target.type==="checkbox"?target.checked:target.value;
    if(field.type==="date"&&target.type==="datetime-local")raw=String(raw).replace("T"," ");
    try{
      change(()=>update(record,field,raw),{paint:false});
      refreshRow(record);
    }catch(error){actions.error(error);}
  }
  function commitDrawerAdd(target){
    const [recordId,fieldId]=ids(target.dataset.drawerAdd);
    const record=row(recordId),field=col(fieldId);
    if(!record||!field||!target.value)return;
    const current=valueOf(record,field),list=Array.isArray(current)?[...current]:[];
    list.push(field.type==="link"?Number(target.value):target.value);
    try{
      change(()=>update(record,field,list),{paint:false});
      render(true);
    }catch(error){actions.error(error);}
  }

  function edit(target,initial,selection){
    if(!target||editing)return;
    const [recordId,fieldId]=ids(target.dataset.dbCell),record=row(recordId),field=col(fieldId),value=valueOf(record,field);
    if(!editable(field))return;
    if(field.type==="checkbox"){change(()=>update(record,field,!value));return;}
    if(field.type==="note"){
      actions.form("笔记",select("target","指向已有笔记",[["","清空或新建"],...actions.notes()],value)+input("title","新建笔记名称"),async data=>{
        const title=String(data.get("title")).trim(),next=title?await actions.newNote(title):data.get("target");
        change(()=>update(record,field,next));
      });return;
    }
    if(field.type==="attachment"){
      void actions.attach().then(item=>{if(item)change(()=>update(record,field,[...(value||[]),item]));}).catch(actions.error);
      return;
    }
    if(["single_select","multi_select","person","link"].includes(field.type)){
      const multi=field.type!=="single_select"&&!(field.type==="link"&&field.options.single);
      const entries=field.type==="link"?(related(field)?.records.map(item=>[item.id,item.values[related(field).fields[0].id]||"#"+item.auto])||[]):
        [...new Set([...(field.options.options||[]).map(item=>item.name),...(Array.isArray(value)?value:value?[value]:[])])].map(name=>[name,name]);
      const picker='<label class="db-form-label">选项<select class="field" name="value" '+(multi?'multiple size="5"':"")+'>'+
        (multi?"":option("","清空",value))+entries.map(([id,name])=>option(id,name,Array.isArray(value)?(value.includes(id)?id:null):value)).join("")+'</select></label>';
      actions.form(field.name,picker+(field.type!=="link"?input("new","添加选项（逗号分隔）"):""),async data=>{
        const extra=String(data.get("new")||"").trim();
        let next=multi?[...data.getAll("value"),...extra.split(/[,，]/).map(item=>item.trim()).filter(Boolean)]:extra||data.get("value");
        if(field.type==="link"&&!multi)next=next?[next]:[];
        change(()=>update(record,field,next));
      });return;
    }
    const editor=document.createElement("input");
    editor.className="db-cell-editor";
    editor.setAttribute("aria-label","编辑 "+field.name);
    editor.type=field.type==="date"?(field.options.time?"datetime-local":"date"):"text";
    if(numerics.has(field.type))editor.inputMode="decimal";
    editor.value=initial??(field.type==="date"?String(value||"").replace(" ","T").slice(0,field.options.time?16:10):String(value??""));
    editing={input:editor,record,field,target};
    target.replaceChildren(editor);editor.focus();
    if(initial===undefined&&editor.type==="text")editor.setSelectionRange(...(selection||[editor.value.length,editor.value.length]));
    editor.addEventListener("blur",()=>{if(editing?.input===editor)finish(true,false);});
  }
  function finish(save,focus=true){
    if(!editing)return true;
    const {input,record,field,target}=editing;
    if(save){
      try{change(()=>update(record,field,field.type==="date"?input.value.replace("T"," "):input.value),{paint:false});}
      catch(error){actions.error(error);input.setAttribute("aria-invalid","true");return false;}
    }
    editing=null;
    if(focus)render(true);
    else if(target.isConnected){
      target.innerHTML=valueMarkup(record,field);
      for(const cell of $$("[data-db-cell]",host)){
        const [recordId,fieldId]=ids(cell.dataset.dbCell),current=col(fieldId);
        if(current&&!editable(current))cell.innerHTML=valueMarkup(row(recordId),current);
      }
    }
    return true;
  }

  function fieldEditor(field,index=null){
    const current=sheet(),cfg=settings(),base=field?.options||{},linkFields=current.fields.filter(item=>item.type==="link");
    const set=(types,content)=>'<section data-db-types="'+types+'">'+content+'</section>';
    const typePicker=typeGroups.map(group=>'<optgroup label="'+esc(group.label)+'">'+
      group.types.map(item=>option(item,fieldTypes[item],(field?.type||"text"))).join("")+'</optgroup>').join("");
    actions.form(field?"编辑字段":"添加字段",
      input("name","字段名称",field?.name||"")+
      '<label class="db-form-label">类型<select class="field" name="type">'+typePicker+'</select><small class="db-hint" data-type-hint>'+esc(fieldHints[field?.type||"text"]||"")+'</small></label>'+
      set("single_select multi_select person",input("choices","选项名称（以逗号分隔）",(base.options||[]).map(item=>item.name).join("，")))+
      set("number progress currency formula",select("style","显示格式",[["plain","常规"],["thousands","千分位"],["percent","百分比"]],base.style)+input("precision","小数位数",base.precision??"","number"))+
      set("currency",input("currency","货币符号",base.currency||"¥"))+
      set("date",tick("time","显示时间",base.time))+
      set("rating",input("max","星级上限",base.max||5,"number"))+
      set("formula",input("formula","公式，例如 {单价} * {数量}",base.formula||""))+
      set("link",select("table","关联数据表",[["","选择数据表"],...fieldItems(book.sheets)],base.link_table)+tick("single","只关联一条记录",base.single))+
      set("lookup",select("via","通过关联字段",[["","选择关联"],...fieldItems(linkFields)],base.via)+select("target","引用字段",[],base.target)+
        select("rollup","计算方式",[["list","原值"],["count","计数"],["sum","求和"],["average","平均"],["min","最小"],["max","最大"]],base.rollup))+
      set("auto_number",input("prefix","编号前缀",base.prefix||""))+
      input("description","说明",field?.description||"")+input("default","新记录默认值",base.default||"")+
      tick("nowrap","关闭自动换行",(cfg.nowrap||[]).includes(field?.id)),async data=>{
        const name=String(data.get("name")).trim(),type=String(data.get("type"));
        if(!name||/^(?:_|sqlite_|id$|rowid$|oid$)/i.test(name)||current.fields.some(item=>item!==field&&item.name.toLowerCase()===name.toLowerCase()))throw Error("字段名为空、保留或重复。");
        const opts={...base,default:String(data.get("default"))};
        if(["single_select","multi_select","person"].includes(type)){
          opts.options=[...new Set(String(data.get("choices")).split(/[,，]/).map(item=>item.trim()).filter(Boolean))].map((choice,i)=>
            base.options?.find(item=>item.name===choice)||{id:dbId(),name:choice,color:i%palette.length});
        }
        if(["number","progress","currency","formula"].includes(type)){
          opts.style=data.get("style");
          const precision=data.get("precision");
          delete opts.precision;
          if(precision!==""){
            opts.precision=Number(precision);
            if(!Number.isInteger(opts.precision)||opts.precision<0||opts.precision>10)throw Error("小数位数需在 0 到 10 之间。");
          }
        }
        if(type==="currency")opts.currency=String(data.get("currency"));
        if(type==="date")opts.time=data.has("time");
        if(type==="rating"){
          opts.max=Number(data.get("max"));
          if(!Number.isInteger(opts.max)||opts.max<1||opts.max>10)throw Error("星级上限需在 1 到 10 之间。");
        }
        if(type==="formula")opts.formula=String(data.get("formula")).trim();
        if(type==="link"){
          opts.link_table=Number(data.get("table"));opts.single=data.has("single");
          if(!opts.link_table)throw Error("请选择关联数据表。");
        }
        if(type==="lookup"){
          opts.via=Number(data.get("via"));opts.target=Number(data.get("target"));opts.rollup=data.get("rollup");
          if(!opts.via||!opts.target)throw Error("请选择引用字段。");
        }
        if(type==="auto_number")opts.prefix=String(data.get("prefix"));
        const changed=field&&field.type!==type;
        let converted;
        if(changed&&!calculated.has(type)){
          const failures=[];
          current.records.forEach((record,line)=>{
            try{parseCell({type,options:opts},valueOf(record,field));}catch{failures.push(line+1);}
          });
          if(failures.length){
            const listed=failures.slice(0,5).join("、");
            throw Error("有 "+failures.length+" 条记录无法转换成「"+(fieldTypes[type]||type)+"」：第 "+listed+" 行"+(failures.length>5?" 等":"")+"。请先修改这些值。");
          }
          converted=current.records.map(record=>parseCell({type,options:opts},valueOf(record,field)));
        }
        change(()=>{
          let target=field;
          if(!target){
            target=newField(name,type,opts);
            current.fields.splice(index??current.fields.length,0,target);
          }else if(field.name!==name){
            const previous=field.name;
            for(const item of current.fields.filter(entry=>entry.type==="formula"&&entry.options.formula)){
              const settings=item===field?opts:item.options;
              if(settings.formula)settings.formula=settings.formula.replace(/\{([^{}]+)\}/g,(all,key)=>key.trim()===previous?"{"+name+"}":all);
            }
          }
          Object.assign(target,{name,type,options:opts,description:String(data.get("description"))});
          if(converted)current.records.forEach((record,i)=>record.values[target.id]=converted[i]);
          const nowrap=new Set(cfg.nowrap||[]);
          if(data.has("nowrap"))nowrap.add(target.id);else nowrap.delete(target.id);
          cfg.nowrap=[...nowrap];
        });
      });
    const dialog=$(".dialog"),type=$('[name="type"]',dialog),via=$('[name="via"]',dialog),target=$('[name="target"]',dialog),hint=$("[data-type-hint]",dialog);
    function visible(){
      for(const group of $$("[data-db-types]",dialog))group.hidden=!group.dataset.dbTypes.split(" ").includes(type.value);
      hint.textContent=fieldHints[type.value]||"";
      const relationship=col(via.value),table=relationship&&related(relationship);
      target.innerHTML=options([["","选择字段"],...fieldItems(table?.fields||[])],target.value||base.target);
    }
    type.addEventListener("change",visible);via.addEventListener("change",visible);visible();
  }

  function checkTableName(value,current=null){
    const name=String(value??"").trim();
    if(!name)throw Error("表名不能为空。");
    if(/^(?:_|sqlite_)/i.test(name)||/^(id|rowid|oid)$/i.test(name))throw Error("表名不能以 _ 开头，也不能使用 id、rowid、oid。");
    if(book.sheets.some(item=>item!==current&&item.name.toLowerCase()===name.toLowerCase()))throw Error("已经有同名的表。");
    return name;
  }
  function sheetFromCsv(name,source){
    const records=parseDelimited(source);
    if(!records.length||records[0].every(text=>!text.trim()))throw Error("CSV 缺少表头。");
    if(records.slice(1).some(line=>line.length>records[0].length))throw Error("记录的列数多于表头。");
    const seen=new Set();
    const columns=records[0].map((header,index)=>{
      let text=String(header).trim().replace(/^(?:_|sqlite_|id$|rowid$|oid$)/i,"字段 ");
      if(!text)text="字段 "+(index+1);
      let unique=text,count=1;
      while(seen.has(unique.toLowerCase()))unique=text+" "+(++count);
      seen.add(unique.toLowerCase());
      return newField(unique);
    });
    const created=newSheet(name,columns);
    for(const line of records.slice(1)){
      if(line.every(text=>!text.trim()))continue;
      const record=newRecord(created);
      columns.forEach((field,index)=>{if(line[index]!==undefined)record.values[field.id]=line[index];});
      created.records.push(record);
    }
    return created;
  }
  function newTableDialog(){
    const suggested="表 "+(book.sheets.length+1);
    let source=null,touched=false;
    const radio=(value,title,note,checked)=>'<label class="db-start-option"><input type="radio" name="start" value="'+value+'"'+(checked?" checked":"")+'><span><strong>'+esc(title)+'</strong><small>'+esc(note)+'</small></span></label>';
    actions.form("新建表",
      '<label class="db-form-label">表名<input class="field" name="name" value="'+esc(suggested)+'" required></label>'+
      '<div class="db-start" role="radiogroup" aria-label="起始方式">'+
        radio("blank","空白表","一个「名称」字段，从零开始",true)+
        radio("template","从模板开始","预置字段和 3 行示例数据",false)+
        radio("csv","导入 CSV","用表头生成字段，导入全部记录",false)+'</div>'+
      '<div data-start="template" hidden><label class="db-form-label">模板<select class="field" name="template">'+
        templates.filter(item=>item.id!=="blank").map(item=>option(item.id,item.name,templates[1].id)).join("")+'</select></label><div class="db-template" data-template></div></div>'+
      '<div data-start="csv" hidden><div class="db-file"><button type="button" class="secondary" data-db-file>选择 CSV 文件…</button><span class="db-hint" data-file-name>未选择</span></div>'+
        '<p class="db-hint">第一行必须是表头；记录的列数多于表头时会被拒绝。</p></div>',
      async data=>{
        const mode=data.get("start");
        const name=checkTableName(data.get("name"));
        let created;
        if(mode==="csv"){
          if(source===null)source=await actions.csv();
          if(source===null)throw Error("未选择 CSV 文件。");
          created=sheetFromCsv(name,source);
        }else if(mode==="template"){
          const template=templates.find(item=>item.id===data.get("template"))||templates[1];
          created=buildSheet(name,template);
        }else created=buildSheet(name,templates[0]);
        change(()=>{
          book.sheets.push(created);state.sheet=created.id;state.panel=null;state.detail=null;
          state.selection.clear();state.search="";selected=anchor=state.selected=null;
        });
      },{confirm:"创建表"});
    const dialog=$(".dialog"),nameInput=$('[name="name"]',dialog),preview=$("[data-template]",dialog);
    const templateSelect=$('[name="template"]',dialog),templatePanel=$('[data-start="template"]',dialog),csvPanel=$('[data-start="csv"]',dialog);
    nameInput.addEventListener("input",()=>{touched=true;});
    const chooseTemplate=()=>{
      const template=templates.find(item=>item.id===templateSelect.value)||templates[1];
      preview.innerHTML='<div class="db-chips">'+template.fields.map(item=>'<span class="db-chip-tag">'+esc(item.name)+'<i>'+esc(fieldTypes[item.type||"text"])+'</i></span>').join("")+
        '</div><p class="db-hint">'+template.samples.length+' 行示例记录，可以随时删除。</p>';
      if(!touched)nameInput.value=template.name;
    };
    const sync=()=>{
      const mode=$('[name="start"]:checked',dialog)?.value||"blank";
      templatePanel.hidden=mode!=="template";csvPanel.hidden=mode!=="csv";
      if(mode==="template")chooseTemplate();
      if(mode==="blank"&&!touched)nameInput.value=suggested;
    };
    for(const item of $$('[name="start"]',dialog))item.addEventListener("change",sync);
    templateSelect.addEventListener("change",chooseTemplate);
    $("[data-db-file]",dialog)?.addEventListener("click",async()=>{
      try{
        const text=await actions.csv();
        if(text===null)return;
        source=text;
        $("[data-file-name]",dialog).textContent="已选择 · "+text.split(/\r?\n/).length+" 行";
      }catch(error){actions.error(error);}
    });
    sync();
  }
  function renameTable(current){
    actions.form("重命名表",'<label class="db-form-label">表名<input class="field" name="name" value="'+esc(current.name)+'" required></label>',async data=>{
      const name=checkTableName(data.get("name"),current);
      if(name===current.name)return;
      change(()=>{current.name=name;});
    });
  }

  function dropField(field){
    const current=sheet();
    if(current.fields.length<2)throw Error("至少保留一个字段。");
    if(primary()===field)throw Error("主字段不能删除。");
    actions.form("删除字段",'<p>删除「'+esc(field.name)+'」后，'+current.records.length+' 条记录里的这一列值也会被删除。</p>',async()=>change(()=>{
      current.fields=current.fields.filter(item=>item!==field);
      current.records.forEach(record=>delete record.values[field.id]);
      const cfg=settings();
      for(const key of ["hidden","nowrap","order"])if(cfg[key])cfg[key]=cfg[key].filter(id=>id!==field.id);
      for(const key of ["sorts","groups"])if(cfg[key])cfg[key]=cfg[key].filter(sort=>sort.field!==field.id);
      if(cfg.filter)cfg.filter.conds=(cfg.filter.conds||[]).filter(cond=>cond.field!==field.id);
      if(cfg.widths)delete cfg.widths[field.id];
    }),{confirm:"删除"});
  }
  function addRecord(offset,source){
    const current=sheet();
    let entry;
    change(()=>{
      entry=newRecord(current);
      if(source){
        for(const field of current.fields.filter(item=>editable(item)&&item.type!=="note")){
          if(Object.hasOwn(source.values,field.id))entry.values[field.id]=structuredClone(source.values[field.id]);
        }
      }
      current.records.splice(offset??current.records.length,0,entry);
    });
    const index=rows.findIndex(item=>item.id===entry.id);
    if(index!==-1)choose(index,0);
    else actions.notify("记录已添加，当前筛选条件会隐藏它。");
  }
  function menuAt(items,origin){
    closeMenu();
    menu=document.createElement("div");menu.className="popup db-popup";menu.setAttribute("role","menu");
    menu.innerHTML=items.map(([cmd,label,data])=>ctl(cmd,esc(label),data,"menu-row")).join("");
    host.append(menu);
    const rect=origin.getBoundingClientRect?.()||origin;
    menu.style.left=Math.max(5,Math.min(rect.left,innerWidth-menu.offsetWidth-7))+"px";
    menu.style.top=Math.max(5,rect.bottom+menu.offsetHeight>innerHeight?rect.top-menu.offsetHeight-4:rect.bottom+4)+"px";
    menu.querySelector("button")?.focus();
  }
  function closeMenu(){menu?.remove();menu=null;}
  function rowMenu(record,origin){
    menuAt([["detail","查看详情",record.id],["before","在上方插入",record.id],["after","在下方插入",record.id],
      ["duplicate","创建副本",record.id],["remove","删除记录",record.id]],origin);
  }
  function tableMenu(origin){
    menuAt([["rename-table","重命名表"],["duplicate-table","复制表（含记录）"],["duplicate-empty","复制表（仅结构）"],
      ["move-table","移到左侧","-1"],["move-table","移到右侧","1"],["delete-table","删除表"]],origin);
  }

  function viewSettings(command,preferred){
    const cfg=settings(),current=sheet(),sort=command==="groups"||command==="sorts";
    const prior=sort?cfg[command]||[]:command==="colors"?(cfg.colors||[]).flatMap(rule=>(rule.filter?.conds||[]).map(cond=>({...cond,color:rule.color}))):cfg.filter?.conds||[];
    const lines=[...prior,...Array(Math.max(1,3-prior.length)).fill(null)];
    const title={groups:"分组",sorts:"排序",colors:"填色",filter:"筛选"}[command];
    actions.form(title,(command==="filter"?select("all","匹配条件",[["all","满足全部条件"],["any","满足任意条件"]],cfg.filter?.all===false?"any":"all"):"")+
      lines.map((item,index)=>'<div class="db-condition '+(sort?"sort":"")+'">'+
      select("f"+index,"字段",[["","选择字段"],...fieldItems(current.fields)],item?.field||(!index?preferred:""))+
      (sort?select("d"+index,"顺序",[["up","升序"],["down","降序"]],item?.desc?"down":"up"):
        select("o"+index,"操作符",Object.entries(conditionNames),item?.op||"Contains")+input("v"+index,"条件值",item?.value||""))+
      (command==="colors"?select("c"+index,"颜色",palette.map((_,i)=>[i,"颜色 "+(i+1)]),item?.color??index):"")+'</div>').join(""),
      async data=>change(()=>{
        const list=lines.map((item,i)=>{
          const field=Number(data.get("f"+i));
          if(sort)return {field,desc:data.get("d"+i)==="down"};
          return {...item,field,op:data.get("o"+i),value:String(data.get("v"+i)),...(command==="colors"?{color:Number(data.get("c"+i))}:{})};
        }).filter(item=>item.field);
        if(sort)cfg[command]=[...new Map(list.map(item=>[item.field,item])).values()];
        else if(command==="filter")cfg.filter={all:data.get("all")==="all",conds:list};
        else cfg.colors=list.map(({color,...cond})=>({color,filter:{all:true,conds:[cond]}}));
      },{compute:false}));
  }

  function appendCsv(current,text){
    const records=parseDelimited(text);
    if(!records.length)throw Error("CSV 为空。");
    const header=records[0].map(text=>text.trim().toLowerCase());
    const map=header.map(name=>current.fields.find(field=>field.name.toLowerCase()===name)||null);
    if(map.every(field=>!field))throw Error("CSV 表头与当前字段都不匹配。可以改用「新建表 → 导入 CSV」。");
    const ignored=header.filter((_,index)=>!map[index]).length;
    let added=0;
    change(()=>{
      for(const line of records.slice(1)){
        if(line.every(text=>!text.trim()))continue;
        const record=newRecord(current);
        map.forEach((field,index)=>{
          if(!field||!editable(field))return;
          try{record.values[field.id]=parseCell(field,line[index]??"");}catch{}
        });
        current.records.push(record);added++;
      }
    });
    actions.notify("已导入 "+added+" 条记录"+(ignored?"，忽略 "+ignored+" 列":"")+"。");
  }

  function openDetail(recordId){
    if(!row(recordId))return;
    state.detail=Number(recordId);state.panel="detail";render();
  }

  async function run(command,value,origin){
    if(editing&&!finish(true,false))return;
    const menuRect=menu?.getBoundingClientRect();
    closeMenu();
    const current=sheet(),cfg=settings();
    switch(command){
      case "add":addRecord();break;
      case "before":case "after":case "duplicate":{
        const record=row(value);if(!record)break;
        addRecord(current.records.indexOf(record)+(command==="before"?0:1),command==="duplicate"?record:null);break;
      }
      case "remove":{
        const record=row(value);
        if(record)actions.form("删除记录","<p>删除这条记录？</p>",async()=>change(()=>current.records.splice(current.records.indexOf(record),1)),{confirm:"删除"});
        break;
      }
      case "row-menu":if(row(value))rowMenu(row(value),origin);break;
      case "detail":openDetail(value);break;
      case "detail-prev":case "detail-next":{
        const record=row(state.detail);if(!record)break;
        const list=rows.some(item=>item.id===record.id)?rows:current.records;
        const at=list.findIndex(item=>item.id===record.id);
        const next=list[at+(command==="detail-next"?1:-1)];
        if(next)openDetail(next.id);
        break;
      }
      case "detail-delete":{
        const record=row(state.detail);if(!record)break;
        actions.form("删除记录","<p>删除这条记录？</p>",async()=>{
          change(()=>current.records.splice(current.records.indexOf(record),1));
          state.panel=null;state.detail=null;render();
        },{confirm:"删除"});break;
      }
      case "detail-remove":{
        const [recordId,fieldId,index]=ids(value);
        const record=row(recordId),field=col(fieldId);
        if(!record||!field)break;
        const list=Array.isArray(valueOf(record,field))?[...valueOf(record,field)]:[];
        list.splice(index,1);
        try{change(()=>update(record,field,list),{paint:false});render();}catch(error){actions.error(error);}
        break;
      }
      case "detail-clear":{
        const [recordId,fieldId]=ids(value);
        const record=row(recordId),field=col(fieldId);
        if(record&&field){change(()=>update(record,field,null),{paint:false});refreshRow(record);}
        break;
      }
      case "detail-attach":{
        const [recordId,fieldId]=ids(value);
        const record=row(recordId),field=col(fieldId);
        if(!record||!field)break;
        const item=await actions.attach();
        if(!item)break;
        try{change(()=>update(record,field,[...(valueOf(record,field)||[]),item]),{paint:false});render(true);}
        catch(error){actions.error(error);}
        break;
      }
      case "close-panel":state.panel=null;state.detail=null;render();break;
      case "field-add":fieldEditor(null,current.fields.length);break;
      case "field-insert-left":case "field-insert-right":{
        const index=current.fields.findIndex(field=>field.id===Number(value));
        if(index<0)break;
        fieldEditor(null,index+(command==="field-insert-right"?1:0));break;
      }
      case "field-edit":if(col(value))fieldEditor(col(value));break;
      case "field-hide":{
        const field=col(value);if(!field)break;
        if(primary()===field)throw Error("主字段不能隐藏。");
        const hidden=new Set(cfg.hidden||[]);
        if(hidden.has(field.id))hidden.delete(field.id);
        else{
          if(fields.length<2)throw Error("至少显示一个字段。");
          hidden.add(field.id);
        }
        change(()=>cfg.hidden=[...hidden],{compute:false});break;
      }
      case "drop-field":{
        const field=col(value);if(field)dropField(field);break;
      }
      case "field-menu":{
        const field=col(value);if(!field)break;
        const locked=primary()===field;
        menuAt([["field-edit","编辑字段",value],
          ...(locked?[]:[["field-insert-left","在左侧插入字段",value]]),["field-insert-right","在右侧插入字段",value],
          ["field-left","移到左侧",value],["field-right","移到右侧",value],
          ["filter","按此字段筛选",value],["sorts","按此字段排序",value],["groups","按此字段分组",value],
          ["width","列宽",value],...(locked?[]:[["hide","隐藏字段",value],["drop-field","删除字段",value]])],origin);
        break;
      }
      case "fields":{
        if(state.panel==="fields"){state.panel=null;state.detail=null;}
        else{state.panel="fields";state.detail=null;}
        render();break;
      }
      case "field-left":case "field-right":{
        const field=col(value),index=current.fields.indexOf(field),next=index+(command==="field-left"?-1:1);
        if(index<1||next<1||next>=current.fields.length)break;
        change(()=>{current.fields.splice(index,1);current.fields.splice(next,0,field);},{compute:false});break;
      }
      case "width":
        actions.form("列宽",input("width","像素",cfg.widths?.[value]||145,"number"),async data=>{
          const width=Number(data.get("width"));
          if(width<90||width>620)throw Error("请输入 90 到 620。");
          change(()=>{(cfg.widths??={})[value]=width;},{compute:false});
        });break;
      case "filter":case "colors":case "groups":case "sorts":viewSettings(command,Number(value));break;
      case "height":menuAt(heightLabels.map(([key,label])=>["set-height",label,key]),origin);break;
      case "set-height":change(()=>cfg.row_height=value,{compute:false});break;
      case "fold":change(()=>{
        const folded=new Set(cfg.folded||[]);
        if(folded.has(value))folded.delete(value);else folded.add(value);
        cfg.folded=[...folded];
      },{compute:false});break;
      case "switch-table":
        state.sheet=Number(value);selected=anchor=state.selected=null;state.search="";
        state.selection.clear();state.detail=null;state.panel=null;render();break;
      case "new-table":newTableDialog();break;
      case "table-menu":tableMenu(origin);break;
      case "rename-table":renameTable(current);break;
      case "duplicate-table":case "duplicate-empty":{
        const withRecords=command==="duplicate-table";
        const copy=copySheet(book,current,withRecords,uniqueName(book.sheets,current.name+" 副本"));
        change(()=>{
          const index=book.sheets.indexOf(current);
          book.sheets.splice(index+1,0,copy);state.sheet=copy.id;state.panel=null;state.detail=null;
          state.selection.clear();state.search="";selected=anchor=state.selected=null;
        });break;
      }
      case "delete-table":{
        if(book.sheets.length<2)throw Error("至少保留一张表。");
        actions.form("删除表",'<p>删除「'+esc(current.name)+'」会同时删除 '+current.records.length+' 条记录。可以用撤销恢复。</p>',async()=>{
          change(()=>{
            const index=book.sheets.indexOf(current);
            book.sheets.splice(index,1);
            state.sheet=book.sheets[Math.max(0,index-1)].id;
            state.panel=null;state.detail=null;state.selection.clear();
            selected=anchor=state.selected=null;
          });
        },{confirm:"删除"});break;
      }
      case "move-table":{
        const index=book.sheets.indexOf(current),next=index+Number(value);
        if(next<0||next>=book.sheets.length)break;
        change(()=>{book.sheets.splice(index,1);book.sheets.splice(next,0,current);},{compute:false});break;
      }
      case "clear-conditions":
        state.search="";
        change(()=>{cfg.filter={all:true,conds:[]};cfg.sorts=[];cfg.groups=[];},{compute:false});
        render();break;
      case "clear-search":state.search="";render();break;
      case "more":{
        const items=[["csv-import","导入 CSV 到当前表"]];
        if(!actions.privateLibrary)items.push(["csv","导出 CSV"],["markdown","复制为 Markdown 表格"]);
        if(actions.sql)items.push(["schema","表结构"],["sql","SQL 查询"]);
        menuAt(items,menuRect||origin);break;
      }
      case "undo":case "redo":history(command==="redo");break;
      case "sql":await actions.sql?.(false,current.name);break;
      case "schema":await actions.sql?.(true,current.name);break;
      case "save":actions.save();break;
      case "open-note":if(value)await actions.openNote(value);break;
      case "csv":
        if(actions.privateLibrary)break;
        if(await actions.export(current.name+".csv","\ufeff"+formatDelimited(matrix(current.records,current.fields))))actions.notify("CSV 已导出");break;
      case "markdown":
        if(actions.privateLibrary)break;
        await navigator.clipboard.writeText(formatMarkdownTable(matrix(current.records,current.fields)));actions.notify("已复制 Markdown 表格");break;
      case "csv-import":{
        const source=await actions.csv();
        if(source!==null)appendCsv(current,source);break;
      }
      case "suggest-field":{
        const [name,type,choices]=value.split("|");
        if(current.fields.some(field=>field.name===name))throw Error("已经有「"+name+"」字段。");
        const options=type==="single_select"?{options:(choices||"").split(",").filter(Boolean).map((choice,index)=>({id:dbId(),name:choice,color:index%palette.length}))}:{};
        change(()=>current.fields.push(newField(name,type,options)));break;
      }
      case "batch-none":state.selection.clear();render();break;
      case "batch-delete":{
        const count=current.records.filter(record=>state.selection.has(record.id)).length;
        if(!count)break;
        actions.form("删除记录","<p>删除选中的 "+count+" 条记录？</p>",async()=>{
          change(()=>{current.records=current.records.filter(record=>!state.selection.has(record.id));state.selection.clear();});
        },{confirm:"删除"});break;
      }
      case "batch-duplicate":{
        const chosen=current.records.filter(record=>state.selection.has(record.id));
        if(!chosen.length)break;
        change(()=>{
          for(const record of chosen){
            const copy={...structuredClone(record),id:dbId(),auto:(current.next_auto||1),created:new Date().toISOString(),updated:new Date().toISOString()};
            current.next_auto=(current.next_auto||1)+1;
            current.records.splice(current.records.indexOf(record)+1,0,copy);
          }
          state.selection.clear();
        });break;
      }
      case "batch-clear":{
        change(()=>{
          for(const record of current.records.filter(item=>state.selection.has(item.id))){
            for(const field of current.fields.filter(item=>editable(item)))record.values[field.id]=null;
          }
        });break;
      }
    }
  }

  host.addEventListener("click",event=>{
    const button=event.target.closest("[data-db]");
    if(button){void run(button.dataset.db,button.dataset.value,button).catch(actions.error);return;}
    if(menu)closeMenu();
    if(event.target.closest(".db-drawer"))return;
    const target=event.target.closest("[data-db-cell]");
    if(target&&!event.target.matches("input"))choose(Number(target.dataset.y),Number(target.dataset.x),event.shiftKey);
  });
  host.addEventListener("dblclick",event=>{
    if(event.target.closest(".db-drawer"))return;
    const tableTab=event.target.closest(".db-tab");
    if(tableTab){renameTable(sheet());return;}
    const target=event.target.closest("[data-db-cell]");
    if(!target||event.target.closest("button,input"))return;
    const caret=document.caretRangeFromPoint?.(event.clientX,event.clientY);
    const text=target.querySelector(".db-content");
    let selection;
    if(caret&&text?.contains(caret.startContainer)&&caret.startContainer.nodeType===Node.TEXT_NODE){
      const value=caret.startContainer.data;
      const position=Math.min(value.length-1,caret.startOffset);
      if(/\p{Script=Han}/u.test(value[position]||""))selection=[position,position+1];
      else{
        const match=[...value.matchAll(/[\p{L}\p{N}_]+/gu)].find(word=>position>=word.index&&position<word.index+word[0].length);
        if(match)selection=[match.index,match.index+match[0].length];
      }
    }
    edit(target,undefined,selection);
  });
  host.addEventListener("change",event=>{
    const input=event.target;
    if(input.id==="db-check-all"){
      if(input.checked)rows.forEach(record=>state.selection.add(record.id));
      else rows.forEach(record=>state.selection.delete(record.id));
      render();return;
    }
    if(input.dataset.rowCheck){
      const id=Number(input.dataset.rowCheck);
      if(input.checked)state.selection.add(id);else state.selection.delete(id);
      render();return;
    }
    if(input.dataset.drawer){commitDrawer(input);return;}
    if(input.dataset.drawerAdd){commitDrawerAdd(input);return;}
    if(!input.dataset.dbCheck)return;
    const [recordId,fieldId]=ids(input.dataset.dbCheck);
    change(()=>update(row(recordId),col(fieldId),input.checked));
  });
  function search(event){
    if(event.target.id==="db-search"&&!event.isComposing){
      state.search=event.target.value;selected=anchor=state.selected=null;render();
    }
  }
  host.addEventListener("input",search);host.addEventListener("compositionend",search);
  host.addEventListener("contextmenu",event=>{
    if(event.target.closest(".db-drawer"))return;
    const target=event.target.closest("[data-db-row]");
    if(!target)return;
    event.preventDefault();rowMenu(row(target.dataset.dbRow),{left:event.clientX,top:event.clientY,bottom:event.clientY});
  });
  host.addEventListener("keydown",event=>{
    if(event.isComposing)return;
    const key=event.key.toLowerCase();
    if(event.target.id==="db-search"){
      if(key==="escape"){event.preventDefault();state.search="";render();}
      return;
    }
    if(event.target.closest(".db-drawer")){
      if(key==="escape"){event.preventDefault();state.panel=null;state.detail=null;render();}
      else if(key==="enter"&&event.target.matches('input:not([type="checkbox"]),select')){event.preventDefault();event.target.blur();}
      return;
    }
    if(key==="tab"&&(event.ctrlKey||event.metaKey))return;
    const stop=()=>{event.preventDefault();event.stopPropagation();};
    if(menu&&key==="escape"){stop();closeMenu();return;}
    if(key==="escape"&&state.panel){stop();state.panel=null;state.detail=null;render();return;}
    if(editing){
      if(key==="escape"){stop();finish(false);return;}
      if(key!=="enter"&&key!=="tab")return;
      stop();if(finish(true)&&selected)choose(selected.y+(key==="enter"?1:0),selected.x+(key==="tab"?(event.shiftKey?-1:1):0));
      return;
    }
    const target=event.target.closest("[data-db-cell]");
    if(!target)return;
    if((event.ctrlKey||event.metaKey)&&!event.altKey&&["z","y"].includes(key)){stop();history(key==="y"||event.shiftKey);return;}
    if(!selected)choose(Number(target.dataset.y),Number(target.dataset.x));
    if(!selected)return;
    if(key==="enter"){stop();choose(selected.y+(event.shiftKey?-1:1),selected.x);return;}
    if(key==="f2"){stop();edit(cellAt(selected.y,selected.x));return;}
    const deltas={arrowup:[-1,0],arrowdown:[1,0],arrowleft:[0,-1],arrowright:[0,1],tab:[0,event.shiftKey?-1:1]};
    if(Object.hasOwn(deltas,key)){
      stop();const [dy,dx]=deltas[key],nextX=selected.x+dx;
      if(key==="tab"&&(nextX<0||nextX>=fields.length))choose(selected.y+(event.shiftKey?-1:1),event.shiftKey?fields.length-1:0);
      else choose(selected.y+dy,nextX,event.shiftKey&&key!=="tab");
      return;
    }
    if(key==="delete"||key==="backspace"){
      stop();const {top,bottom,left,right}=range();
      change(()=>rows.slice(top,bottom+1).forEach(record=>fields.slice(left,right+1).filter(editable).forEach(field=>update(record,field,null))));
      return;
    }
    if(!event.ctrlKey&&!event.altKey&&event.key.length===1){stop();edit(cellAt(selected.y,selected.x),event.key);}
  });
  host.addEventListener("copy",event=>{
    if(actions.privateLibrary){event.preventDefault();return;}
    if(editing||!selected||event.target.id==="db-search"||event.target.closest(".db-drawer"))return;
    const {top,bottom,left,right}=range();
    event.preventDefault();event.clipboardData.setData("text/plain",formatDelimited(matrix(rows.slice(top,bottom+1),fields.slice(left,right+1),false),"\t"));
  });
  host.addEventListener("paste",event=>{
    if(editing||event.target.id==="db-search"||event.target.closest(".db-drawer")||!fields.length)return;
    const payload=event.clipboardData.getData("text/plain");
    if(!payload)return;
    event.preventDefault();
    try{
      const chunks=payload.includes("\t")?parseDelimited(payload,"\t"):payload.includes("\n")?parseDelimited(payload):[[payload]];
      const start=selected||{y:rows.length,x:0};
      if(chunks.some(line=>line.length>fields.length-start.x))throw Error("粘贴列数超出可见字段。");
      const parsed=chunks.map(line=>line.map((text,index)=>{
        const field=fields[start.x+index];
        return editable(field)?parseCell(field,text):null;
      }));
      change(()=>parsed.forEach((line,index)=>{
        let record=rows[start.y+index];
        if(!record){record=newRecord(sheet());sheet().records.push(record);}
        line.forEach((value,index)=>{const field=fields[start.x+index];if(editable(field))update(record,field,value);});
      }));
    }catch(error){actions.error(error);}
  });

  host.addEventListener("dragstart",event=>{
    const fieldRowNode=event.target.closest("[data-field-row]");
    if(fieldRowNode&&fieldRowNode.getAttribute("draggable")==="true"){
      draggingField=Number(fieldRowNode.dataset.fieldRow);
      event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("text/plain",String(draggingField));
      fieldRowNode.classList.add("dragging");
      return;
    }
    const handle=event.target.closest("[data-row-drag]");
    if(handle){
      draggingRow=Number(handle.dataset.rowDrag);
      event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("text/plain",String(draggingRow));
      handle.closest("tr")?.classList.add("dragging");
    }
  });
  host.addEventListener("dragover",event=>{
    if(draggingField){
      const target=event.target.closest("[data-field-row]");
      if(target){event.preventDefault();target.classList.add("drop-target");}
    }else if(draggingRow){
      const target=event.target.closest("tr[data-db-row]");
      if(target){event.preventDefault();target.classList.add("drop-target");}
    }
  });
  host.addEventListener("dragleave",event=>{event.target.closest("[data-field-row],tr[data-db-row]")?.classList.remove("drop-target");});
  host.addEventListener("dragend",()=>{
    draggingField=draggingRow=null;
    for(const node of $$(".dragging,.drop-target",host))node.classList.remove("dragging","drop-target");
  });
  host.addEventListener("drop",event=>{
    if(draggingField){
      const target=event.target.closest("[data-field-row]");
      if(target){
        event.preventDefault();
        const current=sheet();
        const from=current.fields.findIndex(field=>field.id===draggingField);
        const to=current.fields.findIndex(field=>field.id===Number(target.dataset.fieldRow));
        if(from>0&&to>0&&from!==to){
          const at=to>from?to-1:to;
          change(()=>{const [moved]=current.fields.splice(from,1);current.fields.splice(at,0,moved);},{compute:false});
        }
      }
    }else if(draggingRow){
      const target=event.target.closest("tr[data-db-row]");
      if(target){
        event.preventDefault();
        if(!reorderable()){actions.error("清除排序、分组和筛选后再拖动排序。");}
        else{
          const current=sheet();
          const from=current.records.findIndex(record=>record.id===draggingRow);
          const to=current.records.findIndex(record=>record.id===Number(target.dataset.dbRow));
          if(from>=0&&to>=0&&from!==to){
            const at=to>from?to-1:to;
            change(()=>{const [moved]=current.records.splice(from,1);current.records.splice(at,0,moved);});
          }
        }
      }
    }
    draggingField=draggingRow=null;
    for(const node of $$(".dragging,.drop-target",host))node.classList.remove("dragging","drop-target");
  });

  state.search=String(state.search||"");
  if(state.panel==="fields"&&!sheet().fields.length)state.panel=null;
  render();
  return {saveState,commit:()=>{const active=document.activeElement;if(active?.dataset?.drawer)active.blur();return finish(true,false);}};
}
