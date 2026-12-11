# Note

Note 是 Tauri 2 + Rust + 原生 HTML/CSS/JavaScript 实现的中文桌面笔记应用，支持 Windows x64 与 macOS（Apple Silicon）。构建无需 Node.js 或 npm。交互和存储格式参考见 [第三方说明](THIRD_PARTY.md)。

## 启动

- Windows：复制 `target/release/note.exe` 并双击运行。需要 WebView2 Runtime 和已设置的 Windows Hello；GNU 版在 EXE 中内置微软签名的 WebView2 加载器。
- macOS：打开 `target/release/Note.app`，或运行 `target/release/note`。首次系统验证使用 Touch ID 或 Mac 密码，凭据保存在系统钥匙串。

下文以 Windows 路径和术语为主；macOS 上 `note.exe` 对应 `note`，Windows Hello 对应 Touch ID / Mac 密码，DPAPI 对应系统钥匙串，资料库选择与加密流程一致。

首次登录后选择资料库根目录，可以选现有文件夹或新建空文件夹。Windows 将上次所选路径记录在 `%LOCALAPPDATA%\Note\library-root.json`。下次启动时 Note 会打开该目录，目录已移动或不可访问时会提示重新选择。可从「设置 → 通用 → 资料库根目录」或侧栏顶部更换。

