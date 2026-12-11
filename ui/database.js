import {$,$$,esc,icon} from "./common.js";
import {fieldTypes,calculated,numerics,palette,dbId,newField,newView,newSheet,newRecord,parseCell,computedValue,recalculate,displayCell,conditionNames,condition,filteredRecords,parseDelimited,formatDelimited,formatMarkdownTable} from "./database-model.js";

const ctl=(action,label,value="",cls="text-button",title="")=>'<button type="button" class="'+cls+'" data-db="'+action+'" data-value="'+esc(value)+'"'+(title?' aria-label="'+esc(title)+'" title="'+esc(title)+'"':"")+'>'+label+"</button>";
const option=(key,label,selected)=>'<option value="'+esc(key)+'" '+(String(key)===String(selected)?"selected":"")+'>'+esc(label)+'</option>';
const options=(items,selected)=>items.map(([id,label])=>option(id,label,selected)).join("");
const fieldItems=items=>items.map(item=>[item.id,item.name]);
const input=(id,label,value="",type="text")=>'<label class="db-form-label">'+esc(label)+'<input class="field" type="'+type+'" name="'+id+'" value="'+esc(value)+'"></label>';
const select=(id,label,items,selected)=>'<label class="db-form-label">'+esc(label)+'<select class="field" name="'+id+'">'+options(items,selected)+'</select></label>';
const tick=(id,label,checked)=>'<label class="db-tick"><input type="checkbox" name="'+id+'" '+(checked?"checked":"")+'>'+esc(label)+'</label>';
const editable=col=>!calculated.has(col.type);
const ids=value=>value.split(",").map(Number);
const color=index=>palette[Number(index)%palette.length]||palette[0];
const heightLabels=[["short","低"],["medium","中等"],["tall","高"],["extra_tall","超高"],["fit","适应内容"]];

