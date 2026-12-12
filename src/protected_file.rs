//! 单文件加密容器（魔数 `NOTEF002`）。
//!
//! 布局：112 字节头（魔数 + 文件 ID + 配置 ID + 72 字节密钥槽）+ XChaCha20-Poly1305 密文体。
//! 密钥来自设备秘密或 PIN/恢复码派生的主密钥；AAD 绑定文件 ID 与用途，防止密文被整段搬走。
//! 版本历史装在同一密文体里，所以加密文件不会在 `.note-tauri/history` 留下明文。
//! 资料库级加密不在这里，见 `vault`。
use crate::{
    credentials,
    file_protection::MasterKey,
    vault,
    workspace::{self, Result, Snapshot},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
    time::Instant,
};
use zeroize::{Zeroize, Zeroizing};
use crate::history_retention::HistoryRetention;

const MAGIC: &[u8; 8] = b"NOTEF001";
const GLOBAL_MAGIC: &[u8; 8] = b"NOTEF002";
const HEADER: usize = 184;
const GLOBAL_HEADER: usize = 112;
const PROFILE_ID: std::ops::Range<usize> = 24..40;
const GLOBAL_SLOT: std::ops::Range<usize> = 40..112;
const FILE_ID: std::ops::Range<usize> = 8..24;
const SALT: std::ops::Range<usize> = 24..40;
const PIN_SLOT: std::ops::Range<usize> = 40..112;
const RECOVERY_SLOT: std::ops::Range<usize> = 112..184;
const MAX: usize = 32 * 1024 * 1024;
const LIMIT_DOMAIN: &[u8] = b"Note.file.attempts.v1";
pub(crate) const LOCKED: &str = "文件已加密，请先解锁。";

#[derive(Serialize, Deserialize)]
pub(crate) struct Version {
    pub id: String,
    pub date: u64,
    pub text: String,
}
impl Drop for Version {
    fn drop(&mut self) {
        self.text.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Content {
    pub text: String,
    pub history: Vec<Version>,
}
impl Drop for Content {
    fn drop(&mut self) {
        self.text.zeroize();
    }
}
impl Content {
    pub fn snapshots(&self) -> Vec<Snapshot> {
        self.history
            .iter()
            .rev()
            .map(|item| Snapshot {
                id: item.id.clone(),
                date: item.date,
            })
            .collect()
    }
}

pub(crate) struct Unlocked {
    id: [u8; 16],
    key: Zeroizing<Vec<u8>>,
    pub touched: Instant,
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn aad(id: &[u8], role: &[u8]) -> Vec<u8> {
    [MAGIC.as_slice(), id, role].concat()
}
pub fn protected(path: &Path) -> bool {
    marker(path).is_some_and(|magic| &magic == MAGIC || &magic == GLOBAL_MAGIC)
}
pub fn uses_global_key(path: &Path) -> bool {
    marker(path).is_some_and(|magic| &magic == GLOBAL_MAGIC)
}
fn marker(path: &Path) -> Option<[u8; 8]> {
    let mut marker = [0; 8];
    File::open(path)
        .and_then(|mut file| file.read_exact(&mut marker))
        .ok()
        .map(|_| marker)
}
pub fn read_bytes(path: &Path) -> Result<Zeroizing<Vec<u8>>> {
    let mut bytes = Zeroizing::new(Vec::new());
    File::open(path)
        .map_err(error)?
        .take((MAX + HEADER + 41) as u64)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() > MAX + HEADER + 40 {
        return Err("文件超过 32 MiB 加密容量。".into());
    }
    Ok(bytes)
}
pub fn revision(bytes: &[u8]) -> String {
    B64.encode(Sha256::digest(bytes))
}

pub(crate) fn guard_database(path: &Path) -> Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ_AND_DELETE: u32 = 1 | 4;
        options.share_mode(SHARE_READ_AND_DELETE);
    }
    let file = options.open(path).map_err(|cause| format!("无法独占数据库写入，请关闭其他程序后重试。{cause}"))?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        match fs::symlink_metadata(Path::new(&name)) {
            Ok(_) => return Err("数据库仍有 SQLite 日志。请关闭其他使用该数据库的程序后重试。".into()),
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => (),
            Err(cause) => return Err(error(cause)),
        }
    }
    Ok(file)
}

