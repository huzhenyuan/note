use crate::workspace::{self, Library, Result};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const PREFERENCE: &str = "library-root.json";

pub fn saved_library(home: &Path) -> Result<Option<Library>> {
    let path = home.join(PREFERENCE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("无法读取资料库设置：{error}")),
    };
    let root: PathBuf =
        serde_json::from_slice(&bytes).map_err(|_| "资料库设置无法读取，请重新选择根目录。")?;
    if !root.is_absolute() {
        return Err("资料库路径无效，请重新选择根目录。".into());
    }
    Library::open_existing(&root)
        .map(Some)
        .map_err(|error| format!("上次选择的资料库无法打开：{}（{error}）", root.display()))
}

pub fn remember(home: &Path, library: &Library) -> Result<()> {
    let bytes = serde_json::to_vec(&library.root).map_err(|error| error.to_string())?;
    fs::create_dir_all(home).map_err(|error| error.to_string())?;
    let path = home.join(PREFERENCE);
    workspace::atomic_write(&path, &bytes, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_uses_only_a_chosen_directory_and_can_replace_an_unavailable_choice() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("state");
        let old = home.join("Note");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("旧资料.md"), "原来就在这里").unwrap();
        assert!(saved_library(&home).unwrap().is_none());
        let chosen = temp.path().join("我的笔记");
        fs::create_dir(&chosen).unwrap();
        let library = Library::open_existing(&chosen).unwrap();
        assert!(library.listing().unwrap().entries.is_empty());
        assert_eq!(fs::read_dir(&chosen).unwrap().count(), 0);
        remember(&home, &library).unwrap();
        assert_eq!(saved_library(&home).unwrap().unwrap().root, library.root);
        fs::remove_dir(&chosen).unwrap();
        assert!(saved_library(&home).is_err());
        assert!(!chosen.exists());
        let replacement = Library::open_existing(&old).unwrap();
        remember(&home, &replacement).unwrap();
        assert_eq!(
            saved_library(&home).unwrap().unwrap().root,
            replacement.root
        );
        assert_eq!(
            fs::read_to_string(old.join("旧资料.md")).unwrap(),
            "原来就在这里"
        );
    }
}
