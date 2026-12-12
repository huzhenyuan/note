export const fieldTypes={
  text:"文本",number:"数字",single_select:"单选",multi_select:"多选",person:"人员",date:"日期",checkbox:"复选框",attachment:"附件",
  url:"超链接",email:"Email",phone:"电话号码",location:"地理位置",barcode:"条码",progress:"进度",currency:"货币",rating:"评分",
  formula:"公式",link:"关联",lookup:"查找引用",note:"笔记",auto_number:"自动编号",created_time:"创建时间",modified_time:"最后更新时间"
};
export const calculated=new Set(["formula","lookup","auto_number","created_time","modified_time"]);
export const numerics=new Set(["number","progress","currency","rating"]);
const arrays=new Set(["multi_select","person","link","attachment"]);
export const palette=["#edf0e6","#e4edfc","#dff3e5","#fef0d4","#fce4e8","#ede3f7","#f7e5d6","#e1f2f4","#e6e7f1","#eaeae8"];

export function dbId(){
  const values=crypto.getRandomValues(new Uint32Array(2));
  return 1+(values[0]&0x1ffff)*2**32+values[1];
}
export function newField(name,type="text",options={}){
  return {id:dbId(),name,type,options,description:""};
}
export function newSheet(name,fields=[newField("标题")]){
  return {id:dbId(),name,fields,records:[],config:{},next_auto:1};
}
export function newRecord(sheet){
  const now=new Date().toISOString();
  const auto=sheet.records.reduce((max,row)=>Math.max(max,(row.auto||0)+1),Math.max(sheet.next_auto||1,1));
  sheet.next_auto=auto+1;
  const record={id:dbId(),auto,created:now,updated:now,values:{}};
  for(const field of sheet.fields){
    if(!field.options?.default||calculated.has(field.type))continue;
    try{record.values[field.id]=parseCell(field,field.options.default);}catch{}
  }
  return record;
}

export function normalizeBook(raw){
  if(Array.isArray(raw?.sheets)&&raw.sheets.length){
    for(const sheet of raw.sheets){
      for(const field of sheet.fields)field.options??={};
      if(sheet.views?.length){
        if(!sheet.config||!Object.keys(sheet.config).length)sheet.config=sheet.views[0].config||{};
        delete sheet.views;
      }
      sheet.config??={};
    }
    return raw;
  }
  if(!Array.isArray(raw?.fields)||!Array.isArray(raw?.rows))throw Error("无法读取数据库结构。");
  const fields=raw.fields.map(name=>{
    if(name==="状态")return newField(name,"single_select",{options:["未开始","在读","已读完"].map((name,color)=>({id:dbId(),name,color}))});
    if(name==="评分")return newField(name,"rating");
    return newField(name);
  });
  const sheet=newSheet("数据表",fields);
  for(const row of raw.rows){
    const record=newRecord(sheet);
    fields.forEach((field,col)=>{
      try{record.values[field.id]=parseCell(field,row[col]);}
      catch{record.values[field.id]=row[col]??null;}
    });
    sheet.records.push(record);
  }
  return {sheets:[sheet]};
}

export function parseCell(field,raw){
  const type=field.type;
  if(raw===null||raw===undefined||raw==="")return null;
  if(type==="checkbox"){
    if(typeof raw==="boolean")return raw;
    if(/^(1|true|yes|是|已勾选|✓)$/i.test(String(raw).trim()))return true;
    if(/^(0|false|no|否|未勾选)$/i.test(String(raw).trim()))return false;
    throw Error("请输入有效的复选框值。");
  }
  if(numerics.has(type)){
    const string=String(raw).trim().replace(/[,\s¥￥$€]/g,"");
    const value=type==="rating"&&/^★+$/.test(string)?string.length:string.endsWith("%")?Number(string.slice(0,-1))/100:Number(string);
    if(!string||!Number.isFinite(value))throw Error("请输入有效数字。");
    if(type==="rating"&&(!Number.isInteger(value)||value<0||value>(field.options.max||5)))throw Error("评分需为允许范围内的整数。");
    if(type==="progress"&&(value<0||value>1))throw Error("进度应在 0% 到 100% 之间。");
    return value;
  }
  if(arrays.has(type)){
    const source=Array.isArray(raw)?raw:(/^\s*\[/.test(String(raw))?JSON.parse(raw):String(raw).split(/[,，]/).map(s=>s.trim()).filter(Boolean));
    if(!Array.isArray(source))throw Error("请输入多个值。");
    if(type==="link"){
      const ids=source.map(Number);
      if(ids.some(id=>!Number.isSafeInteger(id)||id<1))throw Error("关联需要有效记录。");
      return field.options.single?ids.slice(0,1):[...new Set(ids)];
    }
    if(type==="attachment"){
      if(source.some(file=>!file?.path||!file?.name))throw Error("附件需要文件路径和名称。");
      return source;
    }
    return [...new Set(source.map(String).filter(Boolean))];
  }
  const text=String(raw);
  if(type==="date"&&!/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(text))throw Error("日期格式应为 YYYY-MM-DD，可附加时间。");
  if(type==="email"&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text))throw Error("请输入有效的邮箱地址。");
  if(type==="url"&&!/^(?:https?:|mailto:|ftp:)/i.test(text))throw Error("请输入包含协议的链接。");
  if(type==="single_select")return text.trim();
  return text;
}

