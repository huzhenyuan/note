//! 资料库的唯一入口：一个文件夹 = 一个资料库。
//!
//! 职责边界：
//! - 磁盘树与单个文档读写（`scan`/`listing`/`read`/`save`）
//! - 保存即产生版本历史（`.note-tauri/history/<路径哈希>/<毫秒>-<随机>`），再由 `history_retention` 裁剪
//! - 加密文件与加密资料库只在这里调度，容器格式在 `protected_file` / `vault`
//! - 数据库文件的 SQL 入口在 `database_sql`，这里只负责交出解压后的连接
//!
//! 约定：对外路径一律是相对资料库根的 `/` 分隔路径，绝对路径只出现在 `resolve`/`relative` 内部。
use quick_xml::{events::Event, Reader};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use crate::vault::{self, Vault};
use crate::protected_file::{self, Content as ProtectedContent, Version as ProtectedVersion};
use crate::file_protection::MasterKey;
use std::collections::BTreeMap;
use std::{cell::{Cell, RefCell}, time::Duration};
use crate::history_retention::{self, HistoryCleanup, HistoryRetention};

pub type Result<T> = std::result::Result<T, String>;
pub(crate) const PRIVATE: &str = ".note-tauri";
pub(crate) const EMPTY_BOARD: &str = r##"{"type":"excalidraw","version":2,"source":"note-tauri","elements":[],"appState":{"viewBackgroundColor":"#ffffff"},"files":{}}"##;
const EMPTY_TABLE: &str = r#"{"fields":["标题"],"rows":[]}"#;

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub(crate) fn is_metadata_name(name: &str) -> bool {
    name.starts_with('.') && name.ends_with("-tauri")
}

fn legacy_metadata_dir(root: &Path) -> Option<PathBuf> {
    if root.join(PRIVATE).symlink_metadata().is_ok() {
        return None;
    }
    let mut candidates = fs::read_dir(root).ok()?.filter_map(|entry| {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let name = name.to_str()?;
        let path = entry.path();
        (is_metadata_name(name) && !is_link(&path)
            && ["history", "trash"].iter().any(|part| path.join(part).is_dir()))
            .then_some(path)
    });
    let candidate = candidates.next()?;
    candidates.next().is_none().then_some(candidate)
}

pub(crate) fn clock() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

pub(crate) fn stamp(bytes: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn time_ms(time: io::Result<SystemTime>) -> u64 {
    time.ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |value| value.as_millis() as u64)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let parent = path.parent().ok_or("找不到上级文件夹")?;
    let mut file = NamedTempFile::new_in(parent).map_err(message)?;
    file.write_all(bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(message)?;
    if replace {
        file.persist(path)
    } else {
        file.persist_noclobber(path)
    }
    .map_err(message)?;
    Ok(())
}

pub fn write_export(path: &Path, bytes: &[u8]) -> Result<()> {
    if bytes.len() > 40_000_000 {
        return Err("导出数据大于 40 MB。".into());
    }
    if !matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "csv" | "png" | "svg" | "excalidraw"
    ) {
        return Err("请选择支持的导出扩展名。".into());
    }
    atomic_write(path, bytes, path.exists())
}

#[derive(Serialize)]
pub struct SelectedFile {
    name: String,
    bytes: Vec<u8>,
}

impl SelectedFile {
    pub fn read(path: &Path, image_only: bool) -> Result<Self> {
        if image_only && kind(path, false) != "image" {
            return Err("请选择 PNG、JPEG、WebP 或 GIF 图片。".into());
        }
        if fs::metadata(path).map_err(message)?.len() > 15_000_000 {
            return Err("选定文件大于 15 MB。".into());
        }
        Ok(Self {
            name: file_name(path).into(),
            bytes: fs::read(path).map_err(message)?,
        })
    }
}

/// 逐文件加密后的磁盘文件名以 `.note` 结尾。它只是加密标记，类型仍由里面的扩展名决定。
pub(crate) const NOTE_SUFFIX: &str = "note";

fn has_note_suffix(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 5 && bytes[bytes.len() - 5..].eq_ignore_ascii_case(b".note")
}

fn strip_note_suffix(name: &str) -> &str {
    if has_note_suffix(name) { &name[..name.len() - 5] } else { name }
}

/// 相对路径加/去加密标记，供命令层同步前端当前路径使用。
pub fn note_relative(relative: &str) -> String {
    if has_note_suffix(file_name(Path::new(relative))) {
        relative.to_owned()
    } else {
        format!("{relative}.{NOTE_SUFFIX}")
    }
}

pub fn plain_relative(relative: &str) -> String {
    let path = Path::new(relative);
    let name = file_name(path);
    if has_note_suffix(name) {
        let parent = relative.strip_suffix(name).unwrap_or("");
        format!("{parent}{}", strip_note_suffix(name))
    } else {
        relative.to_owned()
    }
}

/// 用于重命名/复制时保留完整扩展链：`稿件.md` -> `md`，`稿件.md.note` -> `md.note`。
fn source_extension(path: &Path) -> String {
    let name = file_name(path);
    if has_note_suffix(name) {
        match Path::new(strip_note_suffix(name)).extension().and_then(|ext| ext.to_str()) {
            Some(ext) if !ext.is_empty() => format!("{ext}.{NOTE_SUFFIX}"),
            _ => NOTE_SUFFIX.to_owned(),
        }
    } else {
        path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_owned()
    }
}

pub(crate) fn kind(path: &Path, is_dir: bool) -> &'static str {
    if is_dir {
        return "folder";
    }
    match Path::new(strip_note_suffix(file_name(path)))
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "xml" => "doc",
        "md" | "markdown" | "mdown" => "md",
        "sqlite" => "db",
        "excalidraw" => "board",
        "png" | "jpg" | "jpeg" | "webp" | "gif" => "image",
        _ => "",
    }
}

pub(crate) fn file_name(path: &Path) -> &str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
}

pub(crate) fn display_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).into()
}

pub(crate) fn display_name(path: &Path, is_dir: bool) -> &str {
    if is_dir {
        file_name(path)
    } else {
        let name = strip_note_suffix(file_name(path));
        Path::new(name)
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
    }
}

pub(crate) fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        });
    if name.is_empty()
        || name.starts_with('.')
        || name.ends_with('.')
        || device
        || name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
    {
        return Err("名称为空，或包含 Windows 文件名不允许的字符。".into());
    }
    Ok(name)
}

pub(crate) fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[derive(Serialize)]
pub struct Entry {
    pub(crate) path: String,
    pub(crate) parent: String,
    pub(crate) name: String,
    pub(crate) kind: &'static str,
    pub(crate) modified: u64,
    pub(crate) created: u64,
    pub(crate) excerpt: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) board_preview: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) encrypted: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) global_encryption: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) locked: bool,
}

#[derive(Serialize)]
pub struct Listing {
    pub(crate) root: String,
    pub(crate) name: String,
    pub(crate) entries: Vec<Entry>,
    pub(crate) trash: Vec<Trash>,
    pub vault: bool,
    pub locked: bool,
}

#[derive(Serialize)]
pub struct Document {
    pub(crate) text: String,
    pub(crate) revision: String,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub(crate) id: String,
    pub(crate) date: u64,
}

#[derive(Serialize)]
pub struct Hit {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) excerpt: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Trash {
    pub(crate) id: String,
    pub(crate) path: String,
    pub(crate) date: u64,
}

#[derive(Serialize, Debug)]
pub struct Usage {
    pub total: u64,
    pub history: u64,
    pub versions: usize,
}

impl Usage {
    pub fn measure(root: &Path, metadata: &Path) -> Self {
        let mut total = used_bytes(root);
        if !metadata.starts_with(root) {
            total += used_bytes(metadata);
        }
        let history = metadata.join("history");
        let mut bytes = 0;
        let mut versions = 0;
        for path in files(&history) {
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
            if crate::history_retention::snapshot_date(name).is_none() {
                continue;
            }
            versions += 1;
            bytes += fs::metadata(&path).map_or(0, |meta| meta.len());
        }
        Self { total, history: bytes, versions }
    }
}

#[derive(Serialize, Debug)]
pub struct EntryUsage {
    pub total: u64,
    pub history: u64,
    pub versions: usize,
    pub encrypted: bool,
}

fn files(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if is_link(&directory) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&directory) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(ty) if ty.is_dir() && !is_link(&path) => pending.push(path),
                Ok(ty) if ty.is_file() && !is_link(&path) => found.push(path),
                _ => (),
            }
        }
    }
    found
}

fn used_bytes(root: &Path) -> u64 {
    files(root)
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .map(|meta| meta.len())
        .sum()
}

#[derive(Serialize, Deserialize)]
struct Table {
    fields: Vec<String>,
    rows: Vec<Vec<String>>,
}

pub struct Library {
    pub root: PathBuf,
    metadata_dir: Option<PathBuf>,
    vault: Option<RefCell<Vault>>,
    protected_files: RefCell<BTreeMap<PathBuf, protected_file::Unlocked>>,
    retention: Cell<HistoryRetention>,
}

impl Library {
    #[cfg(test)]
    pub fn new_recovery_code() -> Result<String> { vault::recovery_code() }

    #[cfg(test)]
    pub fn create_vault(root: PathBuf, source: &Path, home: &Path, pin: &str, recovery: &str) -> Result<(Self, usize)> {
        let (vault, skipped) = Vault::create(root.clone(), source, home, pin, recovery)?;
        Ok((Self { root, metadata_dir: None, vault: Some(RefCell::new(vault)), protected_files: RefCell::default(), retention: Cell::default() }, skipped))
    }

