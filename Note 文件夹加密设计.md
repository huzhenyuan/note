# Note 文件夹加密与 PIN 解锁

当前产品在普通资料库中逐个加密文件，保留文件名和目录。登录、文件加密、解锁、取消加密和全量导出使用 Windows Hello 验证。单个文件有独立的随机内容密钥，离线恢复使用匹配的备份配置和恢复密钥。旧文件格式和独立加密库保留兼容读取。下文是旧版独立资料库的设计记录，当前操作和备份步骤见 [Note 使用说明](./README.md)。

## 首版实现记录

Note 已接入 PIN 解锁、恢复密钥重设 PIN、手动和自动锁定。首版以 XChaCha20-Poly1305 认证保护完整容器，Argon2id 使用 Windows DPAPI 保护的设备秘密。每次提交前检查磁盘容器摘要，写入同目录密文临时文件并替换，失败保留内存中的最后一次已认证版本。文件容量、迁移范围和启动步骤见 [使用说明](./README.md)。

Windows 临时目录测试通过错误 PIN、重开限流、换本机状态目录后的恢复和重新打开、旧 PIN 作废、重复打开、附件和历史、外部密文更改检测。Windows 发布版用真实加密样本启动，验证显示锁定页。无头 Edge 的模拟 IPC 验证了锁定后清屏与恢复表单。Windows 会话锁定接入 WTS 通知，未主动锁用户的 Windows 会话来验证该分支。