const tokenPattern=/\s*(?:\{([^{}]+)\}|("(?:[^"\\]|\\.)*")|(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)|([A-Z_][A-Z_0-9]*)|(>=|<=|!=|==|<>|[+\-*/%^&(),=><]))/iy;
const binaryOps={
  "=":[1,(a,b)=>a===b],"==":[1,(a,b)=>a===b],"!=":[1,(a,b)=>a!==b],"<>":[1,(a,b)=>a!==b],
  "<":[1,(a,b)=>a<b],">":[1,(a,b)=>a>b],"<=":[1,(a,b)=>a<=b],">=":[1,(a,b)=>a>=b],
  "&":[2,(a,b)=>String(a??"")+String(b??"")],
  "+":[3,(a,b)=>Number(a??0)+Number(b??0)],"-":[3,(a,b)=>Number(a??0)-Number(b??0)],
  "*":[4,(a,b)=>Number(a??0)*Number(b??0)],"/":[4,(a,b)=>Number(a??0)/Number(b??0)],"%":[4,(a,b)=>Number(a??0)%Number(b??0)],
  "^":[5,(a,b)=>Number(a??0)**Number(b??0)]
};
const numbers=args=>args.flat().filter(value=>value!==null&&value!==""&&Number.isFinite(Number(value))).map(Number);
const funcs={
  SUM:args=>numbers(args).reduce((a,b)=>a+b,0),
  AVERAGE:args=>{const ns=numbers(args);return ns.reduce((a,b)=>a+b,0)/ns.length;},
  AVG:args=>funcs.AVERAGE(args),
  MIN:args=>Math.min(...numbers(args)),MAX:args=>Math.max(...numbers(args)),
  COUNT:args=>numbers(args).length,COUNTA:args=>args.flat().filter(item=>item!==null&&item!=="").length,
  ROUND:([value,digits=0])=>Math.round(Number(value)*10**Number(digits))/10**Number(digits),
  ABS:([value])=>Math.abs(Number(value)),LEN:([value])=>String(value??"").length,
  CONCAT:args=>args.flat().map(item=>String(item??"")).join(""),
  AND:args=>args.every(Boolean),OR:args=>args.some(Boolean),NOT:([arg])=>!arg,
  IF:([a,b,c])=>a?b:c,LOWER:([x])=>String(x??"").toLowerCase(),UPPER:([x])=>String(x??"").toUpperCase()
};