    pub fn is_vault(&self) -> bool { self.vault.is_some() }

    pub fn set_history_retention(&self, policy: HistoryRetention) {
        self.retention.set(policy);
    }

    pub fn clean_history(&self, listing: &Listing, master: Option<&MasterKey>) -> HistoryCleanup {
        let mut report = HistoryCleanup::default();
        let policy = self.retention.get();
        let now = clock() as u64;
        if let Some(vault) = &self.vault {
            report.record(vault.borrow_mut().prune_history(policy, now));
            return report;
        }
        let private = self.metadata_path();
        if !is_link(&private) {
            history_retention::clean_history_dirs(&private.join("history"), policy, now, &mut report);
            let trash = private.join("trash");
            if !is_link(&trash) && trash.is_dir() {
                match fs::read_dir(&trash) {
                    Ok(items) => for item in items {
                        match item {
                            Ok(item) if item.file_name().to_string_lossy().starts_with("item-") && !is_link(&item.path()) => {
                                Self::clean_trashed_history(&item.path().join("content"), master, policy, now, &mut report);
                            }
                            Ok(_) => (),
                            Err(_) => report.failures += 1,
                        }
                    },
                    Err(_) => report.failures += 1,
                }
            }
        }
        let opened = self.protected_files.borrow();
        for entry in listing.entries.iter().filter(|entry| entry.encrypted) {
            let outcome = self.resolve(&entry.path).and_then(|path| {
                if let Some(session) = opened.get(&path) {
                    session.prune(&path, &protected_file::read_bytes(&path)?, policy, now).map(Some)
                } else {
                    protected_file::prune_global(&path, master, policy, now)
                }
            });
            report.record(outcome);
        }
        report
    }

    fn clean_trashed_history(path: &Path, master: Option<&MasterKey>, policy: HistoryRetention, now: u64, report: &mut HistoryCleanup) {
        if is_link(path) { return; }
        if path.is_dir() {
            match fs::read_dir(path) {
                Ok(children) => for child in children {
                    match child {
                        Ok(child) => Self::clean_trashed_history(&child.path(), master, policy, now, report),
                        Err(_) => report.failures += 1,
                    }
                },
                Err(_) => report.failures += 1,
            }
        } else if path.is_file() && protected_file::protected(path) {
            report.record(protected_file::prune_global(path, master, policy, now));
        }
    }

    pub fn unlock_vault(&self, home: &Path, credential: &str, new_pin: Option<&str>) -> Result<()> {
        let mut vault = self.vault.as_ref().ok_or("当前资料库未加密。")?.borrow_mut();
        vault.unlock(home, credential, new_pin)?;
        let _ = vault.prune_history(self.retention.get(), clock() as u64);
        Ok(())
    }

    pub fn lock_vault(&self) -> bool {
        let mut files = self.protected_files.borrow_mut();
        let had_files = !files.is_empty();
        files.clear();
        let Some(vault) = &self.vault else { return had_files };
        let mut vault = vault.borrow_mut();
        let unlocked = !vault.is_locked();
        vault.lock();
        unlocked || had_files
    }

    pub fn touch_vault(&self) {
        if let Some(vault) = &self.vault { vault.borrow_mut().touch(); }
        for file in self.protected_files.borrow_mut().values_mut() { file.touched = std::time::Instant::now(); }
    }

    pub fn lock_idle_vault(&self, idle: Duration) -> bool {
        let mut files = self.protected_files.borrow_mut();
        let previous = files.len();
        files.retain(|_, file| file.touched.elapsed() < idle);
        previous != files.len() || self.vault.as_ref().is_some_and(|vault| vault.borrow_mut().lock_due(idle))
    }

    #[cfg(test)]
    pub fn enable_file_encryption(&self, relative: &str, revision: &str, home: &Path, pin: &str, recovery: &str) -> Result<usize> {
        self.encrypt_document(relative, revision, |path, bytes, content| protected_file::enable(path, bytes, content, home, pin, recovery))
    }

    pub fn encrypt_with_master(&self, relative: &str, revision: &str, master: &MasterKey) -> Result<usize> {
        self.encrypt_document(relative, revision, |path, bytes, content| protected_file::enable_global(path, bytes, content, master))
    }

    pub(crate) fn portable_content(&self, path: &Path, bytes: &[u8], master: Option<&MasterKey>) -> Result<ProtectedContent> {
        if let Some(master) = master {
            if let Ok(content) = protected_file::read_global(bytes, master) { return Ok(content); }
        }
        self.protected_files.borrow().get(path)
            .ok_or_else(|| "此文件需要原来的加密配置。请先解锁或迁移旧版加密后重试。".to_owned())?
            .load(bytes)
    }

    fn encrypt_document(&self, relative: &str, revision: &str, seal: impl FnOnce(&Path, &[u8], &ProtectedContent) -> Result<()>) -> Result<usize> {
        if self.is_vault() { return Err("旧版加密资料库内无需单独加密。".into()); }
        let path = self.resolve(relative)?;
        let resource = kind(&path, false);
        if !matches!(resource, "md" | "doc" | "board" | "db") { return Err("请选择文档、画板或数据库。".into()); }
        if protected_file::protected(&path) { return Err("此文件已经加密。".into()); }
        let target = path.with_file_name(format!("{}.{}", file_name(&path), NOTE_SUFFIX));
        if target != path && target.symlink_metadata().is_ok() { return Err("已有同名的加密文件，无法重命名。".into()); }
        let database_guard = if resource == "db" { Some(protected_file::guard_database(&path)?) } else { None };
        let bytes = protected_file::read_bytes(&path)?;
        if stamp(&bytes) != revision { return Err("文件已从外部变更，请重新打开后重试。".into()); }
        let text = if resource == "db" {
            database_connection_text(&database_memory(&bytes)?)?;
            protected_file::encode_database(&bytes)
        } else {
            std::str::from_utf8(&bytes).map_err(message)?.to_owned()
        };
        let history_folder = self.history_folder(&path)?;
        let mut history = Vec::new();
        let mut migrated = Vec::new();
        let mut total = text.len();
        if history_folder.is_dir() {
            for item in fs::read_dir(&history_folder).map_err(message)? {
                let item = item.map_err(message)?;
                let snapshot = item.path();
                let id = file_name(&snapshot).to_owned();
                let Some(date) = id.split_once('-').and_then(|(date, _)| date.parse().ok()) else { continue };
                if is_link(&snapshot) || !item.file_type().map_err(message)?.is_file() {
                    return Err("历史版本不是普通文件，未修改文档。".into());
                }
                let text = fs::read_to_string(&snapshot).map_err(message)?;
                total += text.len();
                if total > 32 * 1024 * 1024 { return Err("正文及历史超过加密容量。".into()); }
                history.push(ProtectedVersion { id, date, text });
                migrated.push(snapshot);
            }
        }
        history.sort_by(|a,b| a.id.cmp(&b.id));
        drop(database_guard);
        seal(&path, &bytes, &ProtectedContent { text, history })?;
        if target != path { move_new(&path, &target)?; }
        let unreplaced = migrated.into_iter().filter(|path| fs::remove_file(path).is_err()).count();
        Ok(unreplaced)
    }

    pub fn unlock_file(&self, relative: &str, home: &Path, credential: &str, new_pin: Option<&str>) -> Result<()> {
        let path = self.resolve(relative)?;
        let unlocked = protected_file::unlock(&path, home, credential, new_pin)?;
        if let Ok(bytes) = protected_file::read_bytes(&path) {
            let _ = unlocked.prune(&path, &bytes, self.retention.get(), clock() as u64);
        }
        self.protected_files.borrow_mut().insert(path, unlocked);
        Ok(())
    }

    pub fn unlock_with_master(&self, relative: &str, master: &MasterKey) -> Result<()> {
        let path = self.resolve(relative)?;
        let unlocked = protected_file::unlock_global(&path, master)?;
        if let Ok(bytes) = protected_file::read_bytes(&path) {
            let _ = unlocked.prune(&path, &bytes, self.retention.get(), clock() as u64);
        }
        self.protected_files.borrow_mut().insert(path, unlocked);
        Ok(())
    }

    pub fn migrate_file_protection(&self, relative: &str, home: &Path, old_pin: &str, master: &MasterKey) -> Result<()> {
        let path = self.resolve(relative)?;
        // resolve 可能已经落到 `.note` 文件上，避免重复追加后缀。
        let name = file_name(&path);
        let target = if has_note_suffix(name) {
            path.clone()
        } else {
            path.with_file_name(format!("{}.{}", name, NOTE_SUFFIX))
        };
        if target != path && target.symlink_metadata().is_ok() {
            return Err("已有同名的加密文件，无法重命名。".into());
        }
        protected_file::migrate(&path, home, old_pin, master)?;
        if target != path { move_new(&path, &target)?; }
        self.protected_files.borrow_mut().remove(&path);
        Ok(())
    }

    pub fn lock_file(&self, relative: &str) -> Result<()> {
        let path = self.resolve(relative)?;
        self.protected_files.borrow_mut().remove(&path);
        Ok(())
    }

    #[cfg(test)]
    pub fn disable_file_encryption(&self, relative: &str, home: &Path, pin: &str) -> Result<()> {
        self.restore_document(relative, |path, history| protected_file::disable(path, history, home, pin))
    }

    pub fn decrypt_with_master(&self, relative: &str, master: &MasterKey) -> Result<()> {
        self.restore_document(relative, |path, history| protected_file::disable_global(path, history, master))
    }

