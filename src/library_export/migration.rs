use super::{copy_directory, err, protected_file, trash_item, workspace, Library, MasterKey, Result};
use crate::history_retention::snapshot_date;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
use zip::{write::SimpleFileOptions, AesMode, CompressionMethod, ZipArchive, ZipWriter};

const LIBRARY: &str = "资料库/";
const MANIFEST: &str = "Note 迁移清单.json";
const HISTORY: &str = "Note 加密历史/";
const MAX_MANIFEST: usize = 16 * 1024 * 1024;
const MAX_PROTECTED: usize = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: u32,
    protected: BTreeMap<String, Protection>,
}

#[derive(Serialize, Deserialize)]
struct Protection {
    kind: String,
    history: Vec<String>,
}

fn checked_name(name: &str) -> Result<&str> {
    if name.split('/').any(|part| {
        let stem = part.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || matches!(stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")), Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"));
        part.is_empty() || part.ends_with(['.', ' ']) || device
            || part.chars().any(|c| c.is_control() || "\\:<>\"|?*".contains(c))
    }) {
        return Err("备份包含无效的 Windows 文件路径。".into());
    }
    Ok(name)
}

fn relative_name(root: &Path, path: &Path) -> Result<String> {
    let relative = path.strip_prefix(root).map_err(err)?;
    let name = relative.to_str().ok_or("文件名无法保存到 ZIP。")?.replace('\\', "/");
    checked_name(&name)?;
    Ok(name)
}

fn protected_history_entry(relative: &str, id: &str) -> String {
    format!("{HISTORY}{relative}/{id}")
}

struct ZipExport<'a> {
    archive: ZipWriter<File>,
    password: &'a str,
    source: &'a Library,
    master: Option<&'a MasterKey>,
    manifest: Manifest,
}

impl ZipExport<'_> {
    fn write(&mut self, name: &str, mut source: impl Read) -> Result<()> {
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
            .large_file(true).with_aes_encryption(AesMode::Aes256, self.password);
        self.archive.start_file(name, options).map_err(err)?;
        io::copy(&mut source, &mut self.archive).map_err(err)?;
        Ok(())
    }

    fn visit(&mut self, root: &Path, directory: &Path, protected: &HashSet<PathBuf>) -> Result<()> {
        for entry in fs::read_dir(directory).map_err(err)? {
            let entry = entry.map_err(err)?;
            let path = entry.path();
            let relative = relative_name(root, &path)?;
            let name = format!("{LIBRARY}{relative}");
            if entry.file_type().map_err(err)?.is_dir() {
                self.archive.add_directory(format!("{name}/"), SimpleFileOptions::default()).map_err(err)?;
                self.visit(root, &path, protected)?;
            } else if protected.contains(path.strip_prefix(root).map_err(err)?) {
                let bytes = protected_file::read_bytes(&path)?;
                let content = self.source.portable_content(&self.source.root.join(&relative), &bytes, self.master)
                    .map_err(|error| format!("无法导出 {relative}：{error}"))?;
                let original = match trash_item(root, Path::new(&relative)) {
                    Some(item) => self.source.portable_trash_destination(&item, &path)?,
                    None => path.clone(),
                };
                let kind = workspace::kind(&original, false);
                if !matches!(kind, "doc" | "md" | "board" | "db") { return Err(format!("无法识别加密文件的类型：{relative}")); }
                if kind == "db" {
                    self.write(&name, protected_file::decode_database(&content.text)?.as_slice())?;
                } else {
                    self.write(&name, content.text.as_bytes())?;
                }
                let mut history = Vec::new();
                for version in &content.history {
                    if snapshot_date(&version.id) != Some(version.date) {
                        return Err(format!("{relative} 包含无效的历史版本。"));
                    }
                    self.write(&protected_history_entry(&relative, &version.id), version.text.as_bytes())?;
                    history.push(version.id.clone());
                }
                self.manifest.protected.insert(relative, Protection { kind: kind.into(), history });
            } else {
                self.write(&name, File::open(&path).map_err(err)?)?;
            }
        }
        Ok(())
    }
}