export function evaluateFormula(source,fieldValue){
  const expression=source.trim().replace(/^=/,""),tokens=[];
  if(!expression)return null;
  if(expression.length>1200)throw Error("公式过长");
  tokenPattern.lastIndex=0;
  while(tokenPattern.lastIndex<expression.length){
    const index=tokenPattern.lastIndex;
    const match=tokenPattern.exec(expression);
    if(!match){tokenPattern.lastIndex=0;throw Error("无法识别公式位置 "+(index+1));}
    const [,field,string,number,word,sign]=match;
    tokens.push(field?["field",field.trim()]:string?["value",JSON.parse(string)]:number?["value",Number(number)]:word?["word",word.toUpperCase()]:["sign",sign]);
  }
  tokenPattern.lastIndex=0;
  let cursor=0;
  const take=()=>tokens[cursor++];
  const check=sign=>tokens[cursor]?.[0]==="sign"&&tokens[cursor][1]===sign;
  const expect=sign=>{if(!check(sign))throw Error("缺少 "+sign);take();};
  function atom(){
    const [kind,value]=take()||[];
    if(kind==="value")return value;
    if(kind==="field")return fieldValue(value);
    if(kind==="sign"&&value==="("){const item=read(0);expect(")");return item;}
    if(kind==="sign"&&["-","+"].includes(value))return Number(atom()??0)*(value==="-"?-1:1);
    if(kind!=="word")throw Error("缺少数值或字段");
    if(value==="TRUE"||value==="FALSE")return value==="TRUE";
    if(!Object.hasOwn(funcs,value))throw Error("暂不支持函数 "+value);
    expect("(");
    const args=[];
    if(!check(")")){
      args.push(read(0));while(check(",")){take();args.push(read(0));}
    }
    expect(")");
    return funcs[value](args);
  }
  function read(minimum){
    let left=atom();
    while(tokens[cursor]?.[0]==="sign"){
      const op=tokens[cursor][1];
      const operator=Object.hasOwn(binaryOps,op)?binaryOps[op]:null;
      if(!operator||operator[0]<minimum)break;
      take();
      const right=read(operator[0]+(op==="^"?0:1));
      left=operator[1](left,right);
    }
    return left;
  }
  const result=read(0);
  if(cursor!==tokens.length)throw Error("公式末尾有多余内容");
  if(typeof result==="number"&&!Number.isFinite(result))throw Error("计算结果不是有限数字");
  return result??null;
}

export function computedValue(book,sheet,row,field,seen=new Set()){
  if(!calculated.has(field.type))return row.values[field.id]??null;
  const key=sheet.id+":"+row.id+":"+field.id;
  if(seen.has(key))throw Error("循环引用");
  if(field.type==="auto_number")return (field.options.prefix||"")+(row.auto||"");
  if(field.type==="created_time")return row.created||null;
  if(field.type==="modified_time")return row.updated||null;
  seen.add(key);
  try{
    if(field.type==="formula")return evaluateFormula(field.options.formula||"",name=>{
      const reference=sheet.fields.find(field=>field.name===name);
      if(!reference)throw Error("找不到字段 "+name);
      return computedValue(book,sheet,row,reference,seen);
    });
    const via=sheet.fields.find(col=>col.id===field.options.via&&col.type==="link");
    const targetSheet=book.sheets.find(s=>s.id===via?.options.link_table);
    const target=targetSheet?.fields.find(col=>col.id===field.options.target);
    if(!target||!targetSheet)throw Error("关联字段未配置");
    const selected=row.values[via.id]||[];
    const values=targetSheet.records.filter(record=>selected.includes(record.id))
      .map(record=>computedValue(book,targetSheet,record,target,seen)).filter(v=>v!==null&&v!=="");
    const rollup=String(field.options.rollup||"list").toUpperCase();
    return Object.hasOwn(funcs,rollup)?funcs[rollup](values):values;
  } finally{seen.delete(key);}
}

export function recalculate(book){
  for(const sheet of book.sheets){
    for(const row of sheet.records){
      for(const field of sheet.fields.filter(field=>calculated.has(field.type))){
        try{row.values[field.id]=computedValue(book,sheet,row,field);}catch{}
      }
    }
  }
}

export function displayCell(value,field){
  if(value===null||value===undefined)return "";
  if(Array.isArray(value))return value.map(item=>typeof item==="object"?item.name||item.path||"":String(item)).join("，");
  if(typeof value==="boolean")return value?"已勾选":"未勾选";
  if(field?.type==="rating"&&typeof value==="number")return "★".repeat(Math.min(10,value));
  if((field?.type==="progress"||field?.options?.style==="percent")&&typeof value==="number")return new Intl.NumberFormat("zh-CN",{style:"percent",maximumFractionDigits:field.options.precision??2}).format(value);
  if(field?.type==="currency"&&typeof value==="number")return (field.options.currency||"¥")+value.toFixed(field.options.precision??2);
  if(typeof value==="number"&&field?.options?.precision!==undefined)return value.toFixed(field.options.precision);
  if(typeof value==="number"&&field?.options?.style==="thousands")return value.toLocaleString("zh-CN");
  return String(value);
}

