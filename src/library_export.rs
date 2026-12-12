use crate::{
    file_protection::{self, MasterKey},
    protected_file,
    workspace::{self, Library, Result},
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

mod migration;
pub use migration::{export_zip, ZipImport};

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ExportMode {
    Plain,
    Backup,
}

#[derive(Debug, Serialize)]
pub struct ExportResult {
    pub directory: String,
    pub needs_original_key: usize,
}

pub fn open_backup(folder: &Path) -> Result<(Library, Option<PathBuf>)> {
    let directory = folder.join("资料库");
    let workspace = folder.join("Note 工作区.json");
    if !directory.is_dir() || !workspace.is_file()
        || [folder, &directory, &workspace].into_iter().any(workspace::is_link)
    {
        return Err("请选择包含「资料库」和「Note 工作区.json」的 Note 导出文件夹。".into());
    }
    let profile = folder.join("Note 恢复配置.key");
    let recovery = match profile.symlink_metadata() {
        Ok(meta) if meta.is_file() && !workspace::is_link(&profile) => Some(profile),
        Ok(_) => return Err("备份中的恢复配置文件不可用。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(err(error)),
    };
    Ok((Library::open_existing(&directory)?, recovery))
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn export(
    root: &Path,
    destination: &Path,
    home: &Path,
    master: Option<&MasterKey>,
    mode: ExportMode,
    preferences: &serde_json::Value,
) -> Result<ExportResult> {
    if root.join(crate::vault::STORAGE).exists() {
        return Err("请先使用兼容版本迁移旧版加密资料库。".into());
    }
    let root = root.canonicalize().map_err(err)?;
    let destination = destination.canonicalize().map_err(err)?;
    if destination.starts_with(&root) {
        return Err("请选择资料库之外的导出位置。".into());
    }
    let staging = tempfile::Builder::new()
        .prefix(".note-export-")
        .tempdir_in(&destination)
        .map_err(err)?;
    let exported = staging.path().join("资料库");
    let mut protected = Vec::new();
    copy_directory(&root, &exported, &exported, &mut protected)?;
    let target = Library::open(exported)?;
    let mut failures = Vec::new();
    for relative in protected {
        let display = relative.to_string_lossy().replace('\\', "/");
        let path = target.root.join(&relative);
        let outcome = match master {
            Some(master) if mode == ExportMode::Backup => {
                protected_file::unlock_global(&path, master).map(|_| ())
            }
            Some(master) => match trash_item(&target.root, &relative) {
                Some(item) => target.decrypt_trashed_for_export(&item, &path, master),
                None => target.decrypt_with_master(&display, master),
            },
            None => Err("没有可用的 Note 文件加密配置。".into()),
        };
        if let Err(error) = outcome {
            failures.push(format!("{display}：{error}"));
        }
    }
    let needs_original_key = failures.len();
    if needs_original_key > 0 && mode == ExportMode::Plain {
        failures.truncate(12);
        return Err(format!(
            "有 {needs_original_key} 个加密文件无法导出。\n{}",
            failures.join("\n")
        ));
    }
    if mode == ExportMode::Backup && master.is_some() {
        file_protection::write_recovery_profile(home, &staging.path().join("Note 恢复配置.key"))?;
    }
    if !failures.is_empty() {
        fs::write(
            staging.path().join("需原密钥的文件.txt"),
            failures.join("\r\n"),
        )
        .map_err(err)?;
    }
    let preferences = serde_json::to_vec_pretty(preferences).map_err(err)?;
    fs::write(staging.path().join("Note 工作区.json"), preferences).map_err(err)?;
    let label = if mode == ExportMode::Plain {
        "Note 明文导出"
    } else {
        "Note 备份"
    };
    let final_path = destination.join(format!("{label} {}", workspace::clock()));
    fs::rename(staging.path(), &final_path).map_err(err)?;
    let directory = final_path.to_string_lossy();
    let directory = if let Some(unc) = directory.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        directory
            .strip_prefix(r"\\?\")
            .unwrap_or(&directory)
            .to_owned()
    };
    Ok(ExportResult {
        directory,
        needs_original_key,
    })
}

fn trash_item(root: &Path, relative: &Path) -> Option<PathBuf> {
    let mut parts = relative.components();
    let metadata = parts.next()?.as_os_str();
    if !workspace::is_metadata_name(metadata.to_str()?) || parts.next()?.as_os_str() != "trash" {
        return None;
    }
    let id = parts.next()?.as_os_str();
    (parts.next()?.as_os_str() == "content").then(|| root.join(metadata).join("trash").join(id))
}

fn copy_directory(
    source: &Path,
    target: &Path,
    base: &Path,
    protected: &mut Vec<PathBuf>,
) -> Result<()> {
    fs::create_dir(target).map_err(err)?;
    for item in fs::read_dir(source).map_err(err)? {
        let item = item.map_err(err)?;
        let path = item.path();
        let name = item.file_name();
        let next = target.join(&name);
        if workspace::is_link(&path) {
            return Err(format!("导出遇到重解析点：{}", path.display()));
        }
        let type_of = item.file_type().map_err(err)?;
        if type_of.is_dir() {
            copy_directory(&path, &next, base, protected)?;
        } else if type_of.is_file() {
            let name = name.to_string_lossy().to_ascii_lowercase();
            if [".sqlite-wal", ".sqlite-shm", ".sqlite-journal"]
                .iter()
                .any(|suffix| name.ends_with(suffix))
                && path
                    .with_file_name(
                        item.file_name()
                            .to_string_lossy()
                            .rsplit_once('-')
                            .map_or("", |(stem, _)| stem),
                    )
                    .is_file()
            {
                continue;
            }
            if protected_file::protected(&path) {
                fs::copy(&path, &next).map_err(err)?;
                protected.push(next.strip_prefix(base).map_err(err)?.to_owned());
            } else if name.ends_with(".sqlite") {
                let database = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(err)?;
                database.busy_timeout(Duration::from_secs(3)).map_err(err)?;
                database.backup("main", &next, None).map_err(err)?;
            } else {
                fs::copy(&path, &next).map_err(err)?;
            }
        } else {
            return Err(format!("无法导出此资源：{}", path.display()));
        }
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use workspace::note_relative;

    #[test]
    fn export_keeps_history_and_sqlite_data_and_can_restore_on_another_profile() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("library");
        let home = temp.path().join("device");
        let destination = temp.path().join("exports");
        fs::create_dir(&destination).unwrap();
        let library = Library::open(root.clone()).unwrap();
        let master = file_protection::provision_hello(&home).unwrap();
        let protect = |name| {
            let path = library.change("create:md", "", name).unwrap();
            fs::write(root.join(&path), "# 第一版\r\n").unwrap();
            let old = library.read(&path).unwrap();
            let revision = library.save(&path, "# 第二版\n", &old.revision).unwrap();
            library
                .encrypt_with_master(&path, &revision, &master)
                .unwrap();
            note_relative(&path)
        };
        let path = protect("可恢复笔记");
        let trash_path = protect("回收的笔记");
        let trash_id = library.change("trash", &trash_path, "").unwrap();
        let cipher = fs::read(root.join(&path)).unwrap();
        let plain_db = library.change("create:db", "", "加密数据库").unwrap();
        let db_path = root.join(&plain_db);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE other_data(value TEXT); INSERT INTO other_data VALUES ('SQLite private marker');").unwrap();
        let revision = library.read(&plain_db).unwrap().revision;
        assert!(library.encrypt_with_master(&plain_db, &revision, &master).is_err());
        drop(conn);
        let opened = library.read(&plain_db).unwrap();
        let mut book: serde_json::Value = serde_json::from_str(&opened.text).unwrap();
        book["sheets"][0]["fields"][0]["name"] = "数据库历史".into();
        library.save(&plain_db, &book.to_string(), &opened.revision).unwrap();
        let before_encryption = library.read(&plain_db).unwrap();
        library.encrypt_with_master(&plain_db, &before_encryption.revision, &master).unwrap();
        let encrypted_db = note_relative(&plain_db);
        assert!(library.read(&encrypted_db).is_err());
        library.unlock_with_master(&encrypted_db, &master).unwrap();
        let open_cipher = library.read(&encrypted_db).unwrap();
        assert_eq!(open_cipher.text, before_encryption.text);
        book["sheets"][0]["fields"][0]["name"] = "加密后修改".into();
        library.save(&encrypted_db, &book.to_string(), &open_cipher.revision).unwrap();
        let private_db = fs::read(root.join(&encrypted_db)).unwrap();
        assert!(protected_file::protected(root.join(&encrypted_db).as_path()));
        assert!(!private_db.windows(21).any(|value| value == b"SQLite private marker"));
        let database = Connection::open(root.join("数据.sqlite")).unwrap();

        database.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('正常');").unwrap();
        assert!(root.join("数据.sqlite-wal").is_file());
        let prefs = serde_json::json!({"comments":{"可恢复笔记.md":[]}});

        let plain = export(
            &root,
            &destination,
            &home,
            Some(&master),
            ExportMode::Plain,
            &prefs,
        )
        .unwrap();
        let plain_dir = Path::new(&plain.directory);
        let (output, profile) = open_backup(plain_dir).unwrap();
        assert!(profile.is_none());
        // 明文导出会把文件恢复成不带 .note 的原名。
        let plain_db = workspace::plain_relative(&encrypted_db);
        assert!(output.read(&plain_db).unwrap().text.contains("加密后修改"));
        assert_eq!(output.history(&plain_db).unwrap().len(), 2);
        let rebuilt = Connection::open(output.root.join(&plain_db)).unwrap();
        assert_eq!(rebuilt.query_row("SELECT value FROM other_data", [], |row| row.get::<_, String>(0)).unwrap(), "SQLite private marker");
        let restored = output.change("restore", &trash_id, "").unwrap();
        let plain_path = workspace::plain_relative(&path);
        for item in [&plain_path, &restored] {
            assert_eq!(output.read(item).unwrap().text, "# 第二版\n");
            let history = output.history(item).unwrap();
            assert_eq!(history.len(), 1);
            assert_eq!(
                output.change("snapshot", item, &history[0].id).unwrap(),
                "# 第一版\r\n"
            );
        }
        assert!(!output.root.join("数据.sqlite-wal").exists());
        let copied = Connection::open(output.root.join("数据.sqlite")).unwrap();
        assert_eq!(
            copied
                .query_row("SELECT body FROM notes", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "正常"
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &fs::read(plain_dir.join("Note 工作区.json")).unwrap()
            )
            .unwrap(),
            prefs
        );

        let plain_orphan = library.change("create:md", "", "旧配置笔记").unwrap();
        let old_master = file_protection::provision_hello(&temp.path().join("old")).unwrap();
        library
            .encrypt_with_master(
                &plain_orphan,
                &library.read(&plain_orphan).unwrap().revision,
                &old_master,
            )
            .unwrap();
        let orphan = note_relative(&plain_orphan);
        let before = fs::read_dir(&destination).unwrap().count();
        assert!(export(
            &root,
            &destination,
            &home,
            Some(&master),
            ExportMode::Plain,
            &prefs
        )
        .unwrap_err()
        .contains("旧配置笔记"));
        assert_eq!(fs::read_dir(&destination).unwrap().count(), before);
        let backup = export(
            &root,
            &destination,
            &home,
            Some(&master),
            ExportMode::Backup,
            &prefs,
        )
        .unwrap();
        assert_eq!(backup.needs_original_key, 1);
        let backup_dir = Path::new(&backup.directory);
        let (backup_library, recovery_file) = open_backup(backup_dir).unwrap();
        assert!(file_protection::recovery_matches_hello(&home, &recovery_file.unwrap()).unwrap());
        assert_eq!(fs::read(backup_library.root.join(&encrypted_db)).unwrap(), private_db);
        assert!(fs::read_to_string(backup_dir.join("需原密钥的文件.txt"))
            .unwrap()
            .contains(&orphan));
        for item in [&path, &orphan] {
            assert_eq!(
                fs::read(backup_dir.join("资料库").join(item)).unwrap(),
                fs::read(root.join(item)).unwrap()
            );
        }
        assert_eq!(fs::read(root.join(&path)).unwrap(), cipher);

        let replacement_home = temp.path().join("replacement");
        let code = file_protection::recovery_code(&home).unwrap();
        let key_file = backup_dir.join("Note 恢复配置.key");
        assert!(file_protection::import_recovery(&replacement_home, &key_file, "wrong").is_err());
        assert!(
            file_protection::import_recovery(&temp.path().join("old"), &key_file, &code).is_err()
        );
        file_protection::import_recovery(&replacement_home, &key_file, &code).unwrap();
        let saved_key = file_protection::hello_master(&replacement_home).unwrap();
        backup_library.unlock_with_master(&encrypted_db, &saved_key).unwrap();
        assert!(backup_library.read(&encrypted_db).unwrap().text.contains("加密后修改"));
        backup_library.decrypt_with_master(&encrypted_db, &saved_key).unwrap();
        assert_eq!(backup_library.history(&plain_db).unwrap().len(), 2);
        assert!(backup_library.read(&plain_db).unwrap().text.contains("加密后修改"));
        let backup_lib = Library::open(backup_dir.join("资料库")).unwrap();
        backup_lib.unlock_with_master(&path, &saved_key).unwrap();
        assert_eq!(backup_lib.read(&path).unwrap().text, "# 第二版\n");
        assert!(backup_lib.root.join(&path).is_file());
        assert!(export(
            &root,
            &root,
            &home,
            Some(&master),
            ExportMode::Backup,
            &prefs
        )
        .is_err());
    }
}