pub(crate) fn encode_database(bytes: &[u8]) -> String { B64.encode(bytes) }

pub(crate) fn decode_database(text: &str) -> Result<Zeroizing<Vec<u8>>> {
    let bytes = Zeroizing::new(B64.decode(text).map_err(error)?);
    if !bytes.starts_with(b"SQLite format 3\0") { return Err("加密数据库内容无法恢复为 SQLite。".into()); }
    Ok(bytes)
}
fn read_header(bytes: &[u8]) -> Result<&[u8]> {
    let length = if bytes.starts_with(MAGIC) {
        HEADER
    } else if bytes.starts_with(GLOBAL_MAGIC) {
        GLOBAL_HEADER
    } else {
        0
    };
    if length == 0 || bytes.len() < length + 40 {
        return Err("加密文件损坏或格式不可用。".into());
    }
    Ok(&bytes[..length])
}
fn body_binding(header: &[u8]) -> Vec<u8> {
    [&header[..24], b"body"].concat()
}
fn encode(key: &[u8], header: &[u8], content: &Content) -> Result<Vec<u8>> {
    let plain = Zeroizing::new(serde_json::to_vec(content).map_err(error)?);
    if plain.len() > MAX {
        return Err("文档及历史超过 32 MiB 加密容量。".into());
    }
    Ok([header, &vault::encrypt(key, &body_binding(header), &plain)?].concat())
}
fn decode(key: &[u8], header: &[u8], bytes: &[u8]) -> Result<Content> {
    let plain = vault::decrypt(key, &body_binding(header), &bytes[header.len()..])?;
    serde_json::from_slice(&plain).map_err(|_| "加密内容格式不正确。".into())
}
fn replace(path: &Path, expected: &[u8], next: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("文件路径不可用。")?;
    let mut stage = tempfile::NamedTempFile::new_in(parent).map_err(error)?;
    stage
        .write_all(next)
        .and_then(|_| stage.as_file().sync_all())
        .map_err(error)?;
    let database_guard = if workspace::kind(path, false) == "db" { Some(guard_database(path)?) } else { None };
    if workspace::is_link(path) || read_bytes(path)?.as_slice() != expected {
        return Err("文件在磁盘上已更改，请重开后重试。".into());
    }
    if fs::metadata(path).map_err(error)?.permissions().readonly() {
        return Err("文件是只读的，请检查权限后重试。".into());
    }
    drop(database_guard);
    stage.persist(path).map_err(error)?;
    Ok(())
}
#[cfg(test)]
pub fn enable(
    path: &Path,
    bytes: &[u8],
    content: &Content,
    home: &Path,
    pin: &str,
    recovery: &str,
) -> Result<()> {
    if bytes.starts_with(MAGIC) {
        return Err("此文件已经加密。".into());
    }
    let recovery = Zeroizing::new(
        B64.decode(recovery.trim())
            .map_err(|_| "恢复密钥格式不正确。")?,
    );
    if recovery.len() != 32 {
        return Err("恢复密钥格式不正确。".into());
    }
    let id = vault::random::<16>()?;
    let salt = vault::random::<16>()?;
    let key = Zeroizing::new(vault::random::<32>()?);
    let secret = vault::device(home, true)?;
    let pin_key = vault::pin_key(pin, &salt, &secret)?;
    let pin_slot = vault::encrypt(&pin_key[..], &aad(&id, b"pin"), &key[..])?;
    let recovery_slot = vault::encrypt(&recovery, &aad(&id, b"recovery"), &key[..])?;
    let header = [MAGIC.as_slice(), &id, &salt, &pin_slot, &recovery_slot].concat();
    let cipher = encode(&key[..], &header, content)?;
    replace(path, bytes, &cipher)
}

pub fn enable_global(
    path: &Path,
    previous: &[u8],
    content: &Content,
    master: &MasterKey,
) -> Result<()> {
    replace(path, previous, &encode_global(content, master)?)
}

pub(crate) fn encode_global(content: &Content, master: &MasterKey) -> Result<Vec<u8>> {
    let id = vault::random::<16>()?;
    let key = Zeroizing::new(vault::random::<32>()?);
    let fixed = [GLOBAL_MAGIC.as_slice(), &id, &master.id].concat();
    let slot = vault::encrypt(&master.key[..], &fixed, &key[..])?;
    let header = [fixed, slot].concat();
    encode(&key[..], &header, content)
}