export const conditionNames={Is:"等于",IsNot:"不等于",Contains:"包含",NotContains:"不包含",Empty:"为空",NotEmpty:"不为空",Gt:"大于",Ge:"大于或等于",Lt:"小于",Le:"小于或等于",Before:"早于",After:"晚于"};
const collator=new Intl.Collator("zh-CN",{numeric:true,sensitivity:"base"});
const empty=value=>value===null||value===undefined||value===""||Array.isArray(value)&&!value.length;

export function condition(value,cond){
  const op=cond.op||"Contains";
  if(op==="Empty")return empty(value);
  if(op==="NotEmpty")return !empty(value);
  const query=String(cond.value??"").toLowerCase();
  const actual=displayCell(value).toLowerCase();
  const order=typeof value==="number"&&query.trim()!==""&&Number.isFinite(Number(query))?value-Number(query):collator.compare(actual,query);
  if(op==="Is"||op==="IsNot"){
    const equal=Array.isArray(value)?value.some(item=>String(item).toLowerCase()===query):order===0;
    return op==="Is"?equal:!equal;
  }
  if(op==="Contains"||op==="NotContains")return op==="Contains"?actual.includes(query):!actual.includes(query);
  if(op==="Gt"||op==="After")return order>0;
  if(op==="Ge")return order>=0;
  if(op==="Lt"||op==="Before")return order<0;
  if(op==="Le")return order<=0;
  return true;
}

export function filteredRecords(book,sheet,search=""){
  const fields=new Map(sheet.fields.map(col=>[col.id,col]));
  const cache=new Map();
  const get=(record,id)=>{
    const field=fields.get(id);
    if(!field)return null;
    const key=record.id+":"+id;
    if(!cache.has(key)){
      try{cache.set(key,computedValue(book,sheet,record,field));}catch{cache.set(key,record.values[id]??null);}
    }
    return cache.get(key);
  };
  const settings=sheet.config||{},filter=settings.filter, query=search.trim().toLowerCase();
  const result=sheet.records.filter(record=>{
    const conds=filter?.conds?.filter(cond=>fields.has(cond.field))||[];
    const matches=cond=>condition(get(record,cond.field),cond);
    if(conds.length&&!(filter.all===false?conds.some(matches):conds.every(matches)))return false;
    return !query||sheet.fields.some(field=>displayCell(get(record,field.id),field).toLowerCase().includes(query));
  });
  const sorts=[...(settings.groups||[]),...(settings.sorts||[])].filter(sort=>fields.has(sort.field));
  if(sorts.length)result.sort((a,b)=>{
    for(const {field,desc} of sorts){
      const x=get(a,field),y=get(b,field);
      const difference=empty(x)!==empty(y)?Number(empty(x))-Number(empty(y)):
        typeof x==="number"&&typeof y==="number"?x-y:collator.compare(displayCell(x),displayCell(y));
      if(difference)return desc?-difference:difference;
    }
    return 0;
  });
  return result;
}

