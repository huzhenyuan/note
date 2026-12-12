//! 加密资料库：整棵目录树在内存里解密，磁盘上只有一个不透明容器。
//!
//! 与 `protected_file`（单文件）的区别：这里维护虚拟节点树，路径、大小、修改时间都加密在容器内，
//! 打开后不落任何明文临时文件；`Library` 通过 `vault::read`/`write` 访问它。
//! PIN 用 Argon2id 派生，恢复码是 32 字节随机数；失败计数与锁定策略集中在本文件。
use crate::{credentials, workspace::{self, Entry, Hit, Listing, Result, Snapshot, Trash}};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chacha20poly1305::{aead::{Aead, KeyInit, Payload}, XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs::{self, File, OpenOptions}, io::Read, path::{Path, PathBuf}, time::{Duration, Instant}};
use zeroize::{Zeroize, Zeroizing};
use crate::history_retention::HistoryRetention;

pub const STORAGE: &str = ".note-vault";
const MAGIC: &[u8; 8] = b"NOTEVA01";
const HEADER: usize = 8 + 16 + 16 + 72 + 72;
const LIMIT: usize = 32 * 1024 * 1024;
const DEVICE: &[u8] = b"Note.vault.device.v1";
const LIMIT_STATE: &[u8] = b"Note.vault.attempts.v1";
const LOCK_ERROR: &str = "资料库已锁定，请先解锁。";

fn error(error: impl std::fmt::Display) -> String { error.to_string() }
fn now() -> u64 { workspace::clock() as u64 }
pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(error)?;
    Ok(bytes)
}
fn token() -> Result<String> { Ok(B64.encode(random::<16>()?)) }
#[cfg(test)]
pub fn recovery_code() -> Result<String> { Ok(B64.encode(&Zeroizing::new(random::<32>()?)[..])) }
fn aad(id: &[u8], purpose: &[u8]) -> Vec<u8> { [MAGIC.as_slice(), id, purpose].concat() }
pub(crate) fn encrypt(key: &[u8], associated: &[u8], data: &[u8]) -> Result<Vec<u8>> {
    let nonce = random::<24>()?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).map_err(error)?;
    let sealed = cipher.encrypt(XNonce::from_slice(&nonce), Payload { msg: data, aad: associated })
        .map_err(|_| "加密失败。")?;
    Ok([nonce.as_slice(), &sealed].concat())
}
pub(crate) fn decrypt(key: &[u8], associated: &[u8], data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let (nonce, sealed) = data.split_at_checked(24).ok_or("密文不完整。")?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).map_err(error)?;
    cipher.decrypt(XNonce::from_slice(nonce), Payload { msg: sealed, aad: associated })
        .map(Zeroizing::new).map_err(|_| "无法解锁，凭据不正确或加密文件损坏。".into())
}
fn check_pin(pin: &str) -> Result<()> {
    if !(8..=32).contains(&pin.len()) || !pin.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("PIN 必须是 8 至 32 位数字。".into());
    }
    Ok(())
}
pub(crate) fn pin_key(pin: &str, salt: &[u8], secret: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    check_pin(pin)?;
    let params = Params::new(65_536, 3, 4, Some(32)).map_err(error)?;
    let mut output = Zeroizing::new([0; 32]);
    Argon2::new_with_secret(secret, Algorithm::Argon2id, Version::V0x13, params).map_err(error)?
        .hash_password_into(pin.as_bytes(), salt, &mut output[..]).map_err(error)?;
    Ok(output)
}
pub(crate) fn device(home: &Path, create: bool) -> Result<Zeroizing<Vec<u8>>> {
    let path = home.join("vault-device.bin");
    if let Some(secret) = credentials::load(&path, DEVICE)? {
        if secret.len() == 32 { return Ok(secret); }
        return Err("本机设备凭据已损坏，请使用恢复密钥。".into());
    }
    if !create { return Err("找不到本机设备凭据，请使用恢复密钥。".into()); }
    fs::create_dir_all(home).map_err(error)?;
    let secret = Zeroizing::new(random::<32>()?);
    if let Err(error) = credentials::store(&path, &secret[..], DEVICE, false) {
        return credentials::load(&path, DEVICE)?.filter(|item| item.len() == 32).ok_or(error);
    }
    Ok(Zeroizing::new(secret.to_vec()))
}
fn leaf(path: &str) -> &str { path.rsplit('/').next().unwrap_or_default() }
fn parent(path: &str) -> &str { path.rsplit_once('/').map_or("", |(parent, _)| parent) }
fn join(parent: &str, child: &str) -> String { if parent.is_empty() { child.into() } else { format!("{parent}/{child}") } }
fn in_tree(path: &str, root: &str) -> bool { path == root || path.strip_prefix(root).is_some_and(|tail| tail.starts_with('/')) }
fn hidden(path: &str) -> bool { path.split('/').any(|part| part.starts_with('.') || part.to_ascii_lowercase().ends_with(".assets")) }
fn supported(path: &str) -> &'static str { workspace::kind(Path::new(path), false) }

