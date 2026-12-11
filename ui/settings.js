import {button,iconButton,esc,date,names,AUTH_NAME,AUTH_SYSTEM,IS_MAC} from "./common.js";

export const settingsSections=["通用","外观","编辑","Agent","快捷键","同步","网络和隐私","回收站","关于"];
export const editableShortcuts=[
  ["n","快捷新建","Ctrl+N"],["o","打开 Markdown 文件","Ctrl+O"],["t","新建标签页","Ctrl+T"],["w","关闭标签页","Ctrl+W"],
  ["shift:n","快速笔记","Ctrl+Shift+N"],
  ["shift:t","重新打开已关闭标签页","Ctrl+Shift+T"],["j","搜索文档","Ctrl+J"],["f","查找","Ctrl+F"],
  ["shift:h","替换","Ctrl+Shift+H"],["s","保存","Ctrl+S"],["p","打印","Ctrl+P"],["shift:b","在侧栏中显示","Ctrl+Shift+B"]
];
const pref=(label,help,control)=>'<div class="setting-row"><div><strong>'+esc(label)+'</strong>'+(help?'<p>'+esc(help)+'</p>':"")+'</div><div class="setting-control">'+control+'</div></div>';
const group=(label,rows)=> (label?'<h3>'+esc(label)+'</h3>':"")+'<section class="setting-group">'+rows.join("")+'</section>';
const toggle=(key,label,checked)=>'<input type="checkbox" role="switch" data-pref="'+key+'" aria-label="'+esc(label)+'" '+(checked?"checked":"")+'>';
const textPref=(key,label,value,placeholder="")=>'<input class="field" data-pref="'+key+'" aria-label="'+esc(label)+'" value="'+esc(value)+'" placeholder="'+esc(placeholder)+'">';
const options=(key,label,items,selected)=>'<select class="field" data-pref="'+key+'" aria-label="'+esc(label)+'">'+items.map(([value,name])=>
  '<option value="'+esc(value)+'" '+(value===selected?"selected":"")+'>'+esc(name)+'</option>').join("")+'</select>';
const pills=(key,label,items,selected)=>'<div class="setting-pills" role="group" aria-label="'+esc(label)+'">'+items.map(([value,name])=>
  button("preference",esc(name),{value:JSON.stringify([key,value]),cls:selected===value?"primary":"text-button"})).join("")+'</div>';

export function settingsSidebar(s){
  return '<aside class="sidebar"><div class="rail settings-rail">'+iconButton("settings-back","back","返回资料库")+'</div><nav class="tree settings-tree" aria-label="设置分类"><div class="tree-label">设置</div>'+
    settingsSections.map((name,index)=>'<div class="tree-line'+(name===s.settings?" active":"")+'">'+
      button("settings-section",'<span class="setting-nav-icon">'+["☷","◐","✎","‹›","⌨","☁","♙","⌫","ⓘ"][index]+'</span><span>'+name+'</span>',{value:name,cls:"tree-open"})+'</div>').join("")+'</nav></aside>';
}

export function showShortcut(value){
  if(!value)return "未设置";
  const items=value.split(":");
  const label={".":"."};
  return "Ctrl+"+(items.length===2?"Shift+":"")+(label[items.at(-1)]||items.at(-1).toUpperCase());
}

