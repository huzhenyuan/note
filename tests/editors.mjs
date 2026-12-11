import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {parseMarkdown, editMarkdownBlock, changeMarkdownTable, markdownFind, setFrontMatter, shiftMarkdownIndent, markdownClipboardText} from "../ui/markdown.js";
import {newField,newSheet,newRecord,newView,computedValue,filteredRecords,parseCell,parseDelimited,formatDelimited,evaluateFormula,normalizeBook} from "../ui/database-model.js";
import {newElement,nearestBinding,updateBindings,project,duplicateElements,unionBounds,svgBoard,reconcileScene} from "../ui/board-model.js";
import {EditHistory,typingGroup} from "../ui/edit-history.js";

test("Document undo and redo keep separate commands and group adjacent typing",()=>{
  const history=new EditHistory();
  const snapshot=(text,start)=>({text,cursor:{kind:"md",index:0,start,end:start}});
  const group=(from,to)=>typingGroup("insertText","md:0",{start:from,end:from},{start:to,end:to});
  history.record(snapshot("",0),group(0,1),0);
  history.record(snapshot("甲",1),group(1,2),100);
  history.record(snapshot("甲乙",2),null,120);
  history.record(snapshot("甲乙\n",0),group(0,1),140);
  assert.deepEqual(history.step(snapshot("甲乙\n丙",1)),snapshot("甲乙\n",0));
  assert.deepEqual(history.step(snapshot("甲乙\n",0)),snapshot("甲乙",2));
  assert.deepEqual(history.step(snapshot("甲乙",2)),snapshot("",0));
  assert.deepEqual(history.step(snapshot("",0),true),snapshot("甲乙",2));
  history.record(snapshot("甲乙",2),group(2,3),200);
  assert.equal(history.step(snapshot("甲乙丁",3),true),undefined);
});

test("Typing groups stop on changed caret, input type, timeout or explicit boundary",()=>{
  const history=new EditHistory();
  const input=(type,start,end)=>typingGroup(type,"doc",{start,end:start},{start:end,end});
  history.record({text:""},input("insertText",0,1),0);
  history.record({text:"A"},input("insertText",0,1),10);
  history.record({text:"BA"},input("deleteContentForward",1,1),20);
  history.record({text:"B"},input("deleteContentForward",1,1),600);
  history.stopGrouping();
  history.record({text:"C"},input("deleteContentForward",1,1),610);
  assert.deepEqual([history.step({text:"D"}),history.step({text:"C"}),history.step({text:"B"}),history.step({text:"BA"}),history.step({text:"A"})].map(item=>item.text),["C","B","BA","A",""]);
});

test("Markdown clipboard preserves formatting at the edges of a selection",()=>{
  const raw="前缀 **工作日报**\r\n继续 [阅读文档](https://example.test/note)\r\n`代码`";
  const {blocks}=parseMarkdown(raw);
  const copy=(start,end)=>markdownClipboardText(raw,blocks,raw.indexOf(start),raw.indexOf(end)+end.length);
  assert.equal(copy("作日","作日"),"**作日**");
  assert.equal(copy("工作日报","阅读"),"**工作日报**\r\n继续 [阅读](https://example.test/note)");
  assert.equal(copy("代码","代码"),"`代码`");
  assert.equal(copy("前缀","日报**"),"前缀 **工作日报**");
});

test("Markdown clipboard includes the first list marker only for a complete row",()=>{
  const raw="1. 第一行\r\n2. 第二行\r\n3. 第三行\r\n4. 第四行";
  const {blocks}=parseMarkdown(raw);
  assert.equal(markdownClipboardText(raw,blocks,blocks[0].from,blocks[3].to),raw);
  assert.equal(markdownClipboardText(raw,blocks,blocks[0].from+1,blocks[3].to),raw.slice(blocks[0].from+1));
  assert.equal(markdownClipboardText(raw,blocks,blocks[0].from,blocks[1].from),"1. 第一行\r\n");
  const formatted="1. **第一行**";
  assert.equal(markdownClipboardText(formatted,parseMarkdown(formatted).blocks,5,8),formatted);
});

test("Markdown block edit preserves front matter, list spelling and mixed line endings",()=>{
  const raw="\ufeff---\r\ntags: [示例]  # untouched\n---\r\n\r\n# 原标题  \r\n\t* [X] 列表项\n尾部。\r\n";
  const {blocks}=parseMarkdown(raw);
  const index=blocks.findIndex(block=>block.kind==="h1");
  assert.equal(editMarkdownBlock(raw,index,"新标题  "),raw.replace("原标题","新标题"));
  assert.equal(blocks.find(block=>block.kind==="task").prefix,"\t* [X] ");
  assert.deepEqual(markdownFind(raw,"尾部").map(match=>raw.slice(match.from,match.to)),["尾部"]);
  assert.equal(editMarkdownBlock("---\r\nkey: value\r\n---",0,"第一段"),"---\r\nkey: value\r\n---\r\n\r\n第一段");
});

test("Markdown YAML and GFM table operations affect only edited ranges",()=>{
  const source="---\nfoo:  \"a#b\" # comment\r\ncomplex:\n  a: true\n---\r\n\r\n| A | B |\r\n| :--- | ---: |\n| x | y |\r\n继续";
  const yaml=setFrontMatter(source,"foo",'"新值#b"',{existing:"foo"});
  assert.equal(yaml,source.replace('"a#b"','"新值#b"'));
  assert.throws(()=>setFrontMatter(source,"complex","2",{existing:"complex"}));
  const index=parseMarkdown(yaml).blocks.findIndex(block=>block.kind==="table");
  const table=changeMarkdownTable(yaml,index,"cell",1,0,"x|z");
  assert.equal(table,yaml.replace("| x | y |","| x\\|z | y |"));
});