    pub(crate) fn decrypt_trashed_for_export(&self, item: &Path, document: &Path, master: &MasterKey) -> Result<()> {
        let target = self.portable_trash_destination(item, document)?;
        protected_file::disable_global(document, &self.history_folder(&target)?, master)?;
        // 明文导出与直接解密保持一致：回收站里的文件也去掉 `.note`，并同步记录中的路径。
        let plain = document.with_file_name(strip_note_suffix(file_name(document)).to_owned());
        if plain != document {
            move_new(document, &plain)?;
            let record = item.join("item.json");
            let mut entry: Trash = serde_json::from_slice(&fs::read(&record).map_err(message)?).map_err(message)?;
            entry.path = plain_relative(&entry.path);
            atomic_write(&record, &serde_json::to_vec(&entry).map_err(message)?, true)?;
        }
        Ok(())
    }

    pub(crate) fn portable_trash_destination(&self, item: &Path, document: &Path) -> Result<PathBuf> {
        let entry: Trash = serde_json::from_slice(&fs::read(item.join("item.json")).map_err(message)?).map_err(message)?;
        let contents = item.join("content");
        let relative = document.strip_prefix(&contents).map_err(message)?;
        if relative.as_os_str().is_empty() { self.restore_destination(&entry) }
        else { Ok(self.restore_destination(&entry)?.join(relative)) }
    }