pub fn export_zip(library: &Library, destination: &Path, master: Option<&MasterKey>, password: &str, preferences: &serde_json::Value) -> Result<String> {
    if library.is_vault() { return Err("请先迁移旧版加密资料库。".into()); }
    if password.trim().chars().count() < 8 || password.len() > 1024 {
        return Err("ZIP 密码至少需要 8 个字符。".into());
    }
    let root = library.root.canonicalize().map_err(err)?;
    let parent = destination.parent().ok_or("ZIP 保存位置无效。")?.canonicalize().map_err(err)?;
    if parent.starts_with(&root) { return Err("请选择资料库之外的 ZIP 保存位置。".into()); }
    let destination = parent.join(destination.file_name().ok_or("ZIP 文件名无效。")?);
    if destination.exists() { return Err("同名 ZIP 已存在，请选择其他文件名。".into()); }

    let staging = tempfile::tempdir().map_err(err)?;
    let copied = staging.path().join("资料库");
    let mut protected = Vec::new();
    copy_directory(&root, &copied, &copied, &mut protected)?;
    let output = tempfile::NamedTempFile::new_in(&parent).map_err(err)?;
    let mut export = ZipExport {
        archive: ZipWriter::new(output.reopen().map_err(err)?),
        password,
        source: library,
        master,
        manifest: Manifest { version: 1, protected: BTreeMap::new() },
    };
    export.visit(&copied, &copied, &protected.into_iter().collect())?;
    export.write("Note 工作区.json", serde_json::to_vec(preferences).map_err(err)?.as_slice())?;
    let manifest = serde_json::to_vec(&export.manifest).map_err(err)?;
    if manifest.len() > MAX_MANIFEST { return Err("迁移清单超过 ZIP 支持容量。".into()); }
    export.write(MANIFEST, manifest.as_slice())?;
    export.archive.finish().map_err(err)?.sync_all().map_err(err)?;
    output.persist_noclobber(&destination).map_err(err)?;
    Ok(workspace::display_path(&destination))
}

pub struct ZipImport<'a> {
    archive: ZipArchive<File>,
    manifest: Manifest,
    password: &'a [u8],
}

fn open_aes<'a>(archive: &'a mut ZipArchive<File>, index: usize, password: &[u8]) -> Result<zip::read::ZipFile<'a, File>> {
    if archive.get_aes_verification_key_and_salt(index).map_err(err)?.is_none() {
        return Err("备份包含未经 AES 加密的文件。".into());
    }
    archive.by_index_decrypt(index, password).map_err(|error| format!("无法打开备份，请检查 ZIP 密码及文件完整性。{error}"))
}

impl<'a> ZipImport<'a> {
    pub fn open(path: &Path, password: &'a str) -> Result<Self> {
        if password.is_empty() || password.len() > 1024 { return Err("请输入 ZIP 密码。".into()); }
        let mut archive = ZipArchive::new(File::open(path).map_err(err)?).map_err(err)?;
        let index = archive.index_for_name(MANIFEST).ok_or("请选择 Note 导出的迁移 ZIP。")?;
        let bytes = read_limited(open_aes(&mut archive, index, password.as_bytes())?, MAX_MANIFEST)?;
        let manifest: Manifest = serde_json::from_slice(&bytes).map_err(err)?;
        if manifest.version != 1 { return Err("此迁移 ZIP 版本暂不受支持。".into()); }
        for (path, protection) in &manifest.protected {
            checked_name(path)?;
            if !matches!(protection.kind.as_str(), "doc" | "md" | "board" | "db")
                || (trash_item(Path::new(""), Path::new(path)).is_none() && workspace::kind(Path::new(path), false) != protection.kind)
                || protection.history.iter().any(|id| snapshot_date(id).is_none())
                || protection.history.iter().collect::<HashSet<_>>().len() != protection.history.len()
                || archive.index_for_name(&format!("{LIBRARY}{path}")).is_none()
            {
                return Err("迁移清单包含无效的加密文件或历史。".into());
            }
        }
        Ok(Self { archive, manifest, password: password.as_bytes() })
    }