建议首版把用户选中的文件夹导入 **Note 加密资料库**。资料库在 Windows 磁盘上只存密文，解锁后仍在 Note 中按文件夹编辑；资源管理器及第三方编辑器不能直接打开其中的单个笔记。普通资料库继续支持当前 Markdown 原位编辑。若必须同时保留外部软件的透明文件访问，应单独评估受系统管理的加密卷；Windows 下挂载期间，具有访问权限的程序可读取明文。[Microsoft BitLocker 概述](https://learn.microsoft.com/en-us/windows/security/operating-system-security/data-protection/bitlocker/index)

## 当前代码的接入点

| 现状 | 加密资料库的处理 |
| --- | --- |
| `src/workspace.rs` 用实际路径扫描、读写 Markdown、DocxXML 和画板。保存比对磁盘修订号，使用文件同目录预写及替换 | 抽出存储边界。加密存储用不透明对象 ID 和已认证修订号实现列举、读取和条件提交。普通资料库复用现有实现。 |
| `src/database.rs` 以路径打开真实 SQLite。现有数据库可能有 WAL、其他日志或临时表 | 首版不接受 SQLite 文件迁移。后续通过 SQLite Backup API 获取一致副本，再在内存反序列化、编辑和序列化。用密文存储提交一致镜像。按容量设上限，并用真实样本及 WAL 测试证明不会写明文临时文件，之后才开放。原目录的 `-wal`、`-shm` 不能当作普通附件。 [SQLite WAL](https://www.sqlite.org/wal.html) · [SQLite 临时文件](https://www.sqlite.org/tempfiles.html) |
| 附件位于关联资产目录，旧正文和回收资源写入 `.quiet-tauri`。独立打开 Markdown 使用另一处应用数据目录 | 附件、快照、回收站均成为密文对象，随清单提交。恢复旧版生成新修订。禁用针对加密库的外部文件打开和系统预览。内存图片使用短生命周期 URL。 |
| `ui/app.js` 在 WebView2 localStorage 存库路径、最近访问、置顶和评论，搜索扫描磁盘，DeepSeek 可选发送当前正文 | 加密库的树、路径、评论、历史和搜索只从解锁会话获取。带内容的设置迁入加密清单。搜索和缩略图在内存生成，锁定后丢弃。首版关闭加密库的 CLI、外部拖出、剪贴板和 Agent 附正文，另行设计显式导出及授权。 |

## PIN、密钥和恢复

- 每库生成独立随机 256 位主密钥和 128 位盐。使用 Argon2id 从 PIN 与不可随库复制的随机设备秘密派生包裹密钥。设备秘密用 Windows DPAPI `CurrentUser` 保护，存本机应用数据。备份只包含密文和恢复槽。相同 Windows 用户上下文或被盗的设备秘密会降低保护，DPAPI 本身没有 TPM 的 PIN 猜测限制。 [Microsoft DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)
- 初始试用建议随机 8 位数字 PIN。Argon2id 起点采用 64 MiB、3 轮、4 lanes，量产发布前在最低配置 Windows 实机上调到可承受的解锁成本。读取不可信头部时先验证版本、参数上限和长度，限制并行请求。对本地交互失败递增等待，持久化失败计数；复制文件或篡改计数可规避应用层节流。4 至 6 位自定义 PIN 若成为硬要求，应采用经过专项验证的硬件尝试限制；若能用系统 PIN，可单独评估 Windows Hello 凭据及 TPM 保护。 [RFC 9106](https://www.rfc-editor.org/rfc/rfc9106.html#section-7.4) · [Microsoft TPM 防猜测](https://learn.microsoft.com/en-us/windows/security/hardware-security/tpm/tpm-fundamentals)
- 创建时生成独立随机恢复密钥，用独立恢复槽包裹同一主密钥。引导用户离线保存，并在启用加密前验证恢复材料。忘记 PIN 或换机时用恢复密钥解锁，重新注册设备秘密并设新 PIN。PIN 和恢复密钥都丢失时无法恢复。普通改 PIN 只更新密钥槽；如果密钥泄露，需要轮换主密钥并重加密，旧备份依然受它们原有的密钥保护。
- PIN 和密钥仅交给 Rust 解锁边界。关闭时清理会话、编辑器草稿、对象 URL 及密钥，禁止日志、分析事件、自动重连和错误报告包含秘密或正文。默认在 Windows 会话锁定、退出或超时触发锁定；显式锁定若有失败草稿应给出重试，系统锁定时销毁界面并从已认证加密检查点恢复。保护目标是磁盘静态数据和备份，不承诺防同一用户会话中的恶意代码、解锁后截图、分页文件或崩溃转储；这些风险还需 Windows 磁盘保护及宿主配置。

## 磁盘格式和恢复

- 明文头仅保存格式版本、随机库标识、KDF 参数及密钥槽密文。清单加密保存文件名、目录、时间、附件关系、修订和回收索引。密文用经过审查的库做认证加密，小对象和密钥槽可用 AES-256-GCM，确保同一密钥下 nonce 永不复用。以固定编码的库 ID、对象 ID、用途和修订号绑定认证附加数据。大附件使用库提供的认证流，检查终止记录和完整长度后才提交；先落密文，再按需解密到内存。密文数量、大小和更新时间仍可能泄漏。 [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final) · [libsodium 认证流](https://doc.libsodium.org/secret-key_cryptography/secretstream)
- 单写者持有进程间锁。保存先写新对象并刷盘，然后写新清单并刷盘，最后在同一 NTFS 卷替换认证后的版本指针。保留前一份已提交清单和所有被引用对象，启动时逐层验签。一代损坏时提示并使用最后完整世代，禁止静默覆盖。验证指针及引用前勿清理孤立对象。完整历史备份可以被替换成老数据，防恶意回滚需单独维护可信单调状态。Windows 的文件替换和掉电耐久性应分别验证。 [Microsoft FlushFileBuffers](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers) · [Microsoft ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)
- 启用时先盘点源目录，识别占用、重解析点、数据库、历史及附件。复制导入到新库，逐对象校验解密后的字节和引用；从新库打开并核对，再提示用户如何处理旧目录。导入失败、取消或空间不足时保留源文件。原位置、SSD、备份或同步历史上已有的明文不会因导入自动消失。
- 备份从单个已提交版本取密文清单、对象和密钥槽。至少做一次在另一 Windows 用户环境使用恢复密钥的恢复演练。上线前补齐损坏对象、重启锁定、失败保存、磁盘写满、操作系统强杀和实际掉电恢复验收，并检查 WebView2 用户数据、临时目录和日志是否含测试明文。

## 接入前的临时资料验证

本轮仅在 `%TEMP%\Note-pin-research-cc94854b` 运行验证，没有修改 Note 程序或真实资料库。使用 Node 24 内置 Argon2id 和 AES-256-GCM，合成正文、快照、附件及 PIN。单次派生在本机约 **78 ms**，这个样本不足以确定生产参数。

| 检查 | 结果 |
| --- | --- |
| 正确 PIN、错误 PIN、缺少正确设备秘密 | 正确 PIN 和设备秘密成功，后两种无法打开密钥槽。 |
| 恢复槽与对象认证 | 恢复密钥可解包，换库标识、改动密文、交换对象均被拒绝。 |
| 提交阶段和泄漏信号 | 新清单写入后、替换前仍读到第 1 代，替换后读到第 2 代。扫描测试对象，未发现四个合成明文标记。 |
| Windows DPAPI | 用当前 Windows 用户随机数据完成保护和解保护往返。另一用户和重装场景仍需验证。 |

验证覆盖算法组合及提交顺序，尚未接入 Note、TPM、WebView2 锁定或 SQLite，也未做掉电测试。首段实现应先覆盖 Markdown、画板、附件和快照，再引入数据库与跨设备恢复。