    fn restore_document(&self, relative: &str, restore: impl FnOnce(&Path, &Path) -> Result<()>) -> Result<()> {
        if self.is_vault() { return Err("此入口适用于普通资料库中的加密文件。".into()); }
        let path = self.resolve(relative)?;
        let target = path.with_file_name(strip_note_suffix(file_name(&path)).to_owned());
        if target != path && target.symlink_metadata().is_ok() { return Err("已有同名明文文件，无法取消加密。".into()); }
        let history = self.history_folder(&path)?;
        restore(&path, &history)?;
        if target != path { move_new(&path, &target)?; }
        self.protected_files.borrow_mut().remove(&path);
        Ok(())
    }

    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root).map_err(message)?;
        Self::open_existing(&root)
    }

    pub fn open_existing(root: &Path) -> Result<Self> {
        let root = root.canonicalize().map_err(message)?;
        if !root.metadata().map_err(message)?.is_dir() {
            return Err("请选择资料库文件夹。".into());
        }
        let vault = root.join(vault::STORAGE).symlink_metadata().is_ok().then(|| RefCell::new(Vault::locked(root.clone())));
        let metadata_dir = legacy_metadata_dir(&root);
        Ok(Self {
            root, metadata_dir, vault, protected_files: RefCell::default(), retention: Cell::default(),
        })
    }

    pub fn standalone(path: &Path, metadata: &Path) -> Result<(Self, String)> {
        let source = path.canonicalize().map_err(message)?;
        if !source.is_file() || kind(&source, false) != "md" {
            return Err("请选择 Markdown 文件。".into());
        }
        let mut library = Self::open(source.parent().ok_or("文件没有所在目录。")?.into())?;
        let key = stamp(library.root.to_string_lossy().as_bytes());
        library.metadata_dir = Some(metadata.join(key));
        let relative = library.relative(&source)?;
        library.resolve(&relative)?;
        Ok((library, relative))
    }

    pub fn selected_listing(&self, paths: &[String]) -> Result<Listing> {
        let mut entries = Vec::new();
        for relative in paths {
            let path = self.resolve(relative)?;
            let metadata = path.metadata().map_err(message)?;
            entries.push(Entry {
                path: relative.clone(),
                parent: String::new(),
                name: display_name(&path, false).into(),
                kind: "md",
                modified: time_ms(metadata.modified()),
                created: time_ms(metadata.created()),
                excerpt: String::new(),
                board_preview: false,
                encrypted: protected_file::protected(&path), locked: protected_file::protected(&path),
                global_encryption: protected_file::uses_global_key(&path),
            });
        }
        Ok(Listing {
            root: display_path(&self.root),
            name: "Markdown".into(),
            entries,
            trash: Vec::new(), vault: false, locked: false,
        })
    }

    fn relative(&self, path: &Path) -> Result<String> {
        Ok(path
            .strip_prefix(&self.root)
            .map_err(message)?
            .to_string_lossy()
            .replace('\\', "/"))
    }

    fn resolve(&self, relative: &str) -> Result<PathBuf> {
        let mut path = self.root.clone();
        let embedded_db = kind(Path::new(relative), false) == "db";
        for part in Path::new(relative).components() {
            let Component::Normal(name) = part else {
                return Err("无效的资料库路径。".into());
            };
            if (name.to_string_lossy().starts_with('.') && !(embedded_db && name == ".assets"))
                || name.to_string_lossy().contains(':')
            {
                return Err("无效的资料库路径。".into());
            }
            path.push(name);
            match path.symlink_metadata() {
                Ok(_) => {
                    if !path
                        .canonicalize()
                        .map_err(message)?
                        .starts_with(&self.root)
                        || is_link(&path)
                    {
                        return Err("无法通过资料库访问链接或重解析点。".into());
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(message(error)),
            }
        }
        // 加密文件改名加 `.note` 后，历史记录/偏好里的旧路径仍然指向同一份密文。
        if !path.exists() {
            let noted = path.with_file_name(format!("{}.{}", file_name(&path), NOTE_SUFFIX));
            if noted.is_file() && !is_link(&noted) { return Ok(noted); }
        }
        Ok(path)
    }

    fn folder(&self, relative: &str) -> Result<PathBuf> {
        let path = self.resolve(relative)?;
        if path.is_dir() {
            Ok(path)
        } else {
            Err("文件夹已不存在。".into())
        }
    }

    fn history_folder(&self, path: &Path) -> Result<PathBuf> {
        let base = self.private()?.join("history");
        // 加密后文件名多了 `.note`，历史桶仍沿用加密前的相对路径，取消加密时能原样取回。
        let relative = plain_relative(&self.relative(path)?);
        let folder = base.join(stamp(relative.as_bytes()));
        if is_link(&base) || is_link(&folder) { return Err("版本历史目录不可用。".into()); }
        Ok(folder)
    }

    pub fn metadata_path(&self) -> PathBuf {
        self.metadata_dir.clone().unwrap_or_else(|| self.root.join(PRIVATE))
    }

    /// 单个条目的占用：文件自身字节，加上该文件的明文历史快照。
    /// 加密文件的正文和历史同在一个容器里，历史无法单独计量，按整体计入 total。
    pub fn entry_usage(&self, relative: &str) -> Result<EntryUsage> {
        let path = self.resolve(relative)?;
        let encrypted = protected_file::protected(&path);
        let meta = path.symlink_metadata().map_err(message)?;
        let total = if meta.is_dir() { used_bytes(&path) } else { meta.len() };
        if encrypted || meta.is_dir() {
            return Ok(EntryUsage { total, history: 0, versions: 0, encrypted });
        }
        let folder = self
            .metadata_path()
            .join("history")
            .join(stamp(self.relative(&path)?.as_bytes()));
        let mut history = 0;
        let mut versions = 0;
        if let Ok(items) = fs::read_dir(&folder) {
            for item in items.flatten() {
                let name = item.file_name();
                if crate::history_retention::snapshot_date(&name.to_string_lossy()).is_none() {
                    continue;
                }
                if let Ok(meta) = item.metadata() {
                    if meta.is_file() {
                        versions += 1;
                        history += meta.len();
                    }
                }
            }
        }
        Ok(EntryUsage { total, history, versions, encrypted })
    }

    fn private(&self) -> Result<PathBuf> {
        let directory = self.metadata_path();
        if is_link(&directory) {
            return Err("原型数据目录不可用。".into());
        }
        fs::create_dir_all(&directory).map_err(message)?;
        Ok(directory)
    }

    pub fn seed(&self) -> Result<()> {
        if self.is_vault() { return Ok(()); }
        if fs::read_dir(&self.root).map_err(message)?.next().is_some() {
            return Ok(());
        }
        fs::create_dir(self.root.join("文档")).map_err(message)?;
        for (folder, resource, name) in [
            ("文档", "doc", "欢迎使用 Note"),
            ("文档", "doc", "写作与整理"),
            ("文档", "md", "Markdown 示例"),
            ("", "board", "规划一次旅行"),
            ("", "db", "阅读清单"),
        ] {
            let target = self.create(folder, resource, name)?;
            let current = self.read(&target)?;
            let text = match name {
                "欢迎使用 Note" => "<title>欢迎使用 Note</title>\n<p>在这里写笔记、整理资料和记录想法。</p>\n<p>在正文输入 /，插入标题、列表、任务或表格。</p>",
                "写作与整理" => "<title>写作与整理</title>\n<h1>本周计划</h1>\n<p>把目标拆成几个具体的任务，再把笔记归入文件夹。</p>\n<p>按 Ctrl+J 搜索资料库，按 Ctrl+F 查找正文。</p>",
                "Markdown 示例" => "---\ntags: [示例, markdown]\n---\n\n# 一个普通的 Markdown 文件\n\n- [x] 打开资料库\n- [ ] 写下第一条想法\n",
                "规划一次旅行" => include_str!("seed-board.json"),
                _ => r#"{"fields":["书名","作者","状态","评分"],"rows":[["思考，快与慢","丹尼尔·卡尼曼","已读完","★★★★★"],["设计心理学","唐纳德·诺曼","在读","★★★★★"],["人月神话","弗雷德里克·布鲁克斯","未开始","★★★★"],["深度工作","卡尔·纽波特","在读","★★★★"]]}"#,
            };
            if resource == "db" {
                let sample: Table = serde_json::from_str(text).map_err(message)?;
                crate::database::write(
                    &self.resolve(&target)?,
                    &initial_book(sample),
                    Some(&current.revision),
                )?;
            } else {
                self.write(&self.resolve(&target)?, text, &current.revision, false)?;
            }
        }
        Ok(())
    }

    /// 旧版本或改名失败残留的密文仍以明文扩展名结尾；扫描时补上 `.note`，
    /// 让磁盘上的密文始终带加密标记，避免被外部工具当作文档误改。
    fn mark_encrypted(&self, path: &Path) -> PathBuf {
        if has_note_suffix(file_name(path))
            || is_link(path)
            || !path.is_file()
            || !protected_file::protected(path)
            || !matches!(kind(path, false), "md" | "doc" | "board" | "db")
        {
            return path.to_owned();
        }
        let target = path.with_file_name(format!("{}.{}", file_name(path), NOTE_SUFFIX));
        if target.symlink_metadata().is_ok() || move_new(path, &target).is_err() {
            return path.to_owned();
        }
        let mut files = self.protected_files.borrow_mut();
        if let Some(session) = files.remove(path) {
            files.insert(target.clone(), session);
        }
        target
    }

    fn scan(&self, folder: &Path, entries: &mut Vec<Entry>) -> Result<()> {
        for item in fs::read_dir(folder).map_err(message)? {
            let item = item.map_err(message)?;
            let path = item.path();
            if file_name(&path).starts_with('.')
                || is_link(&path)
                || path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("assets"))
                    && path.is_dir()
            {
                continue;
            }
            let metadata = item.metadata().map_err(message)?;
            let resource = kind(&path, metadata.is_dir());
            if resource.is_empty() {
                continue;
            }
            let path = if metadata.is_file() { self.mark_encrypted(&path) } else { path };
            let encrypted = matches!(resource, "md" | "doc" | "board" | "db") && protected_file::protected(&path);
            let locked = encrypted && !self.protected_files.borrow().contains_key(&path);
            let size = metadata.len();
            let (excerpt, board_preview) = match resource {
                "doc" if !encrypted && size <= 1_000_000 => fs::read_to_string(&path)
                    .map(|body| {
                        let (text, has_board) = document_text(&body);
                        (text.chars().take(170).collect(), has_board)
                    })
                    .unwrap_or_default(),
                "doc" | "board" if !encrypted => (String::new(), true),
                "md" if !encrypted && size <= 1_000_000 => fs::read_to_string(&path)
                    .map(|body| (plain(&body, resource).chars().take(170).collect(), false))
                    .unwrap_or_default(),
                _ => (String::new(), false),
            };
            entries.push(Entry {
                path: self.relative(&path)?,
                parent: self.relative(folder)?,
                name: display_name(&path, metadata.is_dir()).into(),
                kind: resource,
                modified: time_ms(metadata.modified()),
                created: time_ms(metadata.created()),
                excerpt,
                board_preview,
                encrypted, locked, global_encryption: encrypted && protected_file::uses_global_key(&path),
            });
            if metadata.is_dir() {
                self.scan(&path, entries)?;
            }
        }
        Ok(())
    }

    pub fn listing(&self) -> Result<Listing> {
        if let Some(vault) = &self.vault { return vault.borrow().listing(); }
        let mut entries = Vec::new();
        self.scan(&self.root, &mut entries)?;
        Ok(Listing {
            root: self
                .root
                .to_string_lossy()
                .trim_start_matches(r"\\?\")
                .into(),
            name: file_name(&self.root).into(),
            entries,
            trash: self.trash()?, vault: false, locked: false,
        })
    }

    pub fn read(&self, relative: &str) -> Result<Document> {
        if let Some(vault) = &self.vault { return vault.borrow().read(relative); }
        let path = self.resolve(relative)?;
        if protected_file::protected(&path) {
            let files = self.protected_files.borrow();
            let file = files.get(&path).ok_or(protected_file::LOCKED)?;
            let bytes = protected_file::read_bytes(&path)?;
            let content = file.load(&bytes)?;
            let text = if kind(&path, false) == "db" {
                database_connection_text(&database_memory(&protected_file::decode_database(&content.text)?)?)?
            } else { content.text.clone() };
            return Ok(Document { text, revision: protected_file::revision(&bytes) });
        }
        let bytes = fs::read(&path).map_err(message)?;
        let resource = kind(&path, false);
        let revision = if resource == "db" {
            crate::database::revision(&path, &bytes)?
        } else {
            stamp(&bytes)
        };
        let text = match resource {
            "db" => database_text(&path)?,
            "image" => return Err("图片，请从图片查看器打开。".into()),
            "md" | "doc" | "board" => String::from_utf8(bytes.clone()).map_err(message)?,
            _ => return Err("此文件类型不受支持。".into()),
        };
        Ok(Document { text, revision })
    }

    pub fn image(&self, relative: &str) -> Result<Vec<u8>> {
        if let Some(vault) = &self.vault { return vault.borrow().image(relative); }
        let path = self.resolve(relative)?;
        if kind(&path, false) != "image" || fs::metadata(&path).map_err(message)?.len() > 40_000_000
        {
            return Err("图片格式不受支持，或大于 40 MB。".into());
        }
        fs::read(path).map_err(message)
    }

    pub fn put_markdown_asset(&self, document: &str, name: &str, bytes: &[u8]) -> Result<String> {
        if let Some(vault) = &self.vault { return vault.borrow_mut().put_asset(document, name, bytes); }
        let path = self.resolve(document)?;
        if !path.is_file() || !matches!(kind(&path, false), "md" | "db") || bytes.len() > 15_000_000
        {
            return Err("无法保存此 Markdown 附件。".into());
        }
        let name = valid_name(name)?;
        // 附件目录跟随显示名，加密前后的 `稿件.md` / `稿件.md.note` 共用同一目录。
        let folder = path.with_file_name(format!("{}.assets", display_name(&path, false)));
        if is_link(&folder) {
            return Err("附件目录是链接，请选择其他文档。".into());
        }
        fs::create_dir_all(&folder).map_err(message)?;
        let (stem, extension) = name.rsplit_once('.').map_or((name, ""), |(a, b)| (a, b));
        for index in 1..=999 {
            let suffix = if index == 1 {
                String::new()
            } else {
                format!(" {index}")
            };
            let file = if extension.is_empty() {
                format!("{stem}{suffix}")
            } else {
                format!("{stem}{suffix}.{extension}")
            };
            let target = folder.join(&file);
            if target.exists() {
                continue;
            }
            atomic_write(&target, bytes, false)?;
            return Ok(format!("{}/{file}", file_name(&folder)));
        }
        Err("同名附件过多。".into())
    }

    pub fn markdown_image(&self, document: &str, url: &str) -> Result<Vec<u8>> {
        if let Some(vault) = &self.vault { return vault.borrow().markdown_image(document, url); }
        let document = self.resolve(document)?;
        let mut path = document
            .parent()
            .ok_or("找不到 Markdown 所在目录。")?
            .to_path_buf();
        if Path::new(url)
            .components()
            .next()
            .is_some_and(|part| part.as_os_str() == ".assets")
            && !path.join(".assets").is_dir()
        {
            path = self.root.clone();
        }
        for component in Path::new(url).components() {
            match component {
                Component::CurDir => (),
                Component::ParentDir if path != self.root => {
                    path.pop();
                }
                Component::Normal(name)
                    if !name.to_string_lossy().contains(':')
                        && (name == ".assets" || !name.to_string_lossy().starts_with('.')) =>
                {
                    path.push(name);
                    if is_link(&path) {
                        return Err("无法打开链接目录中的图片。".into());
                    }
                }
                _ => return Err("图片不在当前资料库中。".into()),
            }
        }
        if kind(&path, false) != "image"
            || !path.is_file()
            || fs::metadata(&path).map_err(message)?.len() > 15_000_000
        {
            return Err("无法读取此图片。".into());
        }
        fs::read(path).map_err(message)
    }

    pub fn save(&self, relative: &str, text: &str, revision: &str) -> Result<String> {
        if let Some(vault) = &self.vault { return vault.borrow_mut().save(relative, text, revision, self.retention.get()); }
        let path = self.resolve(relative)?;
        if protected_file::protected(&path) {
            let bytes = protected_file::read_bytes(&path)?;
            if protected_file::revision(&bytes) != revision { return Err("文件已从外部变更，请重新打开后重试。".into()); }
            let files = self.protected_files.borrow();
            let file = files.get(&path).ok_or(protected_file::LOCKED)?;
            if kind(&path, false) == "db" {
                return file.save_with(&path, &bytes, self.retention.get(), |stored| {
                    let mut db = database_memory(&protected_file::decode_database(stored)?)?;
                    let previous = database_connection_text(&db)?;
                    let incoming: serde_json::Value = serde_json::from_str(text).map_err(message)?;
                    if serde_json::from_str::<serde_json::Value>(&previous).map_err(message)? == incoming {
                        return Ok(None);
                    }
                    if incoming.get("sheets").is_some() {
                        crate::database::write_connection(&mut db, &serde_json::from_value(incoming).map_err(message)?, || Ok(()))?;
                    } else {
                        write_table_connection(&mut db, &serde_json::from_value(incoming).map_err(message)?, || Ok(()))?;
                    }
                    let saved = db.serialize("main").map_err(message)?;
                    Ok(Some((protected_file::encode_database(&saved), previous)))
                });
            }
            return file.save(&path,&bytes,text,self.retention.get());
        }
        self.write(&path, text, revision, true)
    }

    pub fn database_sql(&self, relative: &str, sql: &str, allow_write: bool, expected: Option<&str>) -> Result<crate::database_sql::SqlResult> {
        use crate::database_sql::{execute, SqlResult};
        use rusqlite::{OpenFlags, TransactionBehavior};

        if self.vault.is_some() { return Err("旧版加密资料库需要先迁移，才能使用 SQL。".into()); }
        let path = self.resolve(relative)?;
        if kind(&path, false) != "db" { return Err("请选择 SQLite 数据库。".into()); }
        let check_revision = |actual: &str| {
            if expected.is_some_and(|revision| revision != actual) {
                Err("数据库已修改，请重新打开后执行 SQL。".to_owned())
            } else { Ok(()) }
        };

        if protected_file::protected(&path) {
            let bytes = protected_file::read_bytes(&path)?;
            check_revision(&protected_file::revision(&bytes))?;
            let files = self.protected_files.borrow();
            let file = files.get(&path).ok_or(protected_file::LOCKED)?;
            let content = file.load(&bytes)?;
            let mut db = database_memory(&protected_file::decode_database(&content.text)?)?;
            let transaction = db.transaction().map_err(message)?;
            let previous = allow_write.then(|| database_connection_text(&transaction)).transpose()?;
            let (statements, written) = execute(&transaction, sql, allow_write)?;
            let revision = if written {
                database_connection_text(&transaction)?;
                transaction.commit().map_err(message)?;
                let saved = db.serialize("main").map_err(message)?;
                let previous = previous.ok_or("无法读取数据库的现有版本。")?;
                file.save_with(&path, &bytes, self.retention.get(), |_| {
                    Ok(Some((protected_file::encode_database(&saved), previous)))
                })?
            } else { protected_file::revision(&bytes) };
            return Ok(SqlResult { statements, written, revision });
        }

        let flags = if allow_write { OpenFlags::SQLITE_OPEN_READ_WRITE } else { OpenFlags::SQLITE_OPEN_READ_ONLY };
        let mut db = Connection::open_with_flags(&path, flags).map_err(message)?;
        db.busy_timeout(Duration::from_secs(2)).map_err(message)?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;").map_err(message)?;
        let behavior = if allow_write { TransactionBehavior::Immediate } else { TransactionBehavior::Deferred };
        let transaction = db.transaction_with_behavior(behavior).map_err(message)?;
        check_revision(&crate::database::revision(&path, &fs::read(&path).map_err(message)?)?)?;
        let previous = allow_write.then(|| database_connection_text(&transaction).ok()).flatten();
        let (statements, written) = execute(&transaction, sql, allow_write)?;
        if let Some(previous) = previous.filter(|_| written) {
            database_connection_text(&transaction).map_err(|error| format!("修改会使 Note 的数据库视图无法读取：{error}"))?;
            self.with_snapshot(&path, previous.as_bytes(), true, || transaction.commit().map_err(message))?;
        } else {
            transaction.commit().map_err(message)?;
        }
        drop(db);
        let revision = crate::database::revision(&path, &fs::read(&path).map_err(message)?)?;
        Ok(SqlResult { statements, written, revision })
    }

    fn write(&self, path: &Path, text: &str, revision: &str, snapshots: bool) -> Result<String> {
        let current = fs::read(path).map_err(message)?;
        let resource = kind(path, false);
        let actual = if resource == "db" {
            crate::database::revision(path, &current)?
        } else {
            stamp(&current)
        };
        if actual != revision {
            return Err("文件已在磁盘上修改，请重新载入或保存恢复副本。".into());
        }
        if fs::metadata(path)
            .map_err(message)?
            .permissions()
            .readonly()
        {
            return Err("文件是只读的，请检查权限后重试。".into());
        }
        match resource {
            "db" => {
                let previous = database_text(path)?;
                let incoming: serde_json::Value = serde_json::from_str(text).map_err(message)?;
                if serde_json::from_str::<serde_json::Value>(&previous).map_err(message)? == incoming {
                    return Ok(revision.into());
                }
                self.with_snapshot(path, previous.as_bytes(), snapshots, || {
                    write_database(path, text, Some(revision))
                })?;
                crate::database::revision(path, &fs::read(path).map_err(message)?)
            }
            "md" | "doc" | "board" => {
                if current == text.as_bytes() {
                    return Ok(revision.into());
                }
                self.with_snapshot(path, &current, snapshots, || {
                    if stamp(&fs::read(path).map_err(message)?) != revision {
                        return Err("保存期间磁盘文件发生了变化。".into());
                    }
                    atomic_write(path, text.as_bytes(), true)
                })?;
                Ok(stamp(text.as_bytes()))
            }
            _ => Err("此文件类型不受支持。".into()),
        }
    }

    fn with_snapshot(&self, path: &Path, previous: &[u8], enabled: bool, save: impl FnOnce() -> Result<()>) -> Result<()> {
        if !enabled {
            return save();
        }
        let time = clock() as u64;
        let directory = self.history_folder(path)?;
        fs::create_dir_all(&directory).map_err(message)?;
        let mut snapshot = tempfile::Builder::new()
            .prefix(&format!("{time}-"))
            .tempfile_in(&directory)
            .map_err(message)?;
        snapshot.write_all(previous).and_then(|_| snapshot.as_file().sync_all()).map_err(message)?;
        let (_, saved_snapshot) = snapshot.keep().map_err(message)?;
        if let Err(error) = save() {
            let _ = fs::remove_file(saved_snapshot);
            return Err(error);
        }
        history_retention::clean_bucket(&directory, self.retention.get(), time, &mut HistoryCleanup::default());
        Ok(())
    }

    pub fn history(&self, relative: &str) -> Result<Vec<Snapshot>> {
        if let Some(vault) = &self.vault { return vault.borrow().history(relative); }
        let path = self.resolve(relative)?;
        if protected_file::protected(&path) {
            let files = self.protected_files.borrow();
            let content = files.get(&path).ok_or(protected_file::LOCKED)?.load(&protected_file::read_bytes(&path)?)?;
            return Ok(content.snapshots());
        }
        let directory = self.history_folder(&path)?;
        if !directory.is_dir() {
            return Ok(Vec::new());
        }
        let mut history = fs::read_dir(directory)
            .map_err(message)?
            .filter_map(|entry| {
                let id = entry.ok()?.file_name().into_string().ok()?;
                let date = history_retention::snapshot_date(&id)?;
                Some(Snapshot { id, date })
            })
            .collect::<Vec<_>>();
        history.sort_by(|left, right| right.date.cmp(&left.date).then_with(|| right.id.cmp(&left.id)));
        Ok(history)
    }

    pub fn search(&self, query: &str, title_only: bool, case_sensitive: bool) -> Result<Vec<Hit>> {
        if let Some(vault) = &self.vault { return vault.borrow().search(query, title_only, case_sensitive); }
        let normalize = |text: &str| {
            if case_sensitive {
                text.to_owned()
            } else {
                text.to_lowercase()
            }
        };
        let query = normalize(query.trim());
        let mut entries = Vec::new();
        self.scan(&self.root, &mut entries)?;
        let mut matches = Vec::new();
        for entry in entries {
            if !matches!(entry.kind, "doc" | "md" | "folder" | "board" | "db") {
                continue;
            }
            let title = normalize(&entry.name).contains(&query);
            let mut excerpt = entry.excerpt;
            if !title && !title_only && !entry.encrypted && matches!(entry.kind, "doc" | "md") {
                let path = self.resolve(&entry.path)?;
                if !fs::metadata(&path).is_ok_and(|meta| meta.len() <= 8_000_000) {
                    continue;
                }
                let Ok(text) = fs::read_to_string(path) else {
                    continue;
                };
                let body = plain(&text, entry.kind);
                let Some(offset) = normalize(&body).find(&query) else {
                    continue;
                };
                let start = body.floor_char_boundary(offset.min(body.len()).saturating_sub(50));
                excerpt = body[start..].chars().take(130).collect();
            } else if !title {
                continue;
            }
            matches.push((
                !title,
                std::cmp::Reverse(entry.modified),
                Hit {
                    path: entry.path,
                    name: entry.name,
                    excerpt,
                },
            ));
        }
        matches.sort_by_key(|entry| (entry.0, entry.1));
        Ok(matches.into_iter().take(100).map(|entry| entry.2).collect())
    }

    fn create(&self, folder: &str, resource: &str, name: &str) -> Result<String> {
        let (ext, initial) = match resource {
            "doc" => (
                "xml",
                format!("<title>{}</title>\n<p></p>\n", xml_text(name)),
            ),
            "md" => ("md", String::new()),
            "db" => ("sqlite", EMPTY_TABLE.into()),
            "board" => ("excalidraw", EMPTY_BOARD.into()),
            "folder" => ("", String::new()),
            _ => return Err("无法创建该类型。".into()),
        };
        let parent = self.folder(folder)?;
        let name = valid_name(name)?;
        let file = if ext.is_empty() {
            name.into()
        } else {
            format!("{name}.{ext}")
        };
        let path = parent.join(file);
        match resource {
            "folder" => fs::create_dir(&path).map_err(message)?,
            "db" => {
                let temp = NamedTempFile::new_in(&parent).map_err(message)?;
                crate::database::write(
                    temp.path(),
                    &initial_book(serde_json::from_str(&initial).map_err(message)?),
                    None,
                )?;
                temp.persist_noclobber(&path).map_err(message)?;
            }
            _ => atomic_write(&path, initial.as_bytes(), false)?,
        }
        self.relative(&path)
    }

    pub fn import(&self, folder: &str, source: &Path) -> Result<String> {
        if let Some(vault) = &self.vault { return vault.borrow_mut().import(folder, source); }
        if kind(source, false).is_empty() || !source.is_file() {
            return Err("无法导入该文件类型。".into());
        }
        valid_name(file_name(source))?;
        let bytes = fs::read(source).map_err(message)?;
        let destination = self.folder(folder)?.join(file_name(source));
        atomic_write(&destination, &bytes, false)?;
        self.relative(&destination)
    }

    pub fn change(&self, action: &str, relative: &str, value: &str) -> Result<String> {
        if let Some(vault) = &self.vault { return vault.borrow_mut().change(action, relative, value); }
        if let Some(resource) = action.strip_prefix("create:") {
            return self.create(relative, resource, value);
        }
        if matches!(action, "restore" | "purge") {
            return self.restore(relative, action == "purge");
        }
        let path = self.resolve(relative)?;
        if path == self.root {
            return Err("无法修改资料库根目录。".into());
        }
        if protected_file::protected(&path) {
            if action == "recovery" { return Err("加密文件不能保存为明文恢复副本。".into()); }
            if action == "snapshot" {
                let files = self.protected_files.borrow();
                let content = files.get(&path).ok_or(protected_file::LOCKED)?.load(&protected_file::read_bytes(&path)?)?;
                return content.history.iter().find(|item| item.id == value).map(|item| item.text.clone()).ok_or("版本已不存在。".into());
            }
            if matches!(action, "move" | "rename" | "trash") { self.protected_files.borrow_mut().remove(&path); }
        }
        match action {
            "rename" => {
                let name = valid_name(value)?;
                let ext = if path.is_dir() { String::new() } else { source_extension(&path) };
                let target = if ext.is_empty() {
                    path.with_file_name(name)
                } else {
                    path.with_file_name(format!("{name}.{ext}"))
                };
                if target != path {
                    move_new(&path, &target)?;
                }
                self.relative(&target)
            }
            "move" => {
                let target = self.folder(value)?.join(file_name(&path));
                if target == path {
                    return self.relative(&path);
                }
                if target.starts_with(&path) {
                    return Err("不能移动到自身或其子文件夹。".into());
                }
                move_new(&path, &target)?;
                self.relative(&target)
            }
            "copy" | "recovery" => {
                if path.is_dir() {
                    return Err("请选择文件。".into());
                }
                let ext = source_extension(&path);
                if ext.is_empty() { return Err("文件格式不可用。".into()); }
                let suffix = if action == "copy" {
                    "副本"
                } else {
                    "恢复副本"
                };
                let bytes = if action == "copy" {
                    fs::read(&path).map_err(message)?
                } else {
                    value.as_bytes().to_vec()
                };
                for number in 1..=9999 {
                    let count = if number == 1 {
                        String::new()
                    } else {
                        format!(" {number}")
                    };
                    let target = path.with_file_name(format!(
                        "{} {suffix}{count}.{ext}",
                        display_name(&path, false)
                    ));
                    if target.exists() {
                        continue;
                    }
                    if action == "recovery" && ext == "sqlite" {
                        let temp = NamedTempFile::new_in(path.parent().ok_or("找不到上级文件夹")?)
                            .map_err(message)?;
                        write_database(temp.path(), value, None)?;
                        temp.persist_noclobber(&target).map_err(message)?;
                    } else {
                        atomic_write(&target, &bytes, false)?;
                    }
                    return self.relative(&target);
                }
                Err("重名副本过多。".into())
            }
            "trash" => self.discard(&path),
            "snapshot" => {
                if !is_token(value) {
                    return Err("无效的历史版本。".into());
                }
                fs::read_to_string(self.history_folder(&path)?.join(value)).map_err(message)
            }
            _ => Err("未知操作。".into()),
        }
    }

    fn trash(&self) -> Result<Vec<Trash>> {
        let directory = self.metadata_path().join("trash");
        if !directory.exists() {
            return Ok(Vec::new());
        }
        let mut entries = fs::read_dir(directory)
            .map_err(message)?
            .filter_map(|item| {
                let folder = item.ok()?.path();
                if !folder.join("content").exists() {
                    return None;
                }
                serde_json::from_slice::<Trash>(&fs::read(folder.join("item.json")).ok()?).ok()
            })
            .collect::<Vec<_>>();
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.date));
        Ok(entries)
    }

    fn discard(&self, path: &Path) -> Result<String> {
        let directory = self.private()?.join("trash");
        fs::create_dir_all(&directory).map_err(message)?;
        let temp = tempfile::Builder::new()
            .prefix("item-")
            .tempdir_in(directory)
            .map_err(message)?;
        let id = file_name(temp.path()).to_owned();
        let metadata = Trash {
            id: id.clone(),
            path: self.relative(path)?,
            date: clock() as u64,
        };
        atomic_write(
            &temp.path().join("item.json"),
            &serde_json::to_vec(&metadata).map_err(message)?,
            false,
        )?;
        move_new(path, &temp.path().join("content"))?;
        let _ = temp.keep();
        Ok(id)
    }

    fn restore(&self, id: &str, purge: bool) -> Result<String> {
        if !is_token(id) || !id.starts_with("item-") {
            return Err("无效的回收站条目。".into());
        }
        let folder = self.private()?.join("trash").join(id);
        let entry: Trash =
            serde_json::from_slice(&fs::read(folder.join("item.json")).map_err(message)?)
                .map_err(message)?;
        if purge {
            fs::remove_dir_all(folder).map_err(message)?;
            return Ok(String::new());
        }
        let target = self.restore_destination(&entry)?;
        move_new(&folder.join("content"), &target)?;
        let _ = fs::remove_dir_all(folder);
        self.relative(&target)
    }

    fn restore_destination(&self, entry: &Trash) -> Result<PathBuf> {
        let original = self.resolve(&entry.path)?;
        if original.parent().is_some_and(Path::is_dir) {
            Ok(original)
        } else {
            self.resolve(file_name(&original))
        }
    }
}