    pub fn needs_key(&self) -> bool { !self.manifest.protected.is_empty() }

    pub fn import(mut self, destination: &Path, master: Option<&MasterKey>) -> Result<PathBuf> {
        let destination = destination.canonicalize().map_err(err)?;
        let staging = tempfile::Builder::new().prefix(".note-import-").tempdir_in(&destination).map_err(err)?;
        let root = staging.path().join("资料库");
        fs::create_dir(&root).map_err(err)?;
        let mut names = HashSet::new();
        for index in 0..self.archive.len() {
            let (name, directory) = {
                let item = self.archive.by_index_raw(index).map_err(err)?;
                if item.is_symlink() { return Err("备份包含链接，无法安全导入。".into()); }
                (item.name().map_err(err)?.into_owned(), item.is_dir())
            };
            let Some(relative) = name.strip_prefix(LIBRARY) else { continue; };
            let relative = checked_name(if directory { relative.trim_end_matches('/') } else { relative })?;
            if !names.insert(relative.to_lowercase()) { return Err("备份中有重复文件路径。".into()); }
            // 备份清单里的路径是明文原名；还原密文时同样要补上 `.note` 标记。
            // 回收站条目固定叫 `content`，不能改名，否则无法还原。
            let noted = self.manifest.protected.contains_key(relative)
                && trash_item(&root, Path::new(&relative)).is_none();
            let path = if noted {
                root.join(workspace::note_relative(&relative))
            } else {
                root.join(relative)
            };
            if directory { fs::create_dir_all(&path).map_err(err)?; continue; }
            fs::create_dir_all(path.parent().ok_or("导入路径无效。")?).map_err(err)?;
            if let Some(protection) = self.manifest.protected.get(relative) {
                let master = master.ok_or("请先通过 Windows Hello 设置本机加密。")?;
                let body = read_limited(open_aes(&mut self.archive, index, self.password)?, MAX_PROTECTED)?;
                let text = if protection.kind == "db" {
                    if !body.starts_with(b"SQLite format 3\0") { return Err("备份中的 SQLite 文件无效。".into()); }
                    protected_file::encode_database(&body)
                } else { std::str::from_utf8(&body).map_err(err)?.to_owned() };
                let mut content = protected_file::Content { text, history: Vec::new() };
                let mut remaining = MAX_PROTECTED.saturating_sub(content.text.len());
                for id in &protection.history {
                    let name = protected_history_entry(relative, id);
                    let index = self.archive.index_for_name(&name).ok_or("备份缺少加密文件的版本历史。")?;
                    let body = read_limited(open_aes(&mut self.archive, index, self.password)?, remaining)?;
                    remaining -= body.len();
                    content.history.push(protected_file::Version {
                        id:id.clone(), date:snapshot_date(id).ok_or("版本历史编号无效。")?,
                        text:std::str::from_utf8(&body).map_err(err)?.to_owned(),
                    });
                }
                let ciphertext = protected_file::encode_global(&content, master)?;
                workspace::atomic_write(&path, &ciphertext, false)?;
            } else {
                let mut input = open_aes(&mut self.archive, index, self.password)?;
                let mut output = OpenOptions::new().write(true).create_new(true).open(&path).map_err(err)?;
                io::copy(&mut input, &mut output).map_err(err)?;
                output.flush().map_err(err)?;
            }
        }
        let restored = destination.join(format!("Note 导入 {}", workspace::clock()));
        fs::rename(&root, &restored).map_err(err)?;
        Ok(restored)
    }
}