pub(crate) fn read_global(bytes: &[u8], master: &MasterKey) -> Result<Content> {
    global_session(bytes, master)?.load(bytes)
}

fn global_session(bytes: &[u8], master: &MasterKey) -> Result<Unlocked> {
    let header = read_header(bytes)?;
    if !header.starts_with(GLOBAL_MAGIC) || header[PROFILE_ID] != master.id {
        return Err("此文件需要原来的 Note 全局加密配置。".into());
    }
    let key = vault::decrypt(&master.key[..], &header[..40], &header[GLOBAL_SLOT])?;
    let id = header[FILE_ID].try_into().map_err(error)?;
    Ok(Unlocked {
        id,
        key,
        touched: Instant::now(),
    })
}

pub fn unlock_global(path: &Path, master: &MasterKey) -> Result<Unlocked> {
    let bytes = read_bytes(path)?;
    let session = global_session(&bytes, master)?;
    session.load(&bytes)?;
    Ok(session)
}

pub(crate) fn prune_global(path: &Path, master: Option<&MasterKey>, policy: HistoryRetention, now: u64) -> Result<Option<usize>> {
    let Some(master) = master else { return Ok(None); };
    let bytes = read_bytes(path)?;
    let header = read_header(&bytes)?;
    if !header.starts_with(GLOBAL_MAGIC) || header[PROFILE_ID] != master.id {
        return Ok(None);
    }
    global_session(&bytes, master)?.prune(path, &bytes, policy, now).map(Some)
}

pub fn migrate(path: &Path, home: &Path, old_pin: &str, master: &MasterKey) -> Result<()> {
    let bytes = read_bytes(path)?;
    let (_, content) = authenticate(&bytes, home, old_pin, false)?;
    enable_global(path, &bytes, &content, master)
}
pub fn unlock(
    path: &Path,
    home: &Path,
    credential: &str,
    new_pin: Option<&str>,
) -> Result<Unlocked> {
    let bytes = read_bytes(path)?;
    let (file, content) = authenticate(&bytes, home, credential, new_pin.is_some())?;
    if let Some(pin) = new_pin {
        let mut header = read_header(&bytes)?.to_vec();
        let salt = vault::random::<16>()?;
        let secret = vault::device(home, true)?;
        let derived = vault::pin_key(pin, &salt, &secret)?;
        let slot = vault::encrypt(&derived[..], &aad(&file.id, b"pin"), &file.key)?;
        header[SALT].copy_from_slice(&salt);
        header[PIN_SLOT].copy_from_slice(&slot);
        replace(path, &bytes, &encode(&file.key, &header, &content)?)?;
    }
    Ok(file)
}

fn authenticate(
    bytes: &[u8],
    home: &Path,
    credential: &str,
    recovery: bool,
) -> Result<(Unlocked, Content)> {
    let header = read_header(bytes)?;
    if !header.starts_with(MAGIC) {
        return Err("此文件使用 Note 全局密码或 Windows Hello。".into());
    }
    let id: [u8; 16] = header[FILE_ID].try_into().map_err(error)?;
    let attempts = home.join(format!("file-attempt-{}.bin", B64.encode(id)));
    let (count, until): (u32, u64) = credentials::load(&attempts, LIMIT_DOMAIN)?
        .map_or(Ok((0, 0)), |raw| {
            serde_json::from_slice(&raw).map_err(|_| "加密文件的尝试记录损坏。")
        })?;
    if (workspace::clock() as u64) < until {
        return Err("尝试过于频繁，请稍后重试。".into());
    }
    let resolved = (|| -> Result<(Unlocked, Content)> {
        let key = if recovery {
            if credential.trim().len() != 43 {
                return Err("恢复密钥格式不正确。".into());
            }
            let code = Zeroizing::new(
                B64.decode(credential.trim())
                    .map_err(|_| "恢复密钥格式不正确。")?,
            );
            vault::decrypt(&code, &aad(&id, b"recovery"), &header[RECOVERY_SLOT])?
        } else {
            let secret = vault::device(home, false)?;
            let pin = vault::pin_key(credential, &header[SALT], &secret)?;
            vault::decrypt(&pin[..], &aad(&id, b"pin"), &header[PIN_SLOT])?
        };
        let content = decode(&key, header, bytes)?;
        Ok((
            Unlocked {
                id,
                key,
                touched: Instant::now(),
            },
            content,
        ))
    })();
    if resolved.is_err() || attempts.exists() {
        let failures = if resolved.is_err() {
            count.saturating_add(1)
        } else {
            0
        };
        let delay = if failures < 3 {
            0
        } else {
            (1_u64 << failures.min(6)).min(60) * 1000
        };
        fs::create_dir_all(home).map_err(error)?;
        credentials::store(
            &attempts,
            &serde_json::to_vec(&(failures, workspace::clock() as u64 + delay)).map_err(error)?,
            LIMIT_DOMAIN,
            attempts.exists(),
        )?;
    }
    resolved
}