fn plain(text: &str, resource: &str) -> String {
    if resource != "doc" {
        return text.trim_start_matches('\u{feff}').trim().into();
    }
    document_text(text).0
}

fn document_text(text: &str) -> (String, bool) {
    let mut reader = Reader::from_str(text.trim_start_matches('\u{feff}'));
    let mut result = String::new();
    let mut has_board = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) if matches!(tag.local_name().as_ref(), "title" | "whiteboard") => {
                if tag.local_name().as_ref() == "whiteboard" {
                    has_board |= tag.try_get_attribute("type").ok().flatten()
                        .is_some_and(|attr| attr.value.as_ref() == "excalidraw");
                }
                if reader.read_to_end(tag.name()).is_err() { break; }
            }
            Ok(Event::Text(text)) => result.push_str(text.as_ref()),
            Ok(Event::CData(text)) => result.push_str(text.as_ref()),
            Ok(Event::GeneralRef(reference)) => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    result.push(character);
                } else if let Some(value) = quick_xml::escape::resolve_predefined_entity(reference.as_ref()) {
                    result.push_str(value);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    (result.trim().into(), has_board)
}

pub(crate) fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte))
        && name != "."
        && name != ".."
}

#[cfg(windows)]
pub(crate) fn is_link(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    path.symlink_metadata()
        .is_ok_and(|metadata| metadata.file_attributes() & 0x400 != 0)
}