fn read_limited(reader: impl Read, limit: usize) -> Result<Zeroizing<Vec<u8>>> {
    let mut bytes = Zeroizing::new(Vec::new());
    reader.take(limit as u64 + 1).read_to_end(&mut bytes).map_err(err)?;
    if bytes.len() > limit { return Err("备份中的文件超过支持容量。".into()); }
    Ok(bytes)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::file_protection;
    use workspace::note_relative;

    #[test]
    fn encrypted_zip_moves_only_originally_protected_files_to_the_new_key() {
        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("original profile");
        let next_home = sandbox.path().join("new profile");
        let old_key = file_protection::provision_hello(&home).unwrap();
        let new_key = file_protection::provision_hello(&next_home).unwrap();
        let library = Library::open(sandbox.path().join("source")).unwrap();
        let plain = library.change("create:md", "", "普通文件").unwrap();
        fs::write(library.root.join(&plain), "Keep plaintext after import").unwrap();
        let plain_private = library.change("create:md", "", "机密笔记").unwrap();
        fs::write(library.root.join(&plain_private), "Original historical text").unwrap();
        let document = library.read(&plain_private).unwrap();
        let revision = library.save(&plain_private, "Current private text", &document.revision).unwrap();
        library.encrypt_with_master(&plain_private, &revision, &old_key).unwrap();
        let private = note_relative(&plain_private);
        let cipher = fs::read(library.root.join(&private)).unwrap();
        let plain_db = library.change("create:db", "", "已回收的加密数据库").unwrap();
        let sqlite_image = fs::read(library.root.join(&plain_db)).unwrap();
        let revision = library.read(&plain_db).unwrap().revision;
        library.encrypt_with_master(&plain_db, &revision, &old_key).unwrap();
        let db = note_relative(&plain_db);
        let trash = library.change("trash", &db, "").unwrap();
        let output = sandbox.path().join("portable.zip");
        let password = "测试-Note-ZIP-82";
        let missing = sandbox.path().join("missing.zip");
        assert!(export_zip(&library, &missing, Some(&new_key), password, &serde_json::Value::Null).is_err());
        assert!(!missing.exists());
        export_zip(&library, &output, Some(&old_key), password, &serde_json::Value::Null).unwrap();
        assert_eq!(fs::read(library.root.join(&private)).unwrap(), cipher);
        assert!(ZipImport::open(&output, "wrong-password").is_err());
        let mut zip = ZipArchive::new(File::open(&output).unwrap()).unwrap();
        assert!(zip.by_name(&format!("{LIBRARY}{private}")).is_err());
        let mut text = String::new();
        zip.by_name_decrypt(&format!("{LIBRARY}{private}"), password.as_bytes()).unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "Current private text");
        let image_name = format!("{LIBRARY}{}/trash/{trash}/content", workspace::PRIVATE);
        let mut image = Vec::new();
        zip.by_name_decrypt(&image_name, password.as_bytes()).unwrap().read_to_end(&mut image).unwrap();
        assert_eq!(image, sqlite_image);
        let dest = sandbox.path().join("imported");
        fs::create_dir(&dest).unwrap();
        assert!(ZipImport::open(&output, password).unwrap().import(&dest, None).is_err());
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
        let root = ZipImport::open(&output, password).unwrap().import(&dest, Some(&new_key)).unwrap();
        let restored = Library::open_existing(&root).unwrap();
        assert_eq!(restored.read(&plain).unwrap().text, "Keep plaintext after import");
        assert!(restored.read(&private).is_err());
        assert!(restored.unlock_with_master(&private, &old_key).is_err());
        restored.unlock_with_master(&private, &new_key).unwrap();
        assert_eq!(restored.read(&private).unwrap().text, "Current private text");
        let history = restored.history(&private).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(restored.change("snapshot", &private, &history[0].id).unwrap(), "Original historical text");
        let db = restored.change("restore", &trash, "").unwrap();
        assert!(protected_file::protected(&root.join(&db)));
        restored.unlock_with_master(&db, &new_key).unwrap();
        restored.decrypt_with_master(&db, &new_key).unwrap();
        assert_eq!(fs::read(root.join(workspace::plain_relative(&db))).unwrap(), sqlite_image);
    }
}