从源码构建只需 Rust 工具链。macOS 需安装 Xcode Command Line Tools；Windows 需按 [Tauri Windows 前置要求](https://v2.tauri.app/zh-cn/start/prerequisites/) 配置 WebView2、MSVC（或 GNU + MinGW-w64）。SQLite C 代码随 Cargo 依赖编译。

```bash
cd /path/to/note-app
cargo build --release --locked --bin note
# macOS: ./target/release/note
# Windows: .\target\release\note.exe
```

发布目录为 `target/release`：macOS 交付 `Note.app`（内含 `note`），Windows 交付 `note.exe`。Cargo 中间文件和测试程序放在 Cargo 缓存。

## 在独立资料库试用

用 `NOTE_HOME` 和 `NOTE_STATE_HOME` 同时隔离试用的资料库和加密配置。显式设置 `NOTE_HOME` 时，登录后打开该测试目录，并在空目录生成简体中文样例。此方式不写入日常使用的根目录选择。

```powershell
$trial = Join-Path $env:TEMP ("Note-" + [guid]::NewGuid())
$env:NOTE_HOME = Join-Path $trial "library"
$env:NOTE_STATE_HOME = Join-Path $trial "settings"
.\target\release\note.exe
```

| 操作 | 怎么试 |
| --- | --- |
| 创建文件 | 在文件夹顶栏点加号，选择文档、Markdown、数据库、画板或文件夹。文档标题用回车提交。 |
| 管理文件 | 在侧栏或卡片右键打开菜单。可移动、改名、复制文件、批量管理，并在「设置 → 回收站」恢复。 |
| 编辑与搜索 | 文档正文输入斜杠，选择一种块。Ctrl+J 搜索，Ctrl+F 查找，Ctrl+S 保存。更多菜单提供版本历史、全文评论和阅读模式。 |
| 原位编辑 Markdown | 从资料库打开测试 Markdown，或按 Ctrl+O 在独立窗口打开。默认直接编辑段落、列表、任务、代码和表格。可编辑 YAML 属性、插入附件或切换到源码。 |
| 操作画板 | 打开旅行画板，或在富文档斜杠菜单选「画板」。可用抓手、形状、箭头、文本、便签、画框和图片等工具。画布右键提供编组、锁定、层级和导出。 |
| 使用数据库 | 打开阅读清单。双击编辑单元格，选中普通文本格时 Enter 下移，编辑后 Tab 提交并右移。列头配置字段，行首打开详情。工具栏可筛选、分组、排序和搜索，更多菜单提供 CSV 导入导出。 |

## 保存与版本历史

编辑内容会在离开编辑区、切换文档、窗口失焦、按 Ctrl+S 或正常关闭窗口时写入磁盘。关闭前保存失败会留在当前窗口，以便处理错误并重试。

默认保留每份文件最近 30 天内的全部快照，并至少保留最新的 10 个版本。文档、加密文档、画板和数据库共用一份全局设置，按每份文件分别计算。打开资料库时会清理超出两项范围的旧快照。可从「设置 → 编辑 → 版本历史」更改天数和条数，保存设置会立即应用清理。需要旧密钥的加密文件会在成功解锁后清理。数据库快照保存 Note 内可编辑的表结构、视图和记录。

## 在原资料库加密文件

启动时点「使用 Windows Hello」，在 Windows 系统弹窗中完成验证。文件加密、解锁、取消加密和全量导出也会打开系统验证。Note 用当前 Windows 用户的 DPAPI 保护本机密钥。Windows 管理系统 PIN，并决定是否同时提供其他已登记的 Hello 方式。

- 打开现有资料库，从 Markdown、富文档、画板或数据库的「更多」菜单选「加密此文件…」。Note 在原路径加密，保留文件名、扩展名及目录。加密前需关闭仍在使用该 SQLite 数据库的其他程序。
- 旧版本历史迁入密文。之后保存的新历史也在同一个加密文件中。加密数据库在内存中编辑，取消加密恢复为可用 SQLite。文件名、外置附件、评论和已有外部备份单独存放。
- 可从文件菜单锁定单个文件，或从「设置 → 网络和隐私」锁定 Note。闲置 5 分钟或 Windows 会话锁定时自动锁定。锁定时以最后一次成功保存为准。
- 从文件菜单或锁定页点「取消加密」，通过 Windows Hello 验证后，正文恢复到**同一个路径**，版本历史回到普通历史列表。同名但内容不同的版本会阻止恢复。取消后正文和历史均以明文保存。
- 已绑定 Windows Hello 的文件继续使用原密钥。更早的逐文件 PIN 和独立加密库仍保留兼容入口。已有文件需要原配置时，应找回对应密钥。仅有旧版 Note 全局密码的配置可先在旧版用该密码绑定 Windows Hello，再使用新版。

## 全量导出与换机恢复

1. 在资料库根目录的「更多 → 全量导出」或「设置 → 网络和隐私」设置至少 8 个字符的 ZIP 密码，选择 ZIP 的保存位置，再通过 Windows Hello 验证。
2. 导出会把文件解密后写入一个 AES-256 ZIP，并记录哪些文件原先加密。压缩包包含文件、版本历史、附件、SQLite 快照和回收站。任一文件缺少原密钥时，导出会停在该文件，源资料库完整保留。标准 ZIP 会显示文件名，查看文件内容需要 ZIP 密码。
3. 在新电脑登录 Note，点击「导入备份 ZIP」，输入导出时设置的密码并选择保存位置，再通过新电脑的 Windows Hello 验证。Note 会创建并打开一个新资料库，使用本机加密配置重新加密原先加密的文件和历史。普通文件继续保持明文。

- 如果已有旧版目录备份，可继续用「打开旧版备份」及对应的离线恢复密钥。
- 旧版独立加密库需要先迁移到普通资料库，才能使用此处的全量导出。

## Agent 和外部工具

1. 在「设置 → Agent → 配置模型、API URL 和 API Key」填入 `model_name`、`apiurl`、`apikey`，保存并点「测试连接」。支持 OpenAI Chat Completions 兼容基址及完整地址。API Key 用 Windows DPAPI 加密保存，本机测试服务可使用 HTTP 回环地址和空密钥。
2. 点击工具栏的「询问 Agent」打开右侧聊天区。追问会附带最近的对话。勾选「附上笔记内容」会把预览中的选区或正文随当前问题发送。回复可复制到笔记。
3. 外部 Agent 可通过 `note --cli`（Windows 为 `note.exe --cli`）指定资料库并读取 JSON 输出。

```bash
note --cli --library /path/to/library ls
note --cli --library /path/to/library read '文档/示例.md'
note --cli --library /path/to/library search '关键词'
```

## 存储与验证

- 正文、画板和数据库是磁盘文件。新建资料库的快照与回收内容位于 `.note-tauri` 下。全文评论、置顶、视图和排序偏好保存在 WebView 本机数据中（Windows 为 WebView2，macOS 为 WKWebView），随资料库路径区分。
- DocxXML 中未实现的块保留原 XML。画板操作 Excalidraw 场景对象，安装版样例已做场景往返检查。数据库沿用参考应用的 SQLite 元数据和用户表，安装版阅读清单副本已做写入与重开验证。最初的 Tauri SQLite 样例仍可读取。
- 侧栏一次操作一个根目录。选择成功后会记住目录位置。已有资料库请先复制到测试目录再验证。
- 使用 `cargo test --locked` 运行存储回归测试。覆盖范围、逐项差异与实机记录见 [REA 验收矩阵](./REA%20验收矩阵.md)。

 
Markdown 支持跨块拖选、正文 Ctrl+A、删除与撤销。带 mermaid 语言的围栏代码块会在本机显示图表。文档「更多 → 打印」或 Ctrl+P 打开打印预览，「下载为 PDF…」直接输出中文正文和图表。
