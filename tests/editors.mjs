import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {parseMarkdown, editMarkdownBlock, changeMarkdownTable, markdownFind, setFrontMatter, shiftMarkdownIndent} from "../ui/markdown.js";
import {newField,newSheet,newRecord,newView,computedValue,filteredRecords,parseCell,parseDelimited,formatDelimited,evaluateFormula,normalizeBook} from "../ui/database-model.js";
import {newElement,nearestBinding,updateBindings,project,duplicateElements,unionBounds,svgBoard,reconcileScene} from "../ui/board-model.js";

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

test("the installed Quiet travel scene retains element, arrow and image records",{
  skip:!process.env.QUIET_REFERENCE_BOARD
},()=>{
  const source=JSON.parse(readFileSync(process.env.QUIET_REFERENCE_BOARD,"utf8").replace(/^\ufeff/,""));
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