#[derive(Clone, Serialize, Deserialize)]
struct Node {
    dir: bool,
    data: String,
    revision: String,
    created: u64,
    modified: u64,
    history: Vec<VersionData>,
}
impl Drop for Node { fn drop(&mut self) { self.data.zeroize(); } }
impl Node {
    fn new(dir: bool, bytes: &[u8]) -> Result<Self> {
        let date = now();
        Ok(Self { dir, data: B64.encode(bytes), revision: token()?, created: date, modified: date, history: Vec::new() })
    }
    fn bytes(&self) -> Result<Vec<u8>> { B64.decode(&self.data).map_err(error) }
    fn text(&self) -> Result<String> { String::from_utf8(self.bytes()?).map_err(error) }
}
#[derive(Clone, Serialize, Deserialize)]
struct VersionData { id: String, date: u64, data: String }
impl Drop for VersionData { fn drop(&mut self) { self.data.zeroize(); } }
#[derive(Clone, Serialize, Deserialize)]
struct Deleted { path: String, date: u64, nodes: BTreeMap<String, Node> }
#[derive(Clone, Default, Serialize, Deserialize)]
struct Tree {
    items: BTreeMap<String, Node>,
    trash: BTreeMap<String, Deleted>,
}

struct Unlocked {
    key: Zeroizing<Vec<u8>>,
    tree: Tree,
    header: Vec<u8>,
    modified: Instant,
    disk_version: [u8; 32],
    _lock: File,
}
pub struct Vault {
    root: PathBuf,
    open: Option<Unlocked>,
    wait_until: Option<Instant>,
    failures: u32,
}
impl Vault {
    pub fn locked(root: PathBuf) -> Self {
        Self { root, open: None, wait_until: None, failures: 0 }
    }
    fn path(&self) -> PathBuf { self.root.join(STORAGE) }
    pub fn is_locked(&self) -> bool { self.open.is_none() }
    pub fn lock(&mut self) { self.open.take(); }
    pub fn touch(&mut self) {
        if let Some(session) = &mut self.open { session.modified = Instant::now(); }
    }
    pub fn lock_due(&mut self, idle: Duration) -> bool {
        if self.open.as_ref().is_some_and(|session| session.modified.elapsed() >= idle) {
            self.lock();
            return true;
        }
        false
    }
    fn open_lock(&self) -> Result<File> {
        let lock = self.root.join(".note-vault.lock");
        if workspace::is_link(&lock) || workspace::is_link(&self.path()) {
            return Err("加密资料库不能通过重解析点打开。".into());
        }
        let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(lock).map_err(error)?;
        fs2::FileExt::try_lock_exclusive(&file).map_err(|_| "此加密资料库正在另一个窗口中使用。")?;
        Ok(file)
    }
    fn read_container(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        File::open(self.path()).map_err(error)?.take((LIMIT + HEADER + 41) as u64).read_to_end(&mut bytes).map_err(error)?;
        if bytes.len() < HEADER + 40 || bytes.len() > LIMIT + HEADER + 40 || &bytes[..8] != MAGIC {
            return Err("无法读取此版本的加密资料库。".into());
        }
        Ok(bytes)
    }
    fn store_container(&self, key: &[u8], header: &[u8], tree: &Tree, previous: Option<[u8; 32]>) -> Result<[u8; 32]> {
        let serialized = Zeroizing::new(serde_json::to_vec(tree).map_err(error)?);
        if serialized.len() > LIMIT { return Err("此加密资料库超过 32 MiB 的密文容器容量，请减少附件或历史。".into()); }
        let body = encrypt(key, &aad(&header[8..24], b"contents"), &serialized)?;
        let ready = [header, &body].concat();
        if let Some(previous) = previous {
            let actual: [u8; 32] = Sha256::digest(self.read_container()?).into();
            if actual != previous { return Err("加密文件已从外部变更，请关闭后重新打开。".into()); }
        }
        workspace::atomic_write(&self.path(), &ready, previous.is_some())?;
        Ok(Sha256::digest(&ready).into())
    }
    #[cfg(test)]
    pub fn create(root: PathBuf, source: &Path, home: &Path, pin: &str, recovery: &str) -> Result<(Self, usize)> {
        let vault = Self::locked(root);
        check_pin(pin)?;
        if !source.is_dir() || workspace::is_link(source) || workspace::is_link(&vault.root) {
            return Err("请选择普通的本地目录。".into());
        }
        let source = source.canonicalize().map_err(error)?;
        let dest = vault.root.canonicalize().map_err(error)?;
        if dest.starts_with(&source) || source.starts_with(&dest) {
            return Err("源目录与加密目录不能相同或互相包含。".into());
        }
        for entry in fs::read_dir(&dest).map_err(error)? {
            let entry = entry.map_err(error)?;
            if entry.file_name() != ".note-vault.lock" || !entry.file_type().map_err(error)?.is_file() || workspace::is_link(&entry.path()) {
                return Err("加密资料库需要一个独立的空目录。".into());
            }
        }
        let mut tree = Tree::default();
        let mut remaining = LIMIT / 2;
        let mut skipped = 0;
        collect(&source, "", &mut tree, &mut remaining, &mut skipped, false, 0)?;
        let id = random::<16>()?;
        let salt = random::<16>()?;
        let key = Zeroizing::new(random::<32>()?);
        let recovery = Zeroizing::new(B64.decode(recovery).map_err(|_| "恢复密钥格式不正确。")?);
        if recovery.len() != 32 { return Err("恢复密钥格式不正确。".into()); }
        let secret = device(home, true)?;
        let pin_key = pin_key(pin, &salt, &secret)?;
        let pinned = encrypt(&pin_key[..], &aad(&id, b"pin"), &key[..])?;
        let recoverable = encrypt(&recovery[..], &aad(&id, b"recovery"), &key[..])?;
        let header = [MAGIC.as_slice(), &id, &salt, &pinned, &recoverable].concat();
        let _lock = vault.open_lock()?;
        vault.store_container(&key[..], &header, &tree, None)?;
        Ok((vault, skipped))
    }
    pub fn unlock(&mut self, home: &Path, credential: &str, new_pin: Option<&str>) -> Result<()> {
        if self.open.is_some() { return Ok(()); }
        if self.wait_until.is_some_and(|deadline| Instant::now() < deadline) {
            return Err("尝试过于频繁，请稍后重试。".into());
        }
        let result = self.try_unlock(home, credential, new_pin);
        if result.is_err() {
            self.failures = self.failures.saturating_add(1);
            self.wait_until = Some(Instant::now() + Duration::from_secs(if self.failures < 3 { 0 } else { (1 << self.failures.min(6)).min(60) }));
        } else {
            self.failures = 0; self.wait_until = None;
        }
        result
    }
    fn try_unlock(&mut self, home: &Path, credential: &str, new_pin: Option<&str>) -> Result<()> {
        let lock = self.open_lock()?;
        let bytes = self.read_container()?;
        let mut header = bytes[..HEADER].to_vec();
        let attempts = home.join(format!("vault-attempt-{}.bin", B64.encode(&header[8..24])));
        let (failures, until): (u32,u64) = credentials::load(&attempts, LIMIT_STATE)?.map_or(Ok((0,0)), |data|
            serde_json::from_slice(&data).map_err(|_| "尝试记录已损坏。"))?;
        if now() < until { return Err("尝试过于频繁，请稍后重试。".into()); }
        let result = self.open_container(home, credential, new_pin, &bytes, &mut header, lock);
        if result.is_err() {
            let failures = failures.saturating_add(1);
            let delay = if failures < 3 { 0 } else { (1_u64 << failures.min(6)).min(60) * 1000 };
            fs::create_dir_all(home).map_err(error)?;
            let data = serde_json::to_vec(&(failures, now() + delay)).map_err(error)?;
            credentials::store(&attempts, &data, LIMIT_STATE, attempts.exists())?;
        } else if attempts.exists() {
            // A successful unlock resets the counter for this Windows user.
            let _ = credentials::store(&attempts, b"[0,0]", LIMIT_STATE, true);
        }
        result
    }
    fn open_container(&mut self, home: &Path, credential: &str, new_pin: Option<&str>, bytes: &[u8], header: &mut [u8], lock: File) -> Result<()> {
        let mut disk_version = Sha256::digest(bytes).into();
        let key = if let Some(pin) = new_pin {
            check_pin(pin)?;
            if credential.trim().len() != 43 { return Err("恢复密钥格式不正确。".into()); }
            let recovery = Zeroizing::new(B64.decode(credential.trim()).map_err(|_| "恢复密钥格式不正确。")?);
            decrypt(&recovery, &aad(&header[8..24], b"recovery"), &header[112..184])?
        } else {
            let secret = device(home, false)?;
            let pin_key = pin_key(credential, &header[24..40], &secret)?;
            decrypt(&pin_key[..], &aad(&header[8..24], b"pin"), &header[40..112])?
        };
        let text = decrypt(&key, &aad(&header[8..24], b"contents"), &bytes[HEADER..])?;
        let tree = serde_json::from_slice(&text).map_err(|_| "加密内容清单损坏。")?;
        if let Some(pin) = new_pin {
            let salt = random::<16>()?;
            let secret = device(home, true)?;
            let replacement = pin_key(pin, &salt, &secret)?;
            let pinned = encrypt(&replacement[..], &aad(&header[8..24], b"pin"), &key)?;
            header[24..40].copy_from_slice(&salt);
            header[40..112].copy_from_slice(&pinned);
            disk_version = self.store_container(&key, header, &tree, Some(disk_version))?;
        }
        self.open = Some(Unlocked { key, tree, header: header.to_vec(), modified: Instant::now(), disk_version, _lock: lock });
        Ok(())
    }
    fn tree(&self) -> Result<&Tree> { Ok(&self.open.as_ref().ok_or(LOCK_ERROR)?.tree) }
    fn update<T>(&mut self, operation: impl FnOnce(&mut Tree) -> Result<T>) -> Result<T> {
        let session = self.open.as_ref().ok_or(LOCK_ERROR)?;
        let mut next = session.tree.clone();
        let result = operation(&mut next)?;
        let disk_version = self.store_container(&session.key, &session.header, &next, Some(session.disk_version))?;
        let session = self.open.as_mut().ok_or(LOCK_ERROR)?;
        session.tree = next;
        session.disk_version = disk_version;
        session.modified = Instant::now();
        Ok(result)
    }
    pub fn listing(&self) -> Result<Listing> {
        let name = workspace::file_name(&self.root).to_owned();
        let root = workspace::display_path(&self.root);
        if self.is_locked() {
            return Ok(Listing { root, name, entries: vec![], trash: vec![], vault: true, locked: true });
        }
        let tree = self.tree()?;
        let entries = tree.items.iter().filter_map(|(path, node)| entry(path, node)).collect();
        let trash = tree.trash.iter().map(|(id, item)| Trash { id: id.clone(), date: item.date, path: item.path.clone() }).collect();
        Ok(Listing { root, name, entries, trash, vault: true, locked: false })
    }
    fn node(&self, path: &str) -> Result<&Node> {
        self.tree()?.items.get(path).filter(|node| !node.dir).ok_or("加密文件不存在。".into())
    }
    pub fn read(&self, path: &str) -> Result<workspace::Document> {
        let node = self.node(path)?;
        if !matches!(supported(path), "md" | "doc" | "board") { return Err("无法编辑此资源。".into()); }
        Ok(workspace::Document { text: node.text()?, revision: node.revision.clone() })
    }
    pub fn image(&self, path: &str) -> Result<Vec<u8>> {
        if supported(path) != "image" { return Err("此附件不是支持的图片。".into()); }
        self.node(path)?.bytes()
    }
    pub fn markdown_image(&self, document: &str, url: &str) -> Result<Vec<u8>> {
        let value = url.trim_matches(['<', '>']);
        let value = percent_decode(value)?;
        if value.starts_with('/') || value.contains([':', '\\']) { return Err("外部图片不可用。".into()); }
        for root in [parent(document), ""] {
            let mut parts: Vec<_> = root.split('/').filter(|part| !part.is_empty()).collect();
            for part in value.split('/') {
                match part { "." | "" => {}, ".." => { if parts.pop().is_none() { return Err("图片路径超出资料库。".into()); } }, _ => parts.push(part) }
            }
            if let Ok(bytes) = self.image(&parts.join("/")) { return Ok(bytes); }
        }
        Err("没有找到加密图片。".into())
    }
    pub(crate) fn prune_history(&mut self, policy: HistoryRetention, time: u64) -> Result<Option<usize>> {
        if self.is_locked() { return Ok(None); }
        let tree = self.tree()?;
        if !tree.items.values().chain(tree.trash.values().flat_map(|item| item.nodes.values()))
            .any(|node| policy.should_prune(node.history.iter().map(|version| version.date), time)) {
            return Ok(Some(0));
        }
        self.update(|tree| Ok(Some(tree.items.values_mut().chain(tree.trash.values_mut().flat_map(|item| item.nodes.values_mut()))
            .map(|node| policy.prune(&mut node.history, time, |version| version.date).len()).sum())))
    }