#[cfg(test)]
pub fn disable(path: &Path, history: &Path, home: &Path, pin: &str) -> Result<()> {
    let bytes = read_bytes(path)?;
    let (_, content) = authenticate(&bytes, home, pin, false)?;
    restore_plaintext(path, history, &bytes, &content)
}

pub fn disable_global(path: &Path, history: &Path, master: &MasterKey) -> Result<()> {
    let bytes = read_bytes(path)?;
    let content = global_session(&bytes, master)?.load(&bytes)?;
    restore_plaintext(path, history, &bytes, &content)
}

fn restore_plaintext(path: &Path, history: &Path, bytes: &[u8], content: &Content) -> Result<()> {
    if fs::metadata(path).map_err(error)?.permissions().readonly() {
        return Err("文件是只读的，请检查权限后重试。".into());
    }
    let database = workspace::kind(path, false) == "db";
    let binary = if database { Some(decode_database(&content.text)?) } else { None };
    let plaintext = binary.as_ref().map_or(content.text.as_bytes(), |image| image.as_slice());
    if content.history.is_empty() { return replace(path, bytes, plaintext); }

    let mut missing = Vec::new();
    for version in &content.history {
        let valid_date = version
            .id
            .split_once('-')
            .and_then(|(date, _)| date.parse::<u64>().ok())
            == Some(version.date);
        if !valid_date || !workspace::is_token(&version.id) {
            return Err("加密文件中的历史编号无效。".into());
        }
        let target = history.join(&version.id);
        if workspace::is_link(&target) {
            return Err("版本历史包含重解析点，取消加密未执行。".into());
        }
        match target.symlink_metadata() {
            Ok(_) => {
                if read_bytes(&target)?.as_slice() != version.text.as_bytes() {
                    return Err("版本历史同名且内容不同，取消加密未执行。".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                missing.push((target, version.text.as_bytes()));
            }
            Err(cause) => return Err(error(cause)),
        }
    }

    fs::create_dir_all(history).map_err(error)?;
    let mut written = Vec::new();
    let result = (|| -> Result<()> {
        // Matching snapshots from an interrupted attempt are reused on retry.
        for (target, text) in missing {
            workspace::atomic_write(&target, text, false)?;
            written.push((target, text));
        }
        replace(path, bytes, plaintext)
    })();
    if let Err(cause) = result {
        let mut cleanup_failed = false;
        for (path, text) in written {
            if read_bytes(&path).is_ok_and(|current| current.as_slice() == text) {
                cleanup_failed |= fs::remove_file(path).is_err();
            }
        }
        return if cleanup_failed {
            Err(format!(
                "{cause} 部分已写入的历史未能回收，重试会复用内容一致的版本。"
            ))
        } else {
            Err(cause)
        };
    }
    Ok(())
}
impl Unlocked {
    pub fn load(&self, bytes: &[u8]) -> Result<Content> {
        let header = read_header(bytes)?;
        if header[FILE_ID] != self.id {
            return Err(LOCKED.into());
        }
        decode(&self.key, header, bytes)
    }
    pub(crate) fn prune(&self, path: &Path, bytes: &[u8], policy: HistoryRetention, now: u64) -> Result<usize> {
        let mut content = self.load(bytes)?;
        let removed = policy.prune(&mut content.history, now, |version| version.date).len();
        if removed != 0 {
            let encoded = encode(&self.key, read_header(bytes)?, &content)?;
            replace(path, bytes, &encoded)?;
        }
        Ok(removed)
    }

    pub fn save(&self, path: &Path, bytes: &[u8], text: &str, policy: HistoryRetention) -> Result<String> {
        self.save_with(path, bytes, policy, |previous| Ok((previous != text).then(|| (text.to_owned(), previous.to_owned()))))
    }

    pub fn save_with(&self, path: &Path, bytes: &[u8], policy: HistoryRetention, edit: impl FnOnce(&str) -> Result<Option<(String, String)>>) -> Result<String> {
        let mut content = self.load(bytes)?;
        let Some((next, previous)) = edit(&content.text)? else {
            return Ok(revision(bytes));
        };
        let date = workspace::clock() as u64;
        let id = format!("{date}-{}", B64.encode(vault::random::<9>()?));
        content.history.push(Version {
            id,
            date,
            text: previous,
        });
        content.text.zeroize();
        content.text = next;
        policy.prune(&mut content.history, date, |version| version.date);
        let encoded = encode(&self.key, read_header(bytes)?, &content)?;
        replace(path, bytes, &encoded)?;
        Ok(revision(&encoded))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::workspace::{note_relative, Library};

    #[test]
    fn cleans_matching_encrypted_history_without_changing_current_text() {
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("device");
        let master = crate::file_protection::provision_hello(&home).unwrap();
        let path = sandbox.path().join("test.md");
        fs::write(&path, "原文").unwrap();
        let now = workspace::clock() as u64;
        let day = 86_400_000;
        let old = Content {
            text: "现有加密正文".into(),
            history: (1..=13).map(|days| Version {
                id: format!("{}-version", now - days * day), date: now - days * day, text: format!("旧版本 {days}"),
            }).collect(),
        };
        enable_global(&path, "原文".as_bytes(), &old, &master).unwrap();
        let first = fs::read(&path).unwrap();
        let unrelated = crate::file_protection::provision_hello(&sandbox.path().join("other")).unwrap();
        assert_eq!(prune_global(&path, Some(&unrelated), HistoryRetention::default(), workspace::clock() as u64).unwrap(), None);
        assert_eq!(fs::read(&path).unwrap(), first);
        assert_eq!(prune_global(&path, Some(&master), HistoryRetention::default(), now).unwrap(), Some(3));
        let encrypted = fs::read(&path).unwrap();
        let content = unlock_global(&path, &master).unwrap().load(&encrypted).unwrap();
        assert_eq!(content.text, "现有加密正文");
        assert_eq!(content.history.len(), 10);
        assert_eq!(content.history[0].date, now - 10 * day);
        assert!(protected(&path));
    }

    #[test]
    fn one_profile_unlocks_multiple_files_and_migrates_a_legacy_file() {
        use crate::file_protection as config;
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("profile");
        let unrelated = sandbox.path().join("other-profile");
        let root = sandbox.path().join("library");
        let password = "临时 Note 测试密码 84";
        config::create(&home, password).unwrap();
        assert!(config::create(&home, "不能覆盖原配置").is_err());
        assert!(config::password(&home, "测试错误密码，不解锁").is_err());
        config::create(&unrelated, password).unwrap();
        let wrong_profile = config::password(&unrelated, password).unwrap();
        let master = config::password(&home, password).unwrap();
        let library = Library::open(root.clone()).unwrap();
        let source = library.change("create:md", "", "原位文件").unwrap();
        let legacy = library.change("create:md", "", "旧文件").unwrap();
        let first_text = "第一版\r\n";
        let last_text = "\u{feff}当前正文\r\n";
        let source_rev = library.read(&source).unwrap().revision;
        let source_rev = library.save(&source, first_text, &source_rev).unwrap();
        let source_rev = library.save(&source, last_text, &source_rev).unwrap();
        library
            .encrypt_with_master(&source, &source_rev, &master)
            .unwrap();
        let pin = "31402768";
        let code = Library::new_recovery_code().unwrap();
        library
            .enable_file_encryption(
                &legacy,
                &library.read(&legacy).unwrap().revision,
                &home,
                pin,
                &code,
            )
            .unwrap();
        assert!(library
            .migrate_file_protection(&legacy, &home, "00000000", &master)
            .is_err());
        library
            .migrate_file_protection(&legacy, &home, pin, &master)
            .unwrap();
        assert!(library
            .listing()
            .unwrap()
            .entries
            .iter()
            .all(|entry| entry.global_encryption && entry.locked));
        drop(library);
        drop(master);

        let restarted = Library::open(root.clone()).unwrap();
        assert!(restarted
            .unlock_with_master(&source, &wrong_profile)
            .is_err());
        let master = config::password(&home, password).unwrap();
        for path in [&source, &legacy] {
            restarted.unlock_with_master(path, &master).unwrap();
        }
        assert_eq!(restarted.read(&source).unwrap().text, last_text);
        // Exercise the DPAPI binding separately from the native Windows dialog.
        config::enroll_hello(&home, &master).unwrap();
        let bound = config::hello_master(&home).unwrap();
        assert_eq!(bound.id, master.id);
        assert!(restarted.lock_vault());
        restarted.decrypt_with_master(&source, &bound).unwrap();
        assert_eq!(fs::read(root.join(&source)).unwrap(), last_text.as_bytes());
        let snapshots = restarted.history(&source).unwrap();
        assert!(snapshots
            .iter()
            .any(|item| restarted.change("snapshot", &source, &item.id).unwrap() == first_text));
        config::disable_hello(&home).unwrap();
        assert!(config::hello_master(&home).is_err());
        restarted.unlock_with_master(&legacy, &master).unwrap();
    }

    #[test]
    fn removes_encryption_after_reopen_and_restores_exact_history() {
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("device");
        let root = sandbox.path().join("library");
        let library = Library::open(root.clone()).unwrap();
        let folder = library.change("create:folder", "", "当前目录").unwrap();
        let path = library.change("create:md", &folder, "当前笔记").unwrap();
        let physical = root.join(&path);
        let sealed = root.join(note_relative(&path));
        if let Some(source) = std::env::var_os("NOTE_EXISTING_MARKDOWN_FIXTURE") {
            fs::copy(source, &physical).unwrap();
        } else {
            fs::write(&physical, "原始笔记\r\n").unwrap();
        }
        let first = library.read(&path).unwrap();
        let second = "\u{feff}---\r\ntags: [临时验证]\n---\r\n当前内容\r\n";
        let revision = library.save(&path, second, &first.revision).unwrap();
        let recovery = Library::new_recovery_code().unwrap();
        let pin = "57264139";
        library
            .enable_file_encryption(&path, &revision, &home, pin, &recovery)
            .unwrap();
        assert!(protected(&sealed) && !physical.exists());
        drop(library);

        let reopened = Library::open(root.clone()).unwrap();
        assert!(reopened.read(&path).is_err());
        assert!(reopened
            .disable_file_encryption(&path, &home, "00000000")
            .is_err());
        assert!(protected(&sealed));
        reopened.unlock_file(&path, &home, pin, None).unwrap();
        let document = reopened.read(&path).unwrap();
        let final_text = format!("{second}\r\n加密状态下编辑。\n");
        reopened
            .save(&path, &final_text, &document.revision)
            .unwrap();
        let snapshots = |library: &Library| {
            library
                .history(&path)
                .unwrap()
                .into_iter()
                .map(|item| {
                    let text = library.change("snapshot", &path, &item.id).unwrap();
                    (item.id, item.date, text)
                })
                .collect::<Vec<_>>()
        };
        let expected = snapshots(&reopened);
        assert_eq!(expected.len(), 2);
        assert!(expected.iter().any(|(_, _, text)| text == &first.text));

        let history = root
            .join(crate::workspace::PRIVATE)
            .join("history")
            .join(crate::workspace::stamp(path.as_bytes()));
        let retry_marker = history.join(&expected[0].0);
        fs::write(&retry_marker, "独立历史冲突").unwrap();
        assert!(reopened.disable_file_encryption(&path, &home, pin).is_err());
        assert_eq!(fs::read_to_string(&retry_marker).unwrap(), "独立历史冲突");
        assert!(protected(&sealed));
        fs::write(&retry_marker, &expected[0].2).unwrap();

        reopened.disable_file_encryption(&path, &home, pin).unwrap();
        assert!(!sealed.exists());
        assert!(!protected(&physical));
        assert_eq!(fs::read(&physical).unwrap(), final_text.as_bytes());
        assert_eq!(snapshots(&reopened), expected);
        let same_entry = reopened
            .listing()
            .unwrap()
            .entries
            .into_iter()
            .find(|entry| entry.path == path)
            .unwrap();
        assert!(!same_entry.encrypted && !same_entry.locked);
        drop(reopened);
        let plain = Library::open(root).unwrap();
        let document = plain.read(&path).unwrap();
        assert_eq!(document.text, final_text);
        assert_eq!(snapshots(&plain), expected);
        plain.save(&path, "正常编辑", &document.revision).unwrap();
        assert_eq!(plain.history(&path).unwrap().len(), 3);
    }
    #[test]
    fn encrypts_existing_file_in_place_and_preserves_ordinary_neighbors() {
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("device");
        let library = Library::open(sandbox.path().join("library")).unwrap();
        let folder = library.change("create:folder", "", "原目录").unwrap();
        let path = library.change("create:md", &folder, "加密样本").unwrap();
        let neighbor = library.change("create:md", &folder, "普通文件").unwrap();
        let original = "\u{feff}---\r\ntags: [测试]\r\n---\r\n初稿明文标记\n";
        let old = library.read(&path).unwrap();
        let revision = library.save(&path, original, &old.revision).unwrap();
        let revision = library.save(&path, "当前机密标记", &revision).unwrap();
        let physical = library.root.join(&path);
        let recovery = Library::new_recovery_code().unwrap();
        assert!(library
            .enable_file_encryption(&path, "stale", &home, "31745962", &recovery)
            .is_err());
        assert_eq!(fs::read_to_string(&physical).unwrap(), "当前机密标记");
        assert_eq!(
            library
                .enable_file_encryption(&path, &revision, &home, "31745962", &recovery)
                .unwrap(),
            0
        );
        let listing = library.listing().unwrap();
        let sealed_relative = note_relative(&path);
        let entry = listing
            .entries
            .iter()
            .find(|entry| entry.path == sealed_relative)
            .unwrap();
        assert!(entry.encrypted && entry.locked);
        assert_eq!(entry.name, "加密样本");
        assert!(library.root.join(&sealed_relative).is_file() && !physical.exists());
        assert!(!listing.vault && !listing.locked);
        assert!(library.root.join(&neighbor).is_file() && library.read(&neighbor).is_ok());
        assert!(library.read(&path).is_err() && library.history(&path).is_err());
        assert!(library.search("当前机密", false, true).unwrap().is_empty());
        assert!(library.unlock_file(&path, &home, "00000000", None).is_err());
        library.unlock_file(&path, &home, "31745962", None).unwrap();
        let current = library.read(&path).unwrap();
        assert_eq!(current.text, "当前机密标记");
        let old_versions = library.history(&path).unwrap();
        assert!(old_versions
            .iter()
            .any(|item| library.change("snapshot", &path, &item.id).unwrap() == original));
        library
            .save(&path, "修改后的机密标记", &current.revision)
            .unwrap();
        assert!(library.change("recovery", &path, "禁止明文恢复").is_err());
        assert!(library.lock_idle_vault(std::time::Duration::ZERO));
        assert!(library.read(&path).is_err() && library.read(&neighbor).is_ok());
        let reopened = Library::open(library.root.clone()).unwrap();
        reopened
            .unlock_file(&path, &home, &recovery, Some("61429402"))
            .unwrap();
        assert_eq!(reopened.read(&path).unwrap().text, "修改后的机密标记");
        reopened.lock_file(&path).unwrap();
        assert!(reopened
            .unlock_file(&path, &home, "31745962", None)
            .is_err());
        reopened
            .unlock_file(&path, &home, "61429402", None)
            .unwrap();
        let disk = fs::read(library.root.join(&sealed_relative)).unwrap();
        assert!(disk.starts_with(MAGIC));
        for text in ["当前机密标记", "初稿明文标记", "修改后的机密标记"] {
            assert!(!disk
                .windows(text.len())
                .any(|window| window == text.as_bytes()));
        }
        let old_metadata = library.metadata_path().join("history");
        for directory in fs::read_dir(old_metadata).unwrap() {
            assert_eq!(fs::read_dir(directory.unwrap().path()).unwrap().count(), 0);
        }
        let mut tampered = disk;
        *tampered.last_mut().unwrap() ^= 1;
        fs::write(library.root.join(&sealed_relative), tampered).unwrap();
        assert!(reopened.read(&path).is_err());
        assert!(reopened.read(&neighbor).is_ok());
    }
}