export function parseDelimited(source,separator=","){
  const text=source.replace(/^\ufeff/,"");
  const rows=[];let row=[],field="",quoted=false,ended=false;
  for(let i=0;i<text.length;i++){
    const char=text[i];
    if(quoted){
      if(char==='"'&&text[i+1]==='"'){field+='"';i++;}
      else if(char==='"'){quoted=false;ended=true;}
      else field+=char;
    }else if(char===separator){
      row.push(field);field="";ended=false;
    }else if(char==="\n"||char==="\r"){
      if(char==="\r"&&text[i+1]==="\n")i++;
      row.push(field);rows.push(row);row=[];field="";ended=false;
    }else if(char==='"'&&!field&&!ended){quoted=true;}
    else if(ended)throw Error("引号后应为分隔符或换行。");
    else field+=char;
  }
  if(quoted)throw Error("存在未结束的引号。");
  if(row.length||field||ended){row.push(field);rows.push(row);}
  return rows;
}
export function formatDelimited(rows,separator=","){
  return rows.map(row=>row.map(item=>{
    const text=String(item??"");
    return text.includes(separator)||/[\r\n"]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;
  }).join(separator)).join("\r\n");
}

export function formatMarkdownTable(rows){
  const line=items=>"| "+items.map(item=>String(item??"").replaceAll("|","\\|").replace(/\r\n?|\n/g,"<br>")).join(" | ")+" |";
  if(!rows.length)return "";
  return [line(rows[0]),line(rows[0].map(()=>"---")),...rows.slice(1).map(line)].join("\n");
}

export const fieldHints={
  text:"任意文字，适合名称、备注",number:"数值，可设置小数位和千分位",single_select:"一个预设选项，适合状态、优先级",
  multi_select:"多个预设选项，适合标签",person:"参与人，可填多个名字",date:"日期，可选是否显示时间",checkbox:"勾选或未勾选",
  attachment:"文件列表，文件本身保存在资料库附件目录",url:"带协议的链接",email:"邮箱地址",phone:"电话号码",
  location:"地点或坐标",barcode:"扫码得到的编码",progress:"0 到 100% 的进度",currency:"带货币符号的金额",
  rating:"星级评分",formula:"用 {字段名} 和函数计算",link:"指向另一张表的记录",lookup:"通过关联字段取值并汇总",
  note:"指向资料库里的一篇笔记",auto_number:"按记录顺序自动编号",created_time:"记录创建时间",modified_time:"记录最后修改时间"
};

export const typeGroups=[
  {label:"基础",types:["text","number","date","checkbox","single_select","multi_select","email","url","phone","location","barcode"]},
  {label:"业务",types:["progress","currency","rating","auto_number","created_time","modified_time"]},
  {label:"关系",types:["attachment","link","lookup","note","formula"]}
];

const day=offset=>{
  const value=new Date();
  value.setDate(value.getDate()+offset);
  const pad=number=>String(number).padStart(2,"0");
  return value.getFullYear()+"-"+pad(value.getMonth()+1)+"-"+pad(value.getDate());
};

export const templates=[
  {id:"blank",name:"空白表",note:"只有一个「名称」字段，从零开始",fields:[{name:"名称"}],samples:[]},
  {id:"task",name:"任务管理",note:"任务、状态、优先级、截止日期、负责人",fields:[
    {name:"任务"},{name:"状态",type:"single_select",choices:["未开始","进行中","已完成"]},
    {name:"优先级",type:"single_select",choices:["高","中","低"]},{name:"截止日期",type:"date"},{name:"负责人",type:"person"}
  ],samples:[
    ["梳理需求","进行中","高",day(2),"我"],
    ["设计评审","未开始","中",day(4),""],
    ["发布 0.1","已完成","低",day(-2),"我"]
  ]},
  {id:"project",name:"项目",note:"名称、状态、起止时间、负责人",fields:[
    {name:"项目名称"},{name:"状态",type:"single_select",choices:["未启动","进行中","已归档"]},
    {name:"开始日期",type:"date"},{name:"截止日期",type:"date"},{name:"负责人",type:"person"}
  ],samples:[
    ["笔记 0.3","进行中",day(-6),day(20),"我"],
    ["移动端适配","未启动",day(8),day(30),""],
    ["内容迁移","已归档",day(-40),day(-10),"我"]
  ]},
  {id:"reading",name:"读书清单",note:"书名、作者、阅读状态、评分",fields:[
    {name:"书名"},{name:"作者"},{name:"状态",type:"single_select",choices:["未开始","在读","已读完"]},
    {name:"评分",type:"rating",options:{max:5}},{name:"读完日期",type:"date"}
  ],samples:[
    ["深度工作","卡尔·纽波特","在读",4,""],
    ["设计心理学","唐纳德·诺曼","已读完",5,day(-5)],
    ["代码整洁之道","Robert C. Martin","未开始",0,""]
  ]},
  {id:"crm",name:"客户",note:"客户、联系人、阶段、下次跟进",fields:[
    {name:"客户"},{name:"联系人"},{name:"阶段",type:"single_select",choices:["线索","沟通中","已成交"]},
    {name:"邮箱",type:"email"},{name:"下次跟进",type:"date"}
  ],samples:[
    ["青禾设计","林一","沟通中","lin@qinghe.example",day(3)],
    ["远山科技","周工","线索","zhou@yuanshan.example",day(7)],
    ["湖光文创","陈默","已成交","chen@huguang.example",day(-1)]
  ]},
  {id:"calendar",name:"内容日历",note:"标题、渠道、状态、发布日期",fields:[
    {name:"标题"},{name:"渠道",type:"single_select",choices:["公众号","小红书","视频号"]},
    {name:"状态",type:"single_select",choices:["选题","撰写","已发布"]},{name:"发布日期",type:"date"}
  ],samples:[
    ["本地优先的笔记应用","公众号","撰写",day(2)],
    ["三条整理技巧","小红书","选题",day(5)],
    ["版本更新说明","视频号","已发布",day(-3)]
  ]}
];

export function buildSheet(name,template){
  const spec=template||templates[0];
  const fields=spec.fields.map(item=>{
    const options={...(item.options||{})};
    if(item.choices)options.options=item.choices.map((choice,index)=>({id:dbId(),name:choice,color:index%palette.length}));
    return newField(item.name,item.type||"text",options);
  });
  const sheet=newSheet(name,fields);
  const remember=(field,value)=>{
    if(["single_select","multi_select","person"].includes(field.type)){
      const list=field.options.options??=[];
      for(const label of Array.isArray(value)?value:[value]){
        if(label&&!list.some(entry=>entry.name===label))list.push({id:dbId(),name:label,color:list.length%palette.length});
      }
    }
  };
  for(const line of spec.samples||[]){
    const record=newRecord(sheet);
    fields.forEach((field,index)=>{
      const raw=line[index];
      if(raw===undefined||raw===null||raw==="")return;
      remember(field,raw);
      try{record.values[field.id]=parseCell(field,raw);}catch{}
    });
    sheet.records.push(record);
  }
  return sheet;
}

export function uniqueName(items,base,nameOf=item=>item.name){
  const used=new Set(items.map(item=>String(nameOf(item)).toLowerCase()));
  if(!used.has(base.toLowerCase()))return base;
  let count=2;
  while(used.has((base+" "+count).toLowerCase()))count++;
  return base+" "+count;
}

export function copySheet(book,sheet,withRecords,name){
  const used=new Set();
  for(const item of book.sheets){
    used.add(item.id);
    for(const field of item.fields)used.add(field.id);
    for(const row of item.records)used.add(row.id);
  }
  const fresh=()=>{
    let value=dbId();
    while(used.has(value))value=dbId();
    used.add(value);
    return value;
  };
  const fields=sheet.fields.map(field=>({...structuredClone(field),id:fresh()}));
  const map=new Map(sheet.fields.map((field,index)=>[field.id,fields[index].id]));
  const remap=value=>map.get(value)??value;
  const config=source=>{

    const copy=structuredClone(source||{});
    for(const key of ["hidden","nowrap","order"]){
      if(Array.isArray(copy[key]))copy[key]=copy[key].map(remap).filter(id=>fields.some(field=>field.id===id));
    }
    for(const key of ["sorts","groups"]){
      if(Array.isArray(copy[key]))copy[key]=copy[key].map(item=>({...item,field:remap(item.field)}))
        .filter(item=>fields.some(field=>field.id===item.field));
    }
    if(copy.filter){
      copy.filter={...copy.filter,conds:(copy.filter.conds||[]).map(item=>({...item,field:remap(item.field)}))
        .filter(item=>fields.some(field=>field.id===item.field))};
    }
    if(copy.widths)copy.widths=Object.fromEntries(Object.entries(copy.widths).map(([key,value])=>[remap(Number(key)),value]));
    if(Array.isArray(copy.colors)){
      copy.colors=copy.colors.map(rule=>({...rule,filter:{...(rule.filter||{}),
        conds:(rule.filter?.conds||[]).map(item=>({...item,field:remap(item.field)}))}}));
    }
    return copy;
  };
  const settings=config(sheet.config);
  const records=withRecords?sheet.records.map(row=>{
    const values={};
    sheet.fields.forEach((field,index)=>{
      if(Object.hasOwn(row.values,field.id))values[fields[index].id]=structuredClone(row.values[field.id]);
    });
    return {...structuredClone(row),id:fresh(),values};
  }):[];
  return {id:fresh(),name,fields,records,config:settings,next_auto:sheet.next_auto};
}