    pub fn save(&mut self, path: &str, text: &str, revision: &str, policy: HistoryRetention) -> Result<String> {
        if self.read(path)?.revision != revision { return Err("文件已变更，请重新打开后重试。".into()); }
        let current = self.node(path)?;
        let encoded = B64.encode(text.as_bytes());
        if current.data == encoded { return Ok(revision.into()); }
        self.update(|tree| {
            let node = tree.items.get_mut(path).ok_or("文件不存在。")?;
            let time = now();
            node.history.push(VersionData { id: token()?, date: time, data: std::mem::replace(&mut node.data, encoded) });
            policy.prune(&mut node.history, time, |version| version.date);
            node.revision = token()?;
            node.modified = now();
            Ok(node.revision.clone())
        })
    }
    pub fn history(&self, path: &str) -> Result<Vec<Snapshot>> {
        Ok(self.node(path)?.history.iter().rev().map(|item| Snapshot { id: item.id.clone(), date: item.date }).collect())
    }
    pub fn search(&self, query: &str, titles: bool, sensitive: bool) -> Result<Vec<Hit>> {
        let normalize = |text: &str| if sensitive { text.to_owned() } else { text.to_lowercase() };
        let query = normalize(query.trim());
        if query.is_empty() { return Ok(vec![]); }
        let mut hits = Vec::new();
        for (path, node) in &self.tree()?.items {
            let Some(item) = entry(path, node) else { continue };
            let body = if !titles && matches!(item.kind, "md" | "doc") { node.text().unwrap_or_default() } else { String::new() };
            let at = normalize(&body).find(&query);
            if normalize(&item.name).contains(&query) || at.is_some() {
                let start = body.floor_char_boundary(at.unwrap_or(0).min(body.len()).saturating_sub(42));
                hits.push(Hit { path: item.path, name: item.name, excerpt: body[start..].chars().take(130).collect() });
            }
        }
        Ok(hits)
    }
    pub fn put_asset(&mut self, document: &str, file_name: &str, bytes: &[u8]) -> Result<String> {
        self.node(document)?;
        let name = workspace::valid_name(file_name)?;
        if bytes.len() > 15_000_000 { return Err("附件大于 15 MB。".into()); }
        let folder = format!("{}.assets", workspace::display_name(Path::new(document), false));
        let path = join(parent(document), &folder);
        self.update(|tree| {
            for n in 1..=9999 {
                let leaf = if n == 1 { name.to_owned() } else { format!("{n}-{name}") };
                let target = join(&path, &leaf);
                if let std::collections::btree_map::Entry::Vacant(entry) = tree.items.entry(target) {
                    entry.insert(Node::new(false, bytes)?);
                    return Ok(join(&folder, &leaf));
                }
            }
            Err("同名附件太多。".into())
        })
    }
    pub fn change(&mut self, action: &str, path: &str, value: &str) -> Result<String> {
        if action == "snapshot" {
            let data = &self.node(path)?.history.iter().find(|item| item.id == value).ok_or("版本不存在。")?.data;
            return String::from_utf8(B64.decode(data).map_err(error)?).map_err(error);
        }
        self.update(|tree| {
            if let Some(resource) = action.strip_prefix("create:") {
                check_folder(tree, path)?;
                let name = workspace::valid_name(value)?;
                let (ext, initial) = match resource {
                    "folder" => ("", String::new()),
                    "md" => (".md", String::new()),
                    "doc" => (".xml", format!("<title>{}</title>\n<p></p>", workspace::xml_text(name))),
                    "board" => (".excalidraw", workspace::EMPTY_BOARD.into()),
                    _ => return Err("此资源类型暂不能在加密资料库中创建。".into()),
                };
                let target = join(path, &format!("{name}{ext}"));
                insert(tree, &target, Node::new(resource == "folder", initial.as_bytes())?)?;
                return Ok(target);
            }
            if matches!(action, "restore" | "purge") {
                let deleted = tree.trash.remove(path).ok_or("回收文件不存在。")?;
                if action == "restore" {
                    check_folder(tree, parent(&deleted.path))?;
                    for (name, node) in deleted.nodes { insert(tree, &name, node)?; }
                }
                return Ok(deleted.path);
            }
            let node = tree.items.get(path).ok_or("文件不存在。")?;
            match action {
                "rename" | "move" => {
                    let dest = if action == "move" {
                        check_folder(tree, value)?;
                        join(value, leaf(path))
                    } else {
                        let name = workspace::valid_name(value)?;
                        let ext = if node.dir { "" } else { leaf(path).rsplit_once('.').map_or("", |(_, ext)| ext) };
                        join(parent(path), &if ext.is_empty() { name.into() } else { format!("{name}.{ext}") })
                    };
                    if dest == path { return Ok(dest); }
                    if in_tree(&dest, path) { return Err("不能移动到自身或其子目录。".into()); }
                    let nodes = subtree(tree, path);
                    for (name, node) in nodes {
                        insert(tree, &format!("{dest}{}", &name[path.len()..]), node)?;
                    }
                    // Markdown attachments use the original asset directory name in relative links.
                    // Preserve the directory on rename, and make a copy at a new parent on move.
                    if action == "move" && parent(path) != parent(&dest) && supported(path) == "md" {
                        let assets = join(parent(path), &format!("{}.assets", workspace::display_name(Path::new(path), false)));
                        let next = join(parent(&dest), leaf(&assets));
                        let copies: Vec<_> = tree.items.iter().filter(|(name, _)| in_tree(name, &assets))
                            .map(|(name, node)| (format!("{next}{}", &name[assets.len()..]), node.clone())).collect();
                        for (name, node) in copies { insert(tree, &name, node)?; }
                    }
                    Ok(dest)
                }
                "copy" | "recovery" if !node.dir => {
                    let data = if action == "copy" { node.bytes()? } else { value.as_bytes().to_vec() };
                    let (name, ext) = leaf(path).rsplit_once('.').ok_or("文件扩展名无效。")?;
                    for n in 1..=9999 {
                        let target = join(parent(path), &format!("{name} 副本 {n}.{ext}"));
                        if !taken(tree, &target) {
                            insert(tree, &target, Node::new(false, &data)?)?;
                            return Ok(target);
                        }
                    }
                    Err("副本数量过多。".into())
                }
                "trash" => {
                    let nodes = subtree(tree, path);
                    let id = token()?;
                    tree.trash.insert(id.clone(), Deleted { path: path.into(), date: now(), nodes });
                    Ok(id)
                }
                _ => Err("此操作暂不能用于加密资料库。".into()),
            }
        })
    }
    pub fn import(&mut self, parent: &str, source: &Path) -> Result<String> {
        let name = workspace::valid_name(workspace::file_name(source))?;
        if !matches!(supported(name), "doc" | "md" | "board" | "image") {
            return Err("此文件类型暂不能导入加密资料库。".into());
        }
        if workspace::is_link(source) || fs::metadata(source).map_err(error)?.len() > 15_000_000 {
            return Err("请选择不超过 15 MB 的普通文件。".into());
        }
        let bytes = read_bounded(source, 15_000_000)?;
        self.update(|tree| {
            check_folder(tree, parent)?;
            let target = join(parent, name);
            insert(tree, &target, Node::new(false, &bytes)?)?;
            Ok(target)
        })
    }
}