test("Markdown Tab preserves the list subtree, padding and unrelated lines",()=>{
  const raw="\ufeff---\r\ntags: [样本]\n---\r\n\r\n段落\n\n- 第一项\n- 第二项\r\n    - 子项\r\n\r\n最后一行";
  const rows=parseMarkdown(raw).blocks;
  const second=rows.findIndex(block=>block.text==="第二项");
  const last=rows.findIndex(block=>block.text==="最后一行");
  const child=shiftMarkdownIndent(raw,second);
  assert.equal(child,raw.replace("- 第二项\r\n    - 子项","    - 第二项\r\n        - 子项"));
  assert.equal(shiftMarkdownIndent(child,second,true),raw);
  assert.equal(shiftMarkdownIndent(raw,last),raw.replace("最后一行","    最后一行"));
  assert.equal(shiftMarkdownIndent(raw,rows.findIndex(block=>block.text==="段落")),raw);
  assert.equal(editMarkdownBlock(raw,rows.length,"新一段"),raw+"\r\n\r\n新一段");
});

test("formulas and lookup use real record values and reject cycles",()=>{
  const price=newField("单价","number"),quantity=newField("数量","number");
  const total=newField("小计","formula",{formula:"ROUND({单价} * {数量}, 2)"});
  const first=newSheet("账单",[price,quantity,total]);
  const row=newRecord(first);row.values[price.id]=12.3;row.values[quantity.id]=4;first.records.push(row);
  const link=newField("账单行","link",{link_table:first.id});
  const lookup=newField("合计","lookup",{via:link.id,target:total.id,rollup:"sum"});
  const second=newSheet("汇总",[link,lookup]),rollup=newRecord(second);
  rollup.values[link.id]=[row.id];second.records.push(rollup);
  const book={sheets:[first,second]};
  assert.equal(computedValue(book,second,rollup,lookup),49.2);
  assert.equal(evaluateFormula("IF(2 ^ 3 >= 8, SUM(1, 2), 0)",()=>null),3);
  total.options.formula="{小计}";
  assert.throws(()=>computedValue(book,first,row,total),/循环/);
});

test("database typed edits and view state preserve sort input records and CSV",()=>{
  const book=normalizeBook({fields:["标题","评分"],rows:[["含,逗号","★★★★"],["换\n行","★★"]]});
  const [sheet]=book.sheets,[title,rating]=sheet.fields;
  assert.equal(sheet.records[0].values[rating.id],4);
  const view=newView();
  view.config={filter:{all:true,conds:[{field:rating.id,op:"Ge",value:"2"}]},sorts:[{field:rating.id}]};
  assert.deepEqual(filteredRecords(book,sheet,view).map(row=>row.values[title.id]),["换\n行","含,逗号"]);
  assert.equal(sheet.records[0].values[title.id],"含,逗号");
  assert.throws(()=>parseCell(rating,"8"),/评分/);
  const values=[["标题","备注"],["A, B",'"引用"\r\n下一行']];
  assert.deepEqual(parseDelimited("\ufeff"+formatDelimited(values)),values);
});

test("arrow endpoints bind to object geometry and duplication remaps references",()=>{
  const a=newElement("rectangle",0,0,{width:100,height:60});
  const b=newElement("ellipse",220,0,{width:100,height:60});
  const arrow=newElement("arrow",100,30,{width:120,height:0,points:[[0,0],[120,0]]});
  const scene={elements:[a,b,arrow],files:{}};
  arrow.startBinding=nearestBinding(scene,{x:99,y:30},3);
  arrow.endBinding=nearestBinding(scene,{x:220,y:30},3);
  b.y=80;updateBindings(scene);
  assert.equal(project(arrow,scene).points.at(-1)[1],80);
  assert.equal(b.boundElements[0].id,arrow.id);
  const [first,,remapped]=duplicateElements(scene,[a.id,b.id,arrow.id]);
  assert.equal(scene.elements.find(el=>el.id===remapped).startBinding.elementId,first);
  const svg=svgBoard(scene,scene.elements,unionBounds(scene.elements,scene));
  assert.match(svg,/marker-end/);
});

test("the reference travel scene retains element, arrow and image records",{
  skip:!process.env.NOTE_REFERENCE_BOARD
},()=>{
  const source=JSON.parse(readFileSync(process.env.NOTE_REFERENCE_BOARD,"utf8").replace(/^\ufeff/,""));
  const copied=reconcileScene(source);
  const original=copied.elements.map(el=>el.id);
  const arrow=copied.elements.find(el=>el.type==="arrow"&&el.startBinding&&el.endBinding);
  assert.ok(arrow);
  const target=copied.elements.find(el=>el.id===arrow.endBinding.elementId);
  assert.ok(target);
  const before=project(arrow,copied).points.at(-1);
  target.y+=42;updateBindings(copied);
  const reread=reconcileScene(JSON.parse(JSON.stringify(copied)));
  assert.deepEqual(reread.elements.map(el=>el.id),original);
  assert.notDeepEqual(project(reread.elements.find(el=>el.id===arrow.id),reread).points.at(-1),before);
  assert.deepEqual(Object.keys(reread.files),Object.keys(source.files));
});

