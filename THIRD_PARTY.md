# 第三方组件与素材

Quiet Windows 0.2.4、源仓库（本机副本为 464d3c1）、中文指南和任务提供的 HTML 原型用于比较行为。本工程独立实现 Rust 和 Web 前端，未复制 Quiet 源文件、指南文档、字体、插图、图标或品牌图像。原工程的 MIT 许可与第三方素材各自的许可在原仓库的 LICENSE、THIRD_PARTY.md 中。这里的界面图形、程序图标及样例数据随本工程编写，字体使用 Windows 系统字体。

依赖版本与传递依赖见 [Cargo.lock](./Cargo.lock)。

| 直接依赖和运行时 | 来源与许可 |
| --- | --- |
| Tauri、tauri-build、tauri-plugin-dialog | Apache-2.0 或 MIT。 [Tauri 许可](https://github.com/tauri-apps/tauri/blob/dev/LICENSE_APACHE-2.0) · [Tauri 插件许可](https://github.com/tauri-apps/plugins-workspace/blob/v2/LICENSE_MIT) |
| serde、serde_json | Apache-2.0 或 MIT。 [serde](https://crates.io/crates/serde) · [serde_json](https://crates.io/crates/serde_json) |
| tempfile | Apache-2.0 或 MIT。 [tempfile](https://crates.io/crates/tempfile) |
| zip | MIT。用于写入和读取带 AES 加密的 ZIP。 [zip](https://crates.io/crates/zip) |
| rusqlite、内置 SQLite | rusqlite 使用 MIT，SQLite 为公有领域。 [rusqlite](https://crates.io/crates/rusqlite) · [SQLite](https://sqlite.org/copyright.html) |
| Windows WebView2 Runtime | 使用 Windows 上已有的 Microsoft Edge WebView2 Runtime。 [Microsoft WebView2](https://developer.microsoft.com/microsoft-edge/webview2/) |
| WebView2 SDK 加载器 | Windows x64 GNU 版内置微软签名的 `WebView2Loader.dll` 原始字节，来自 `Microsoft.Web.WebView2` 1.0.3800.47 的 `build/native/x64/WebView2Loader.dll`。SHA-256 为 `86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5`。 [NuGet SDK 包](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47) · [微软许可证](./ui/vendor/webview2-LICENSE.txt) |
| Mermaid 12.4.1 | 自 npm 官方发布包提取离线浏览器构建并核对 SHA-512。许可副本位于 ui/vendor/mermaid-LICENSE.txt。 [Mermaid 源码与许可](https://github.com/mermaid-js/mermaid) |
| argon2、chacha20poly1305、sha2 | Apache-2.0 或 MIT。 [RustCrypto 密码散列](https://github.com/RustCrypto/password-hashes) · [RustCrypto 认证加密](https://github.com/RustCrypto/AEADs) · [RustCrypto 散列](https://github.com/RustCrypto/hashes) |
| base64、getrandom、zeroize、fs2 | Apache-2.0 或 MIT。 [base64](https://crates.io/crates/base64) · [getrandom](https://crates.io/crates/getrandom) · [zeroize](https://crates.io/crates/zeroize) · [fs2](https://crates.io/crates/fs2) |
| reqwest、windows、windows-future、windows-sys | Apache-2.0 或 MIT。 [reqwest](https://crates.io/crates/reqwest) · [windows-rs](https://github.com/microsoft/windows-rs) |