export function settingsContent(s){
  const p=s.prefs;
  const html={
    "通用":group("基本",[
      pref("界面语言","",'简体中文'),
      pref("资料库根目录",s.root,button("select-folder","更改根目录…",{cls:"secondary"})),
      pref("启动时打开","恢复上次阅读的文档，或打开文档文件夹。",pills("startup","启动时打开",[["last","上次文档"],["folder","文档文件夹"]],p.startup)),
      pref("单独打开的文件收起侧栏","适用于用「打开 Markdown 文件」打开的窗口。",toggle("standaloneCollapsed","单独打开的文件收起侧栏",p.standaloneCollapsed))
    ])+group("链接与搜索",[
      pref("网页搜索","选中文字后使用「网页搜索」打开选择的网站。",options("webSearch","网页搜索",[
        ["google","Google"],["baidu","百度"],["bing","Bing"],["duckduckgo","DuckDuckGo"]
      ],p.webSearch))
    ]),
    "外观":group("",[
      pref("外观","",pills("theme","外观",[["system","跟随系统"],["light","浅色"],["dark","深色"]],p.theme)),
      pref("动画","丰富模式会为展开和选中状态添加过渡。",pills("animation","动画",[["reduced","克制"],["full","丰富"]],p.animation))
    ])+group("界面",[
      pref("界面字体","侧栏、菜单和设置页使用该字体。",options("interfaceFont","界面字体",[["system","跟随系统字体"],["yahei","微软雅黑"],["sans","Segoe UI"]],p.interfaceFont)),
      pref("界面字号","",pills("interfaceSize","界面字号",[["small","小"],["normal","标准"],["large","大"]],p.interfaceSize))
    ])+group("文档",[
      pref("文档字体","正文和标题使用该字体。",options("documentFont","文档字体",[["system","跟随主题"],["yahei","微软雅黑"],["serif","宋体"]],p.documentFont)),
      pref("代码字体","行内代码和代码块使用该字体。",options("codeFont","代码字体",[["system","跟随主题"],["consolas","Consolas"],["courier","Courier New"]],p.codeFont)),
      pref("正文字号","",pills("documentSize","正文字号",[["small","小"],["normal","标准"],["large","大"],["extra","特大"],["custom","自定义"]],p.documentSize)+
        (p.documentSize==="custom"?'<input class="field" type="number" min="10" max="36" data-pref="customDocumentSize" aria-label="自定义正文字号" value="'+esc(p.customDocumentSize)+'">':"")),
      pref("标题","选择文档顶部标题的显示大小。",pills("titleSize","标题",[["normal","标准"],["small","小"],["hidden","隐藏"]],p.titleSize)),
      pref("文档信息","在标题下方显示创建时间和最近修改时间。",toggle("docInfo","文档信息",p.docInfo)),
      pref("文档大纲","显示标题目录，可以点击标题跳转。",pills("outline","文档大纲",[["left","左侧"],["right","右侧"],["hidden","关闭"]],p.outline)),
      pref("文档主题","应用于笔记正文。",options("docTheme","文档主题",[
        ["feishu","飞书"],["craft","Craft"],["notion","Notion"],["obsidian","Obsidian"]
      ],p.docTheme)),
      pref("默认页宽","",pills("pageWidth","默认页宽",[["default","默认"],["wide","较宽"],["full","全宽"]],p.pageWidth))
    ]),
    "编辑":group("",[
      pref("退格键回到标题","在 Markdown 正文开头按退格键时将光标移到标题。",toggle("backToTitle","退格键回到标题",p.backToTitle)),
      pref("中英文之间自动加空格","在 Markdown 普通正文输入时调整中英文和数字的边界。",toggle("autoSpace","中英文之间自动加空格",p.autoSpace))
    ])+group("版本历史",[
      pref("全局保留天数和最近版本数","打开资料库时清理同时超出两项保留范围的版本。",button("history-policy","更改保留规则…",{cls:"secondary"}))
    ])+group("新建",[
      pref("快捷新建默认类型","按 Ctrl+N 新建时使用该类型。",options("newType","快捷新建默认类型",[["remember","记住上次"],...["doc","md","db","board"].map(key=>[key,names[key]])],p.newType))
    ])+group("快速笔记",[
      pref("子文件夹","使用 / 分层，可填 YYYY、MM、DD。",textPref("quickFolder","快速笔记子文件夹",p.quickFolder,"YYYY/MM")),
      pref("名称格式","支持 YYYY、MM、DD、HH、mm、ss。方括号内保留原文字。",textPref("quickName","快速笔记名称格式",p.quickName,"YYYYMMDD")),
      pref("快速笔记","在当前资料库打开一条新笔记。",button("quick-note","新建快速笔记",{cls:"secondary"}))
    ])+group("评论",[
      pref("评论署名","应用于新评论和回复。",textPref("commentAuthor","评论署名",p.commentAuthor,"本机"))
    ])+group("拼写和语法",[
      pref("拼写检查",("由 "+(IS_MAC?"系统 WebView":"Windows WebView2")+" 检查正文。"),toggle("spellCheck","拼写检查",p.spellCheck))
    ]),
    "Agent":group("模型服务",[
      pref("API 配置","使用兼容 OpenAI Chat Completions 的服务。",button("agent-config","配置模型、API URL 和 API Key",{cls:"secondary"})),
      pref("测试连接","仅发送固定测试文本。",s.vault?"":button("agent-test","测试连接",{cls:"secondary"})),
      pref("笔记助手","可输入问题，并选择是否附上正文。",s.vault?"":button("agent-chat","打开助手",{cls:"secondary"}))
    ])+group("CLI",[
      pref("让外部 Agent 读取笔记","用 note --cli 列出文件、读正文和搜索。",button("copy-cli","复制命令示例",{cls:"secondary"}))
    ]),
    "快捷键":group("",[
      pref("恢复默认快捷键","将本机自定义绑定恢复为默认值。",button("shortcut-reset","恢复默认",{cls:"secondary"})),
      ...editableShortcuts.map(([key,name,label])=>pref(name,"",button("shortcut-edit",esc(Object.hasOwn(p.keys,key)?showShortcut(p.keys[key]):label),{value:key,cls:"secondary",title:"修改"+name+"快捷键"})))
    ]),
    "同步":group("",[pref("在你的所有电脑上使用这些文件夹","未登录。本版使用本机文件夹。","")])+group("这台电脑上的文件夹",[
      pref(s.name,s.root,"")
    ]),
    "网络和隐私":group("网络",[
      pref("本地运行","资料库文件、Markdown 渲染和 PDF 导出均在本机处理。","")
    ])+group("文件加密",[
      pref(AUTH_NAME,("登录、加密、解密和全量导出使用"+AUTH_SYSTEM+"。"),button("note-lock","锁定 Note",{cls:"secondary"})),
      pref("全量导出","把当前资料库和版本历史导出到带密码的 ZIP。",button("export-library","全量导出…",{cls:"secondary"})),
      pref("导入备份 ZIP",("通过 ZIP 密码和本机 "+AUTH_NAME+" 恢复资料库，并重新加密原先加密的文件。"),button("import-library-zip","导入备份 ZIP…",{cls:"secondary"})),
      pref("旧版目录备份","旧版加密备份需要对应的离线恢复密钥。",button("open-library-backup","打开旧版备份…",{cls:"secondary"})+" "+button("show-recovery-code","查看恢复密钥",{cls:"secondary"})+" "+button("import-recovery-profile","导入恢复配置…",{cls:"secondary"})),
      pref("自动锁定",("5 分钟无活动或"+(IS_MAC?"Mac":"Windows")+"会话锁定时锁定。"),"")
    ]),
    "回收站":group("",s.trash.length?s.trash.map(item=>pref(item.path,"删除于 "+date(item.date),
      button("ask-restore","恢复",{value:item.id,cls:"secondary"})+" "+button("ask-purge","彻底删除",{value:item.id,cls:"secondary danger"}))):[pref("回收站为空","","")]),
    "关于":group("",[
      pref("Note",("0.1.0 · Tauri 2 · "+(IS_MAC?"macOS WebView":"Windows WebView2")), "")
    ])
  };
  return '<section class="settings-page"><h1>'+esc(s.settings)+'</h1>'+html[s.settings]+'</section>';
}