export function mountDatabase(host,draft,actions){
  let book=draft.model;
  const state=draft.db;
  state.sheet??=book.sheets[0].id;
  state.views??={};state.undo??=[];state.redo??=[];state.search??="";
  let menu=null,editing=null,selected=state.selected||null,anchor=selected,rows=[],fields=[],searchOn=false;
  const sheet=()=>book.sheets.find(s=>s.id===state.sheet)||book.sheets[0];
  const view=()=>sheet().views.find(v=>v.id===state.views[sheet().id])||sheet().views[0];
  const col=id=>sheet().fields.find(f=>f.id===Number(id));
  const row=id=>sheet().records.find(r=>r.id===Number(id));
  const related=col=>book.sheets.find(s=>s.id===col.options.link_table);
  const valueOf=(row,col)=>row.values[col.id]??null;
  const computed=(record,col)=>computedValue(book,sheet(),record,col);
  const output=(row,col)=>{
    let value;try{value=computed(row,col);}catch{value=valueOf(row,col);}
    return Array.isArray(value)?JSON.stringify(value):value??"";
  };
  const matrix=(records,columns,header=true)=>[...(header?[columns.map(col=>col.name)]:[]),...records.map(row=>columns.map(col=>output(row,col)))];
  const history=(redo=false)=>{
    const from=redo?state.redo:state.undo,to=redo?state.undo:state.redo;
    if(!from.length)return;
    to.push(JSON.stringify(book));book=JSON.parse(from.pop());finishPaint(false);
  };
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

  function valueMarkup(row,col){
    let value;try{value=computed(row,col);}catch(error){
      if(valueOf(row,col)===null)return '<span class="db-error" title="'+esc(String(error.message||error))+'">#错误</span>';
      value=valueOf(row,col);
    }
    if(col.type==="checkbox")return '<input class="db-check" type="checkbox" data-db-check="'+row.id+","+col.id+'" aria-label="'+esc(col.name)+'" '+(value?"checked":"")+'>';
    if(["single_select","multi_select","person","attachment","link"].includes(col.type)&&value!==null){
      const target=related(col);
      return (Array.isArray(value)?value:[value]).map(item=>{
        const meta=col.options.options?.find(option=>option.name===item);
        const label=col.type==="attachment"?item.name:col.type==="link"?(target?.records.find(r=>r.id===item)?.values[target.fields[0].id]??item):item;
        return '<span class="db-tag" style="--db-tint:'+color(meta?.color)+'">'+esc(label)+'</span>';
      }).join("");
    }
    if(col.type==="progress"&&Number.isFinite(value))return '<span class="db-progress"><progress max="1" value="'+value+'"></progress>'+esc(displayCell(value,col))+'</span>';
    if(col.type==="rating"&&Number.isInteger(value))return '<span class="db-stars">'+esc(displayCell(Math.max(0,value),col))+'</span>';
    if(col.type==="note")return value?ctl("open-note",icon("doc",14)+" "+esc(String(value).split("/").at(-1)),value,"db-note","打开笔记"):'<span class="faint">＋</span>';
    return '<span class="db-content">'+esc(displayCell(value,col))+'</span>';
  }
  function range(){
    if(!selected)return null;
    const start=anchor||selected;
    return {top:Math.min(start.y,selected.y),bottom:Math.max(start.y,selected.y),left:Math.min(start.x,selected.x),right:Math.max(start.x,selected.x)};
  }
  function render(focus=false){
    closeMenu();
    const s=sheet(),v=view(),cfg=v.config;
    const focused=host.contains(document.activeElement)&&document.activeElement?.id==="db-query", caret=focused?document.activeElement.selectionStart:0;
    const scroll=$(".data-wrap",host),left=scroll?.scrollLeft||0,top=scroll?.scrollTop||0;
    rows=filteredRecords(book,s,v,state.search);
    const order=cfg.order||[], rank=f=>order.includes(f.id)?order.indexOf(f.id):order.length+s.fields.indexOf(f);
    fields=s.fields.filter(f=>!(cfg.hidden||[]).includes(f.id)).sort((a,b)=>rank(a)-rank(b));
    const vButton=(action,label,active)=>ctl(action,label,"","text-button"+(active?" on":""));
    const folded=cfg.folded||[], groups=cfg.groups||[], lastKeys=[];
    const checked=range(), groupSpan=fields.length+2;
    const rowMarkup=(record,y)=>{
      const headers=[], keys=groups.filter(group=>col(group.field)).map(group=>{
        const f=col(group.field);
        try{return displayCell(computed(record,f),f)||"空白";}catch{return displayCell(valueOf(record,f),f)||"空白";}
      });
      let different=false;
      for(const [level,label] of keys.entries()){
        const key=JSON.stringify(keys.slice(0,level+1));
        if(different||lastKeys[level]!==label){
          different=true;lastKeys[level]=label;
          headers.push('<tr class="db-group"><td colspan="'+groupSpan+'">'+ctl("fold",(folded.includes(key)?"▸ ":"▾ ")+esc(label),key,"db-group-button")+"</td></tr>");
        }
        if(folded.includes(key))return headers.join("");
      }
      const tint=(cfg.colors||[]).find(rule=>{
        const conds=rule.filter?.conds||[];
        const match=cond=>condition(record.values[cond.field],cond);
        return conds.length&&(rule.filter.all===false?conds.some(match):conds.every(match));
      });
      const columns=fields.map((f,x)=>{
        const active=selected?selected.y===y&&selected.x===x:!y&&!x;
        const marked=checked&&y>=checked.top&&y<=checked.bottom&&x>=checked.left&&x<=checked.right;
        const width=Math.max(90,Math.min(620,Number(cfg.widths?.[f.id])||145));
        return '<td role="gridcell" data-db-cell="'+record.id+','+f.id+'" data-y="'+y+'" data-x="'+x+'" tabindex="'+(active?0:-1)+'" style="width:'+width+'px;min-width:'+width+'px" class="'+
        (marked?"selected ":"")+(active&&selected?"db-active ":"")+((cfg.nowrap||[]).includes(f.id)?"nowrap":"")+'">'+valueMarkup(record,f)+'</td>';
      }).join("");
      return headers.join("")+'<tr class="db-record" data-db-row="'+record.id+'"'+(tint?' style="--db-tint:'+color(tint.color)+'"':"")+'><td class="db-row-head">'+
        ctl("row-menu",icon("more",14),record.id,"icon","记录操作")+ctl("detail",String(y+1),record.id,"db-row-index","查看详情")+'</td>'+columns+'<td></td></tr>';
    };
    host.innerHTML=(book.sheets.length>1?'<div class="db-sheets" aria-label="数据表">'+book.sheets.map(item=>ctl("switch-table",esc(item.name),item.id,"text-button "+(item.id===s.id?"on":""))).join("")+ctl("new-table","＋","","icon","添加数据表")+'</div>':"")+
      (s.views.length>1||v.type!=="grid"?'<div class="db-views" aria-label="视图">'+s.views.map(item=>ctl("switch-view",icon("grid",14)+" "+esc(item.name),item.id,"text-button "+(item.id===v.id?"on":""))).join("")+ctl("new-view","＋","","icon","添加视图")+
      (v.type!=="grid"?'<span class="muted">以表格查看此视图</span>':"")+'</div>':"")+
      '<div class="db-tools">'+ctl("add",icon("plus",15)+" 添加记录","","text-button")+
      ctl("undo",icon("undo",16),"","icon push "+(state.undo.length?"":"dim"),"撤销")+
      ctl("redo",icon("undo",16),"","icon db-redo "+(state.redo.length?"":"dim"),"重做")+
      ctl("fields","字段配置","","text-button")+vButton("filter","筛选"+(cfg.filter?.conds?.length?" "+cfg.filter.conds.length:""),cfg.filter?.conds?.length)+
      vButton("groups","分组",groups.length)+vButton("sorts","排序",cfg.sorts?.length)+vButton("height","行高",cfg.row_height&&cfg.row_height!=="short")+
      vButton("colors","填色",cfg.colors?.length)+ctl("search",icon("search",16),"","icon","搜索记录")+
      (actions.sql?ctl("schema","表结构","","text-button")+ctl("sql","SQL","","text-button","打开 SQL 控制台"):"")+ctl("more",icon("more"),"","icon","数据库更多操作")+'</div>'+
      (searchOn?'<div class="filter-bar"><input id="db-query" class="field" aria-label="搜索记录" placeholder="搜索记录" value="'+esc(state.search)+'">'+ctl("clear-search","清除")+'</div>':"")+
      '<div class="data-wrap db-grid-wrap"><table class="data db-grid db-height-'+(heightLabels.some(([key])=>key===cfg.row_height)?cfg.row_height:"short")+'" role="grid" aria-label="'+esc(s.name)+'"><thead><tr><th>#</th>'+
      fields.map(f=>'<th>'+ctl("field-menu",'<span class="db-type">'+esc(fieldTypes[f.type]||"文本")+'</span>'+esc(f.name)+' <span class="faint">⌄</span>',f.id,"db-column-title","字段 "+f.name)+'</th>').join("")+
      '<th>'+ctl("field-add","＋","","icon","添加字段")+'</th></tr></thead><tbody>'+
      (rows.length?rows.map(rowMarkup).join(""):'<tr><td colspan="'+groupSpan+'" class="db-empty">'+(s.records.length?"无匹配记录":"暂无记录")+'</td></tr>')+
      '<tr><td colspan="'+groupSpan+'">'+ctl("add","＋ 添加记录","","db-row-add","在末尾添加记录")+'</td></tr></tbody></table></div>'+
      '<footer class="db-status"><span>'+rows.length+(rows.length!==s.records.length?" / "+s.records.length:"")+' 条记录</span>'+
      ctl("save","", "","text-button db-save-status")+'</footer>';
    $(".data-wrap",host).scrollTo(left,top);
    saveState();
    if(focused){
      const search=$("#db-query",host);search?.focus({preventScroll:true});search?.setSelectionRange(caret,caret);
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
      const [y,x]=[Number(cell.dataset.y),Number(cell.dataset.x)];const active=selected.y===y&&selected.x===x;
      cell.classList.toggle("db-active",active);
      cell.classList.toggle("selected",y>=highlight.top&&y<=highlight.bottom&&x>=highlight.left&&x<=highlight.right);
      cell.tabIndex=active?0:-1;
    }
    const cell=cellAt(selected.y,selected.x);
    cell?.focus({preventScroll:true});cell?.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  function update(row,col,raw){
    const value=parseCell(col,raw);
    if(JSON.stringify(value)===JSON.stringify(valueOf(row,col)))return;
    row.values[col.id]=value;row.updated=new Date().toISOString();
    if(["single_select","multi_select","person"].includes(col.type)){
      const entries=col.options.options??=[];
      for(const name of Array.isArray(value)?value:[value]){
        if(name&&!entries.some(entry=>entry.name===name))entries.push({id:dbId(),name,color:entries.length%palette.length});
      }
    }
  }
  function edit(target,initial,selection){
    if(!target||editing)return;
    const [r,c]=ids(target.dataset.dbCell),record=row(r),column=col(c),value=valueOf(record,column);
    if(!editable(column))return;
    if(column.type==="checkbox"){change(()=>update(record,column,!value));return;}
    if(column.type==="note"){
      actions.form("笔记",select("target","指向已有笔记",[["","清空或新建"],...actions.notes()],value)+input("title","新建笔记名称"),async data=>{
        const title=String(data.get("title")).trim(),next=title?await actions.newNote(title):data.get("target");
        change(()=>update(record,column,next));
      });return;
    }
    if(column.type==="attachment"){
      void actions.attach().then(item=>{if(item)change(()=>update(record,column,[...(value||[]),item]));}).catch(actions.error);
      return;
    }
    if(["single_select","multi_select","person","link"].includes(column.type)){
      const multi=column.type!=="single_select"&&!(column.type==="link"&&column.options.single);
      const entries=column.type==="link"?(related(column)?.records.map(item=>[item.id,item.values[related(column).fields[0].id]||"#"+item.auto])||[]):
        [...new Set([...(column.options.options||[]).map(item=>item.name),...(Array.isArray(value)?value:value?[value]:[])])].map(name=>[name,name]);
      const selection='<label class="db-form-label">选项<select class="field" name="value" '+(multi?'multiple size="5"':"")+'>'+
        (multi?"":option("","清空",value))+entries.map(([id,name])=>option(id,name,Array.isArray(value)?(value.includes(id)?id:null):value)).join("")+'</select></label>';
      actions.form(column.name,selection+(column.type!=="link"?input("new","添加选项（逗号分隔）"):""),async data=>{
        const extra=String(data.get("new")||"").trim();
        let next=multi?[...data.getAll("value"),...extra.split(/[,，]/).map(s=>s.trim()).filter(Boolean)]:extra||data.get("value");
        if(column.type==="link"&&!multi)next=next?[next]:[];
        const parsed=parseCell(column,next);
        change(()=>update(record,column,parsed));
      });return;
    }
    const field=document.createElement("input");
    field.className="db-cell-editor";
    field.setAttribute("aria-label","编辑 "+column.name);
    field.type=column.type==="date"?(column.options.time?"datetime-local":"date"):"text";
    if(numerics.has(column.type))field.inputMode="decimal";
    field.value=initial??(column.type==="date"?String(value||"").replace(" ","T").slice(0,column.options.time?16:10):String(value??""));
    editing={input:field,record,column,target};
    target.replaceChildren(field);field.focus();
    if(initial===undefined&&field.type==="text")field.setSelectionRange(...(selection||[field.value.length,field.value.length]));
    field.addEventListener("blur",()=>{if(editing?.input===field)finish(true,false);});
  }
  function finish(save,focus=true){
    if(!editing)return true;
    const {input,record,column,target}=editing;
    if(save){
      try{const value=parseCell(column,column.type==="date"?input.value.replace("T"," "):input.value);change(()=>update(record,column,value),{paint:false});}
      catch(error){actions.error(error);input.setAttribute("aria-invalid","true");return false;}
    }
    editing=null;
    if(focus)render(true);
    else if(target.isConnected){
      target.innerHTML=valueMarkup(record,column);
      for(const cell of $$("[data-db-cell]",host)){
        const [r,c]=ids(cell.dataset.dbCell),field=col(c);
        if(field&&!editable(field))cell.innerHTML=valueMarkup(row(r),field);
      }
    }
    return true;
  }

  function fieldEditor(field){
    const s=sheet(),v=view(),base=field?.options||{},linkFields=s.fields.filter(f=>f.type==="link");
    const set=(types,content)=>'<section data-db-types="'+types+'">'+content+'</section>';
    actions.form(field?"修改字段/列":"添加字段",
      input("name","字段名称",field?.name||"")+select("type","类型",Object.entries(fieldTypes),field?.type||"text")+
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
      tick("nowrap","关闭自动换行",(v.config.nowrap||[]).includes(field?.id)),async data=>{
        const name=String(data.get("name")).trim(),type=String(data.get("type"));
        if(!name||/^(?:_|sqlite_|id$|rowid$|oid$)/i.test(name)||s.fields.some(f=>f!==field&&f.name.toLowerCase()===name.toLowerCase()))throw Error("字段名为空、保留或重复。");
        const opts={...base,default:String(data.get("default"))};
        if(["single_select","multi_select","person"].includes(type)){
          opts.options=[...new Set(String(data.get("choices")).split(/[,，]/).map(item=>item.trim()).filter(Boolean))].map((name,i)=>
            base.options?.find(item=>item.name===name)||{id:dbId(),name,color:i%palette.length});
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
          try{converted=s.records.map(record=>parseCell({type,options:opts},valueOf(record,field)));}
          catch{throw Error("存在无法转换的值。请先修改原值后重试。");}
        }
        change(()=>{
          const target=field||newField(name,type,opts);
          if(!field)s.fields.push(target);
          if(field&&field.name!==name){
            const previous=field.name;
            for(const col of s.fields.filter(col=>col.type==="formula"&&col.options.formula)){
              const settings=col===field?opts:col.options;
              if(settings.formula)settings.formula=settings.formula.replace(/\{([^{}]+)\}/g,(all,key)=>key.trim()===previous?"{"+name+"}":all);
            }
          }
          Object.assign(target,{name,type,options:opts,description:String(data.get("description"))});
          if(converted)s.records.forEach((record,i)=>record.values[target.id]=converted[i]);
          const nowrap=new Set(v.config.nowrap||[]);
          if(data.has("nowrap"))nowrap.add(target.id);else nowrap.delete(target.id);
          v.config.nowrap=[...nowrap];
        });
      });
    const dialog=$(".dialog"),type=$('[name="type"]',dialog),via=$('[name="via"]',dialog),target=$('[name="target"]',dialog);
    function visible(){
      for(const group of $$("[data-db-types]",dialog))group.hidden=!group.dataset.dbTypes.split(" ").includes(type.value);
      const relationship=col(via.value),table=relationship&&related(relationship);
      target.innerHTML=options([["","选择字段"],...fieldItems(table?.fields||[])],target.value||base.target);
    }
    type.addEventListener("change",visible);via.addEventListener("change",visible);visible();
  }

  function rowDetails(record){
    const columns=sheet().fields;
    actions.form("记录详情",columns.map(col=>{
      const value=valueOf(record,col);
      if(!editable(col))return '<p>'+esc(col.name)+' · '+esc(displayCell(value,col))+'</p>';
      if(col.type==="checkbox")return tick(col.id,col.name,value);
      return input(col.id,col.name,Array.isArray(value)?JSON.stringify(value):value??"");
    }).join(""),async data=>{
      const cells=columns.filter(editable).map(col=>[col,parseCell(col,col.type==="checkbox"?data.has(String(col.id)):data.get(String(col.id)))]);
      change(()=>cells.forEach(([col,value])=>update(record,col,value)));
    });
  }

  function viewSettings(command,preferred){
    const cfg=view().config,s=sheet(),sort=command==="groups"||command==="sorts";
    const prior=sort?cfg[command]||[]:command==="colors"?(cfg.colors||[]).flatMap(rule=>rule.filter.conds.map(cond=>({...cond,color:rule.color}))):cfg.filter?.conds||[];
    const lines=[...prior,...Array(Math.max(1,3-prior.length)).fill(null)];
    const title={groups:"分组",sorts:"排序",colors:"填色",filter:"筛选"}[command];
    actions.form(title,(command==="filter"?select("all","匹配条件",[["all","满足全部条件"],["any","满足任意条件"]],cfg.filter?.all===false?"any":"all"):"")+
      lines.map((item,index)=>'<div class="db-condition '+(sort?"sort":"")+'">'+
      select("f"+index,"字段",[["","选择字段"],...fieldItems(s.fields)],item?.field||(!index?preferred:""))+
      (sort?select("d"+index,"顺序",[["up","升序"],["down","降序"]],item?.desc?"down":"up"):
        select("o"+index,"操作符",Object.entries(conditionNames),item?.op||"Contains")+input("v"+index,"条件值",item?.value||""))+
      (command==="colors"?select("c"+index,"颜色",palette.map((_,index)=>[index,"颜色 "+(index+1)]),item?.color??index):"")+'</div>').join(""),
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

  function addRecord(offset,source){
    const s=sheet();
    let entry;
    change(()=>{
      entry=newRecord(s);
      if(source){
        for(const col of s.fields.filter(col=>editable(col)&&col.type!=="note")){
          if(Object.hasOwn(source.values,col.id))entry.values[col.id]=structuredClone(source.values[col.id]);
        }
      }
      s.records.splice(offset??s.records.length,0,entry);
    });
    const index=rows.findIndex(row=>row.id===entry.id);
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
  function configFields(){
    const s=sheet(),cfg=view().config;
    actions.form("字段配置",s.fields.map(col=>tick(col.id,col.name,!(cfg.hidden||[]).includes(col.id))).join(""),async data=>{
      const hidden=s.fields.filter(col=>!data.has(String(col.id))).map(col=>col.id);
      if(hidden.length===s.fields.length)throw Error("至少显示一个字段。");
      change(()=>cfg.hidden=hidden,{compute:false});
    });
  }

  async function run(command,value,origin){
    if(editing&&!finish(true,false))return;
    const menuRect=menu?.getBoundingClientRect();
    closeMenu();
    const s=sheet(),cfg=view().config;
    switch(command){
      case "add":addRecord();break;
      case "before":case "after":case "duplicate":{
        const record=row(value);if(!record)break;
        addRecord(s.records.indexOf(record)+(command==="before"?0:1),command==="duplicate"?record:null);break;
      }
      case "remove":{
        const record=row(value);
        if(record)actions.form("删除记录","<p>删除这条记录？</p>",async()=>change(()=>s.records.splice(s.records.indexOf(record),1)),{confirm:"删除"});
        break;
      }
      case "row-menu":if(row(value))rowMenu(row(value),origin);break;
      case "detail":if(row(value))rowDetails(row(value));break;
      case "field-add":fieldEditor();break;
      case "fields":configFields();break;
      case "field-menu":menuAt([["field-edit","修改字段/列",value],["filter","按此字段筛选",value],["sorts","按此字段排序",value],
        ["groups","按此字段分组",value],["width","列宽",value],["hide","隐藏字段/列",value],["drop-column","删除字段",value]],origin);break;
      case "field-edit":if(col(value))fieldEditor(col(value));break;
      case "hide":
        if(fields.length<2)throw Error("至少显示一个字段。");
        change(()=>cfg.hidden=[...(cfg.hidden||[]),Number(value)],{compute:false});break;
      case "drop-column":{
        const field=col(value);
        if(s.fields.length<2)throw Error("至少保留一个字段。");
        actions.form("删除字段","<p>"+esc(field.name)+" 的所有值将被删除。</p>",async()=>change(()=>{
          s.fields=s.fields.filter(f=>f!==field);
          s.records.forEach(row=>delete row.values[field.id]);
          s.views.forEach(({config})=>{
            for(const key of ["hidden","nowrap","order"])if(config[key])config[key]=config[key].filter(id=>id!==field.id);
            for(const key of ["sorts","groups"])if(config[key])config[key]=config[key].filter(sort=>sort.field!==field.id);
            if(config.filter)config.filter.conds=config.filter.conds.filter(cond=>cond.field!==field.id);
          });
        }),{confirm:"删除"});break;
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
      case "switch-table":state.sheet=Number(value);selected=anchor=state.selected=null;state.search="";render();break;
      case "switch-view":state.views[s.id]=Number(value);selected=anchor=state.selected=null;render();break;
      case "new-table":case "new-view":{
        const isTable=command==="new-table",items=isTable?book.sheets:s.views;
        actions.form(isTable?"新建数据表":"新建视图",input("name","名称"),async data=>{
          const name=String(data.get("name")).trim();
          if(!name||isTable&&/^(?:_|sqlite_)/i.test(name)||items.some(item=>item.name.toLowerCase()===name.toLowerCase()))throw Error("名称为空、保留或重复。");
          change(()=>{
            if(isTable){const created=newSheet(name);book.sheets.push(created);state.sheet=created.id;}
            else{const created=newView(name);s.views.push(created);state.views[s.id]=created.id;}
            selected=anchor=state.selected=null;
          });
        });break;
      }
      case "search":searchOn=!searchOn;if(!searchOn)state.search="";render();$("#db-query",host)?.focus();break;
      case "clear-search":searchOn=false;state.search="";render();break;
      case "more":menuAt([["new-table","添加数据表"],["new-view","添加视图"],["csv-import","导入 CSV"],
        ...(actions.privateLibrary?[]:[["csv","导出 CSV"],["markdown","复制为 Markdown 表格"]])],menuRect||origin);break;
      case "undo":case "redo":history(command==="redo");break;
      case "sql":await actions.sql?.(false,s.name);break;
      case "schema":await actions.sql?.(true,s.name);break;
      case "save":actions.save();break;
      case "open-note":await actions.openNote(value);break;
      case "csv":
        if(actions.privateLibrary)break;
        if(await actions.export(s.name+".csv","\ufeff"+formatDelimited(matrix(s.records,s.fields))))actions.notify("CSV 已导出");break;
      case "markdown":
        if(actions.privateLibrary)break;
        await navigator.clipboard.writeText(formatMarkdownTable(matrix(s.records,s.fields)));actions.notify("已复制 Markdown 表格");break;
      case "csv-import":{
        const source=await actions.csv();
        if(source===null)break;
        const records=parseDelimited(source);
        if(!records.length||records[0].every(text=>!text.trim()))throw Error("CSV 缺少表头。");
        if(records.slice(1).some(line=>line.length>records[0].length))throw Error("记录列数超过表头。");
        const seen=new Set();
        const columns=records[0].map((name,i)=>{
          let text=String(name).trim().replace(/^(?:_|sqlite_|id$|rowid$|oid$)/i,"字段 ");
          if(!text)text="字段 "+(i+1);
          let unique=text,n=1;
          while(seen.has(unique.toLowerCase()))unique=text+" "+(++n);
          seen.add(unique.toLowerCase());return newField(unique);
        });
        const label=String(s.name)+" · CSV";let name=label,i=1;
        while(book.sheets.some(s=>s.name===name))name=label+" "+(++i);
        const imported=newSheet(name,columns);
        for(const cells of records.slice(1)){
          const row=newRecord(imported);columns.forEach((field,index)=>row.values[field.id]=cells[index]??null);imported.records.push(row);
        }
        change(()=>{book.sheets.push(imported);state.sheet=imported.id;state.search="";selected=anchor=state.selected=null;});
        break;
      }
    }
  }

  host.addEventListener("click",event=>{
    const button=event.target.closest("[data-db]");
    if(button){void run(button.dataset.db,button.dataset.value,button).catch(actions.error);return;}
    if(menu)closeMenu();
    const target=event.target.closest("[data-db-cell]");
    if(target&&!event.target.matches("input"))choose(Number(target.dataset.y),Number(target.dataset.x),event.shiftKey);
  });
  host.addEventListener("dblclick",event=>{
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
    if(!input.dataset.dbCheck)return;
    const [r,c]=ids(input.dataset.dbCheck);
    change(()=>update(row(r),col(c),input.checked));
  });
  function search(event){
    if(event.target.id==="db-query"&&!event.isComposing){
      state.search=event.target.value;selected=anchor=state.selected=null;render();
    }
  }
  host.addEventListener("input",search);host.addEventListener("compositionend",search);
  host.addEventListener("contextmenu",event=>{
    const target=event.target.closest("[data-db-row]");
    if(!target)return;
    event.preventDefault();rowMenu(row(target.dataset.dbRow),{left:event.clientX,top:event.clientY,bottom:event.clientY});
  });
  host.addEventListener("keydown",event=>{
    if(event.isComposing)return;
    const key=event.key.toLowerCase();
    if(key==="tab"&&(event.ctrlKey||event.metaKey))return;
    const stop=()=>{event.preventDefault();event.stopPropagation();};
    if(menu&&key==="escape"){stop();closeMenu();return;}
    if(event.target.id==="db-query"){
      if(key==="escape"){stop();searchOn=false;state.search="";render();}
      return;
    }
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
      change(()=>rows.slice(top,bottom+1).forEach(row=>fields.slice(left,right+1).filter(editable).forEach(col=>update(row,col,null))));
      return;
    }
    if(!event.ctrlKey&&!event.altKey&&event.key.length===1){stop();edit(cellAt(selected.y,selected.x),event.key);}
  });
  host.addEventListener("copy",event=>{
    if(actions.privateLibrary){event.preventDefault();return;}
    if(editing||!selected||event.target.id==="db-query")return;
    const {top,bottom,left,right}=range();
    event.preventDefault();event.clipboardData.setData("text/plain",formatDelimited(matrix(rows.slice(top,bottom+1),fields.slice(left,right+1),false),"\t"));
  });
  host.addEventListener("paste",event=>{
    if(editing||event.target.id==="db-query"||!fields.length)return;
    const payload=event.clipboardData.getData("text/plain");
    if(!payload)return;
    event.preventDefault();
    try{
      const chunks=payload.includes("\t")?parseDelimited(payload,"\t"):payload.includes("\n")?parseDelimited(payload):[[payload]];
      const start=selected||{y:rows.length,x:0};
      if(chunks.some(line=>line.length>fields.length-start.x))throw Error("粘贴列数超出可见字段。");
      const parsed=chunks.map(line=>line.map((text,index)=>{
        const col=fields[start.x+index];
        return editable(col)?parseCell(col,text):null;
      }));
      change(()=>parsed.forEach((line,index)=>{
        let record=rows[start.y+index];
        if(!record){record=newRecord(sheet());sheet().records.push(record);}
        line.forEach((value,index)=>{const col=fields[start.x+index];if(editable(col))update(record,col,value);});
      }));
    }catch(error){actions.error(error);}
  });

  searchOn=Boolean(state.search);
  render();
  return {saveState,commit:()=>finish(true,false)};
}