#[cfg(not(windows))]
pub(crate) fn is_link(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|metadata| metadata.file_type().is_symlink())
}

#[cfg(windows)]
fn move_new(source: &Path, target: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileW(from: *const u16, to: *const u16) -> i32;
    }
    let source: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // Both paths are NUL-terminated and remain allocated for the call.
    if unsafe { MoveFileW(source.as_ptr(), target.as_ptr()) } == 0 {
        return Err(message(io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_new(source: &Path, target: &Path) -> Result<()> {
    // MoveFileW 不会覆盖已有目标，这里保持同样的语义。
    if target.symlink_metadata().is_ok() {
        return Err("目标文件已存在。".into());
    }
    std::fs::rename(source, target).map_err(message)
}

fn table_read(path: &Path) -> Result<String> {
    let connection = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(message)?;
    table_connection_text(&connection)
}

fn table_connection_text(connection: &Connection) -> Result<String> {
    use crate::database::{metadata_table, quote};
    let unsupported = || "此 SQLite 文件使用其他数据库结构，原型无法编辑。".to_owned();
    let fields_table = metadata_table(connection, "note_tauri_fields", "*_tauri_fields").map_err(message)?;
    if let Some(fields_table) = fields_table {
        if let Ok(fields) = connection.query_row(
            &format!("SELECT fields FROM {} WHERE id = 1", quote(&fields_table)),
            [],
            |row| row.get::<_, String>(0),
        ) {
            let records_table = format!("{}_records", fields_table.trim_end_matches("_fields"));
            let mut query = connection
                .prepare(&format!("SELECT cells FROM {} ORDER BY position", quote(&records_table)))
                .map_err(message)?;
            let rows = query.query_map([], |row| row.get::<_, String>(0)).map_err(message)?
                .map(|row| serde_json::from_str(&row.map_err(message)?).map_err(message))
                .collect::<Result<Vec<_>>>()?;
            return serde_json::to_string(&Table {
                fields: serde_json::from_str(&fields).map_err(message)?,
                rows,
            }).map_err(message);
        }
    }
    let state = metadata_table(connection, "note_tauri_data", "*_tauri_data")
        .map_err(message)?.ok_or_else(unsupported)?;
    connection.query_row(&format!("SELECT state FROM {} WHERE id = 1", quote(&state)), [], |row| row.get(0))
        .map_err(|_| unsupported())
}

fn initial_book(data: Table) -> crate::database::Book {
    use crate::database::{Book, Field, Record, Sheet};
    let fields = data
        .fields
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let (kind, options) = match name.as_str() {
                "状态" => (
                    "single_select",
                    serde_json::json!({"options": [
                        {"id": 2001, "name": "未开始", "color": 0},
                        {"id": 2002, "name": "在读", "color": 1},
                        {"id": 2003, "name": "已读完", "color": 2}
                    ]}),
                ),
                "评分" => ("rating", serde_json::json!({})),
                _ => ("text", serde_json::json!({})),
            };
            Field {
                id: index as u64 + 2,
                name: name.clone(),
                kind: kind.into(),
                options,
                description: String::new(),
            }
        })
        .collect::<Vec<_>>();
    let records = data
        .rows
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let values = fields
                .iter()
                .zip(row)
                .map(|(field, text)| {
                    let value = if field.kind == "rating" {
                        serde_json::Value::from(text.chars().filter(|ch| *ch == '★').count())
                    } else {
                        serde_json::Value::from(text)
                    };
                    (field.id, value)
                })
                .collect();
            Record {
                id: (1 << 24) + index as u64,
                auto: index as u64 + 1,
                created: String::new(),
                updated: String::new(),
                values,
            }
        })
        .collect::<Vec<_>>();
    Book {
        sheets: vec![Sheet {
            id: 1,
            name: "main".into(),
            next_auto: records.len() as u64 + 1,
            fields,
            records,
            config: serde_json::json!({}),
        }],
    }
}