fn read_bounded(path: &Path, limit: usize) -> Result<Zeroizing<Vec<u8>>> {
    let mut bytes = Zeroizing::new(Vec::new());
    File::open(path).map_err(error)?.take((limit + 1) as u64).read_to_end(&mut bytes).map_err(error)?;
    if bytes.len() > limit { return Err("文件超过加密资料库的导入容量。".into()); }
    Ok(bytes)
}
#[cfg(test)]
fn collect(source: &Path, parent: &str, tree: &mut Tree, room: &mut usize, skipped: &mut usize, assets: bool, depth: usize) -> Result<()> {
    if depth > 32 { return Err("文件夹嵌套过深。".into()); }
    for item in fs::read_dir(source).map_err(error)? {
        let item = item.map_err(error)?;
        let path = item.path();
        let name = workspace::file_name(&path);
        let file_type = item.file_type().map_err(error)?;
        let asset_folder = file_type.is_dir() && (name == ".assets" || name.to_ascii_lowercase().ends_with(".assets"));
        if workspace::is_link(&path) || (!asset_folder && workspace::valid_name(name).is_err()) || name != name.trim() {
            *skipped += 1; continue;
        }
        let target = join(parent, name);
        if file_type.is_dir() {
            insert(tree, &target, Node::new(true, &[])?)?;
            collect(&path, &target, tree, room, skipped, assets || asset_folder, depth + 1)?;
        } else if file_type.is_file() && (matches!(supported(name), "doc" | "md" | "board" | "image") || (assets && supported(name) != "db" && !name.to_ascii_lowercase().contains(".sqlite"))) {
            let bytes = read_bounded(&path, (*room).min(15_000_000))?;
            *room -= bytes.len();
            insert(tree, &target, Node::new(false, &bytes)?)?;
        } else {
            *skipped += 1;
        }
        if tree.items.len() > 10_000 { return Err("加密资料库导入条目过多。".into()); }
    }
    Ok(())
}
fn entry(path: &str, node: &Node) -> Option<Entry> {
    let kind = if node.dir { "folder" } else { supported(path) };
    if hidden(path) || kind.is_empty() { return None; }
    Some(Entry { path: path.into(), parent: parent(path).into(), name: workspace::display_name(Path::new(path), node.dir).into(), kind, modified: node.modified, created: node.created, excerpt: String::new(), board_preview:false, encrypted:false, global_encryption:false, locked:false })
}
fn check_folder(tree: &Tree, path: &str) -> Result<()> {
    if path.is_empty() || tree.items.get(path).is_some_and(|item| item.dir) { Ok(()) } else { Err("目标目录不存在。".into()) }
}
fn taken(tree: &Tree, path: &str) -> bool {
    let lower = path.to_lowercase();
    tree.items.keys().any(|name| name.to_lowercase() == lower)
}
fn insert(tree: &mut Tree, path: &str, node: Node) -> Result<()> {
    if taken(tree, path) { return Err("目标中已有同名项目。".into()); }
    tree.items.insert(path.into(), node);
    Ok(())
}
fn subtree(tree: &mut Tree, path: &str) -> BTreeMap<String, Node> {
    let keys: Vec<_> = tree.items.keys().filter(|name| in_tree(name, path)).cloned().collect();
    keys.into_iter().filter_map(|name| tree.items.remove(&name).map(|node| (name, node))).collect()
}
fn percent_decode(value: &str) -> Result<String> {
    let mut iter = value.bytes();
    let mut bytes = Vec::new();
    while let Some(byte) = iter.next() {
        if byte != b'%' { bytes.push(byte); continue; }
        let mut digit = || iter.next().and_then(|value| (value as char).to_digit(16)).ok_or("无效的图片路径。");
        bytes.push((digit()? * 16 + digit()?) as u8);
    }
    String::from_utf8(bytes).map_err(error)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::workspace::Library;

    #[test]
    fn vault_pin_lock_recovery_round_trip() {
        let sandbox = tempfile::tempdir().unwrap();
        let source = sandbox.path().join("source");
        let target = sandbox.path().join("protected");
        let app_home = sandbox.path().join("state");
        let second_home = sandbox.path().join("second-state");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(source.join("加密样本.md"), "# 合成机密正文 🌿\r\n").unwrap();
        fs::write(source.join("reading.sqlite"), b"not a real database").unwrap();
        let code = recovery_code().unwrap();
        let initial_pin = "89134062";
        let next_pin = "61792453";
        let (library, skipped) = Library::create_vault(target.clone(), &source, &app_home, initial_pin, &code).unwrap();
        assert_eq!(skipped, 1);
        assert!(library.listing().unwrap().locked);
        assert!(library.read("加密样本.md").is_err());
        assert!(library.unlock_vault(&app_home, "00000000", None).is_err());
        library.unlock_vault(&app_home, initial_pin, None).unwrap();
        let parallel = Library::open(target.clone()).unwrap();
        assert!(parallel.unlock_vault(&app_home, initial_pin, None).is_err());
        let original = library.read("加密样本.md").unwrap();
        library.save("加密样本.md", "新版合成正文", &original.revision).unwrap();
        assert!(library.save("加密样本.md", "错误修订", &original.revision).is_err());
        let versions = library.history("加密样本.md").unwrap();
        assert_eq!(library.change("snapshot", "加密样本.md", &versions[0].id).unwrap(), original.text);
        let path = library.put_markdown_asset("加密样本.md", "样本.png", b"image-canary").unwrap();
        assert_eq!(library.markdown_image("加密样本.md", &path).unwrap(), b"image-canary");
        assert_eq!(library.search("新版合成正文", false, true).unwrap().len(), 1);
        assert!(library.lock_idle_vault(Duration::ZERO));
        assert!(library.search("新版", false, true).is_err());
        assert!(library.image(&path).is_err());
        assert!(library.unlock_vault(&second_home, initial_pin, None).is_err());
        library.unlock_vault(&second_home, &code, Some(next_pin)).unwrap();
        assert_eq!(library.read("加密样本.md").unwrap().text, "新版合成正文");
        assert!(library.lock_vault());
        assert!(library.unlock_vault(&app_home, initial_pin, None).is_err());
        let reopened = Library::open(target.clone()).unwrap();
        assert!(reopened.listing().unwrap().locked);
        reopened.unlock_vault(&second_home, next_pin, None).unwrap();
        let disk = fs::read(target.join(STORAGE)).unwrap();
        for secret in ["合成机密正文", "新版合成正文", "加密样本", "image-canary", initial_pin, next_pin] {
            assert!(!disk.windows(secret.len()).any(|window| window == secret.as_bytes()));
        }
        assert_eq!(fs::read_to_string(source.join("加密样本.md")).unwrap(), original.text);
        let mut corrupted = disk.clone();
        *corrupted.last_mut().unwrap() ^= 1;
        fs::write(target.join(STORAGE), &corrupted).unwrap();
        let revision = reopened.read("加密样本.md").unwrap().revision;
        assert!(reopened.save("加密样本.md", "不能覆盖损坏容器", &revision).is_err());
        assert_eq!(fs::read(target.join(STORAGE)).unwrap(), corrupted);
        reopened.lock_vault();
        assert!(reopened.unlock_vault(&second_home, next_pin, None).is_err());
    }

    #[test]
    fn failed_attempts_survive_reopen() {
        let sandbox = tempfile::tempdir().unwrap();
        let source = sandbox.path().join("source");
        let target = sandbox.path().join("protected");
        let home = sandbox.path().join("state");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        let code = recovery_code().unwrap();
        Library::create_vault(target.clone(), &source, &home, "38164270", &code).unwrap();
        for _ in 0..3 {
            assert!(Library::open(target.clone()).unwrap().unlock_vault(&home, "00000000", None).is_err());
        }
        let error = Library::open(target).unwrap().unlock_vault(&home, "38164270", None).unwrap_err();
        assert!(error.contains("频繁"));
    }
}