fn database_text(path: &Path) -> Result<String> {
    match crate::database::read(path)? {
        Some(book) => Ok(book),
        None => table_read(path),
    }
}

fn database_connection_text(connection: &Connection) -> Result<String> {
    match crate::database::read_connection(connection)? {
        Some(book) => Ok(book),
        None => table_connection_text(connection),
    }
}

fn database_memory(image: &[u8]) -> Result<Connection> {
    if image.len() < 100 || !image.starts_with(b"SQLite format 3\0") {
        return Err("加密数据库中的 SQLite 数据不可用。".into());
    }
    let mut connection = Connection::open_in_memory().map_err(message)?;
    connection.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;").map_err(message)?;
    // The SQLite image has no external journal. An in-memory connection cannot use WAL mode.
    let size = image.len();
    let image = std::io::Read::chain(std::io::Read::chain(&image[..18], &[1_u8, 1][..]), &image[20..]);
    connection.deserialize_read_exact("main", image, size, false).map_err(message)?;
    Ok(connection)
}

fn write_database(path: &Path, text: &str, revision: Option<&str>) -> Result<()> {
    let json: serde_json::Value = serde_json::from_str(text).map_err(message)?;
    if json.get("sheets").is_some() {
        return crate::database::write(
            path,
            &serde_json::from_value(json).map_err(message)?,
            revision,
        );
    }
    write_table(
        path,
        &serde_json::from_value(json).map_err(message)?,
        revision,
    )
}

fn write_table(path: &Path, table: &Table, revision: Option<&str>) -> Result<()> {
    let mut connection = Connection::open(path).map_err(message)?;
    write_table_connection(&mut connection, table, || {
        if let Some(revision) = revision {
            if crate::database::revision(path, &fs::read(path).map_err(message)?)? != revision {
                return Err("保存期间数据库发生了变化。".into());
            }
        }
        Ok(())
    })
}

fn write_table_connection(connection: &mut Connection, table: &Table, check: impl FnOnce() -> Result<()>) -> Result<()> {
    if table.fields.is_empty() || table.rows.iter().any(|row| row.len() != table.fields.len()) {
        return Err("记录列数与字段数量不匹配。".into());
    }
    let transaction = connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(message)?;
    check()?;
    crate::database::rename_metadata_table(&transaction, "note_tauri_fields", "*_tauri_fields").map_err(message)?;
    crate::database::rename_metadata_table(&transaction, "note_tauri_records", "*_tauri_records").map_err(message)?;
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS note_tauri_fields (id INTEGER PRIMARY KEY CHECK(id = 1), fields TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS note_tauri_records (position INTEGER PRIMARY KEY, cells TEXT NOT NULL);
         DELETE FROM note_tauri_records;",
    ).map_err(message)?;
    transaction.execute("INSERT INTO note_tauri_fields (id, fields) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET fields = excluded.fields",
        params![serde_json::to_string(&table.fields).map_err(message)?]).map_err(message)?;
    {
        let mut insert = transaction
            .prepare("INSERT INTO note_tauri_records (position, cells) VALUES (?1, ?2)")
            .map_err(message)?;
        for (position, row) in table.rows.iter().enumerate() {
            insert
                .execute(params![
                    position,
                    serde_json::to_string(row).map_err(message)?
                ])
                .map_err(message)?;
        }
    }
    transaction.commit().map_err(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_marks_legacy_ciphertext_files_with_note_suffix() {
        use crate::file_protection as config;
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("profile");
        let root = sandbox.path().join("library");
        config::create(&home, "测试密码七七abc").unwrap();
        let master = config::password(&home, "测试密码七七abc").unwrap();
        let library = Library::open(root.clone()).unwrap();
        let plain = library.create("", "md", "旧加密文件").unwrap();
        let path = library.resolve(&plain).unwrap();
        let body = fs::read(&path).unwrap();
        let content = protected_file::Content { text: String::from_utf8_lossy(&body).into_owned(), history: Vec::new() };
        // 模拟旧版本：密文直接写在明文扩展名上。
        protected_file::enable_global(&path, &body, &content, &master).unwrap();
        assert!(path.is_file());
        let listing = library.listing().unwrap();
        let noted = note_relative(&plain);
        assert!(root.join(&noted).is_file());
        assert!(!path.exists());
        let entry = listing.entries.iter().find(|entry| entry.name == "旧加密文件").unwrap();
        assert_eq!(entry.path, noted);
        assert!(entry.encrypted);
    }

    #[test]
    fn sql_scopes_writes_and_rolls_back_failed_scripts() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open_existing(directory.path()).unwrap();
        let path = library.root.join("example.sqlite");
        Connection::open(&path).unwrap().execute_batch("CREATE TABLE example(value TEXT); INSERT INTO example VALUES ('before');").unwrap();
        let query = library.database_sql("example.sqlite", "SELECT value FROM example;", false, None).unwrap();
        assert_eq!(serde_json::to_value(&query.statements[0]).unwrap()["rows"][0][0], "before");
        Connection::open(&path).unwrap().execute_batch(
            "CREATE TABLE \"订单'明细\" (id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT 'draft'); CREATE VIEW titles AS SELECT title FROM \"订单'明细\";",
        ).unwrap();
        let schema = library.database_sql("example.sqlite",
            r#"SELECT rowid, name, type FROM main.sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' ORDER BY name COLLATE NOCASE, name LIMIT 65 OFFSET 0;
               SELECT name, type, "notnull", dflt_value, pk, hidden
               FROM pragma_table_xinfo((SELECT name FROM main.sqlite_schema WHERE rowid=2), 'main') ORDER BY cid LIMIT 65 OFFSET 0"#,
            false, None).unwrap();
        let statements = serde_json::to_value(&schema.statements).unwrap();
        assert_eq!(statements[0]["rows"][1], serde_json::json!(["3", "titles", "view"]));
        assert_eq!(statements[1]["rows"][0], serde_json::json!(["id", "INTEGER", "0", null, "1", "0"]));
        assert_eq!(statements[1]["rows"][1], serde_json::json!(["title", "TEXT", "1", "'draft'", "0", "0"]));
        assert!(library.database_sql("example.sqlite", "UPDATE example SET value='denied';", false, None).is_err());
        assert!(library.database_sql("example.sqlite", "UPDATE example SET value='partial'; SELECT * FROM missing;", true, None).is_err());
        assert!(library.database_sql("example.sqlite", "ATTACH DATABASE ':memory:' AS other;", true, None).is_err());
        let result = library.database_sql("example.sqlite", "UPDATE example SET value='saved'; SELECT value FROM example;", true, Some(&schema.revision)).unwrap();
        assert!(result.written);
        assert_eq!(serde_json::to_value(&result.statements[1]).unwrap()["rows"][0][0], "saved");
        assert!(library.database_sql("example.sqlite", "SELECT * FROM example;", false, Some(&query.revision)).is_err());

        let managed = library.change("create:db", "", "管理表").unwrap();
        let previous = library.read(&managed).unwrap();
        let model: serde_json::Value = serde_json::from_str(&previous.text).unwrap();
        let sheet = &model["sheets"][0];
        let table = crate::database::quote(sheet["name"].as_str().unwrap());
        let column = crate::database::quote(sheet["fields"][0]["name"].as_str().unwrap());
        let sql = format!("INSERT INTO {table}(id, {column}) VALUES (100, '新行');");
        library.database_sql(&managed, &sql, true, Some(&previous.revision)).unwrap();
        assert!(library.read(&managed).unwrap().text.contains("新行"));
        let versions = library.history(&managed).unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(library.change("snapshot", &managed, &versions[0].id).unwrap(), previous.text);
    }

    #[test]
    fn display_path_preserves_windows_drive_roots_and_network_shares() {
        assert_eq!(display_path(Path::new(r"\\?\D:\")), r"D:\");
        assert_eq!(display_path(Path::new(r"\\?\UNC\server\共享")), r"\\server\共享");
        assert_eq!(display_path(Path::new(r"\\server\共享")), r"\\server\共享");
    }

    #[test]
    fn markdown_conflict_readonly_and_retry_preserve_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path().into()).unwrap();
        let path = library.create("", "md", "笔记").unwrap();
        let disk = library.resolve(&path).unwrap();
        let original = "\u{feff}---\r\ntags: [测试]\n---\r\n\r\n源文件 \t\r\n";
        let edited = original.replace("源文件", "编辑后");
        fs::write(&disk, original).unwrap();
        let opened = library.read(&path).unwrap();
        fs::write(&disk, "外部修改").unwrap();
        assert!(library
            .save(&path, &edited, &opened.revision)
            .unwrap_err()
            .contains("磁盘"));
        assert_eq!(fs::read_to_string(&disk).unwrap(), "外部修改");
        let recovery = library.change("recovery", &path, &edited).unwrap();
        assert_eq!(library.read(&recovery).unwrap().text, edited);

        let external = library.read(&path).unwrap();
        let original_permissions = disk.metadata().unwrap().permissions();
        let mut readonly = original_permissions.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&disk, readonly).unwrap();
        let rejected = library.save(&path, &edited, &external.revision);
        fs::set_permissions(&disk, original_permissions).unwrap();
        assert!(rejected.unwrap_err().contains("只读"));
        library.save(&path, &edited, &external.revision).unwrap();
        let reopened = Library::open(directory.path().into()).unwrap();
        assert_eq!(
            reopened.read(&path).unwrap().text.as_bytes(),
            edited.as_bytes()
        );
        let snapshot = reopened.history(&path).unwrap().remove(0);
        assert_eq!(
            reopened.change("snapshot", &path, &snapshot.id).unwrap(),
            "外部修改"
        );
    }

    #[test]
    fn file_changes_do_not_overwrite_existing_resources() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path().into()).unwrap();
        assert!(library.create("", "md", "CON").is_err());
        assert!(library.create("", "md", "../误操作").is_err());
        let path = library.create("", "doc", "第一个").unwrap();
        let second = library.create("", "doc", "第二个").unwrap();
        assert!(library.change("rename", &path, "第二个").is_err());
        assert!(library.read(&second).unwrap().text.contains("第二个"));
        library.create("", "folder", "目标").unwrap();
        let moved = library.change("move", &path, "目标").unwrap();
        let trash = library.change("trash", &moved, "").unwrap();
        assert!(!library.resolve(&moved).unwrap().exists());
        assert_eq!(library.listing().unwrap().trash.len(), 1);
        fs::remove_dir(library.resolve("目标").unwrap()).unwrap();
        assert_eq!(library.change("restore", &trash, "").unwrap(), path);
        assert!(library.read(&path).unwrap().text.contains("第一个"));
        assert!(library.listing().unwrap().trash.is_empty());
    }

    #[test]
    fn sqlite_record_persists_in_its_own_row_on_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path().into()).unwrap();
        let path = "阅读.sqlite".to_owned();
        write_table(
            &library.resolve(&path).unwrap(),
            &serde_json::from_str(EMPTY_TABLE).unwrap(),
            None,
        )
        .unwrap();
        let opened = library.read(&path).unwrap();
        let text =
            r#"{"fields":["书名","状态"],"rows":[["Windows 测试","在读"],["第二条","已读完"]]}"#;
        library.save(&path, text, &opened.revision).unwrap();
        let reopened = Library::open(directory.path().into()).unwrap();
        assert_eq!(reopened.read(&path).unwrap().text, text);
        assert!(reopened
            .save(&path, &opened.text, &opened.revision)
            .is_err());
        let versions = reopened.history(&path).unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(reopened.change("snapshot", &path, &versions[0].id).unwrap(), opened.text);
        let current = reopened.read(&path).unwrap();
        assert_eq!(reopened.save(&path, text, &current.revision).unwrap(), current.revision);
        assert_eq!(reopened.history(&path).unwrap().len(), 1);
        let connection = Connection::open(library.resolve(&path).unwrap()).unwrap();
        let count: u32 = connection
            .query_row("SELECT COUNT(*) FROM note_tauri_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
        drop(connection);
        reopened.set_history_retention(HistoryRetention { days: 0, latest: 1 });
        reopened.save(&path, &opened.text, &current.revision).unwrap();
        let versions = reopened.history(&path).unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(reopened.change("snapshot", &path, &versions[0].id).unwrap(), text);
        assert_eq!(reopened.read(&path).unwrap().text, opened.text);
    }

    #[test]
    fn usage_counts_library_and_history_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path().into()).unwrap();
        let path = library.create("", "md", "统计").unwrap();
        let opened = library.read(&path).unwrap();
        let saved = library.save(&path, "第一版", &opened.revision).unwrap();
        library.save(&path, "第二版", &saved).unwrap();
        let usage = Usage::measure(&library.root, &library.metadata_path());
        assert!(usage.total > 0);
        assert_eq!(usage.versions, 2);
        assert!(usage.history > 0 && usage.history < usage.total, "{usage:?}");
    }

    #[test]
    fn entry_usage_counts_only_the_opened_file() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open_existing(directory.path()).unwrap();
        let path = library.create("", "md", "统计").unwrap();
        let opened = library.read(&path).unwrap();
        let saved = library.save(&path, "第一版", &opened.revision).unwrap();
        library.save(&path, "第二版", &saved).unwrap();
        library.create("", "md", "旁的文件").unwrap();
        let usage = library.entry_usage(&path).unwrap();
        assert!(!usage.encrypted);
        assert_eq!(usage.versions, 2);
        assert!(usage.total > 0 && usage.history > 0);
        assert_eq!(usage.total, fs::metadata(library.resolve(&path).unwrap()).unwrap().len());
        let other = library.entry_usage("旁的文件.md").unwrap();
        assert_eq!(other.versions, 0);
        assert_eq!(other.history, 0);
    }

    #[test]
    fn new_database_starts_with_one_main_sheet() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open_existing(directory.path()).unwrap();
        let path = library.create("", "db", "未命名数据库").unwrap();
        let text = library.read(&path).unwrap().text;
        let book: crate::database::Book = serde_json::from_str(&text).unwrap();
        assert_eq!(book.sheets.len(), 1);
        assert_eq!(book.sheets[0].name, "main");
        assert!(book.sheets[0].records.is_empty());
        assert!(book.sheets[0].fields.iter().any(|field| field.name == "标题"));
        let connection = Connection::open(library.resolve(&path).unwrap()).unwrap();
        let total: i64 = connection
            .query_row("SELECT count(*) FROM pragma_table_info('main')", [], |row| row.get(0))
            .unwrap();
        let shown: i64 = connection
            .query_row(
                "SELECT count(*) FROM pragma_table_xinfo('main') WHERE substr(name,1,1) <> '_'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(total, 8);
        assert_eq!(shown, 2);
    }

    #[test]
    fn listing_excerpts_omit_embedded_board_data() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open_existing(directory.path()).unwrap();
        fs::write(
            library.root.join("画板文档.xml"),
            r#"<title>标题</title><p>图形 &amp; 文字</p>
<whiteboard height="360" type="excalidraw">{&quot;elements&quot;:[]}</whiteboard>
<p>画板之后</p>"#,
        ).unwrap();
        fs::write(library.root.join("画板.excalidraw"), EMPTY_BOARD).unwrap();
        fs::write(library.root.join("正文.xml"), "<p>普通正文</p>").unwrap();
        let listing = library.listing().unwrap();
        let doc = listing.entries.iter().find(|entry| entry.path == "画板文档.xml").unwrap();
        assert!(doc.board_preview);
        assert_eq!(doc.excerpt, "图形 & 文字\n\n画板之后");
        assert!(listing.entries.iter().any(|entry| entry.kind == "board" && entry.board_preview));
        assert!(listing.entries.iter().any(|entry| entry.path == "正文.xml" && !entry.board_preview));
    }

    #[test]
    fn opens_existing_metadata_and_updates_older_sqlite_tables() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open_existing(directory.path()).unwrap();
        let path = library.root.join("旧表.sqlite");
        let original = r#"{"fields":["标题"],"rows":[["之前的记录"]]}"#;
        let table = serde_json::from_str(original).unwrap();
        write_table(&path, &table, None).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "ALTER TABLE note_tauri_fields RENAME TO legacy_tauri_fields;
             ALTER TABLE note_tauri_records RENAME TO legacy_tauri_records;",
        ).unwrap();
        assert_eq!(table_connection_text(&db).unwrap(), original);
        drop(db);

        library.change("trash", "旧表.sqlite", "").unwrap();
        let old_metadata = library.root.join(".legacy-tauri");
        fs::rename(library.metadata_path(), &old_metadata).unwrap();
        let reopened = Library::open_existing(directory.path()).unwrap();
        assert_eq!(reopened.metadata_path(), old_metadata);
        let trash = reopened.listing().unwrap().trash;
        assert_eq!(trash.len(), 1);
        reopened.change("restore", &trash[0].id, "").unwrap();
        assert_eq!(table_read(&path).unwrap(), original);

        write_table(&path, &table, None).unwrap();
        let db = Connection::open(&path).unwrap();
        assert_eq!(table_connection_text(&db).unwrap(), original);
        let count: u32 = db.query_row("SELECT count(*) FROM note_tauri_records", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);
    }
}
