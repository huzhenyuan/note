use crate::workspace::Result;
#[cfg(windows)]
use crate::workspace::atomic_write;
#[cfg(windows)]
use std::fs;
#[cfg(not(target_os = "macos"))]
use std::path::Path;
#[cfg(windows)]
use zeroize::Zeroize;
#[cfg(not(target_os = "macos"))]
use zeroize::Zeroizing;

#[cfg(windows)]
fn crypt(input: &[u8], domain: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN},
    };
    let blob = |bytes: &[u8]| CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr().cast_mut() };
    let input = blob(input);
    let entropy = blob(domain);
    let mut output = CRYPT_INTEGER_BLOB::default();
    // Windows owns the output buffer until LocalFree.
    let status = unsafe {
        if protect {
            CryptProtectData(&input, ptr::null(), &entropy, ptr::null(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), &entropy, ptr::null(), ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        }
    };
    if status == 0 || output.pbData.is_null() {
        return Err("无法使用当前 Windows 用户的本机凭据。".into());
    }
    unsafe {
        let buffer = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let bytes = Zeroizing::new(buffer.to_vec());
        buffer.zeroize();
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}

#[cfg(windows)]
pub fn store(path: &Path, data: &[u8], domain: &[u8], replace: bool) -> Result<()> {
    let protected = crypt(data, domain, true)?;
    atomic_write(path, &protected, replace)
}

#[cfg(windows)]
pub fn load(path: &Path, domain: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let data = match fs::read(path) {
        Ok(data) if data.len() <= 65_536 => data,
        Ok(_) => return Err("本机凭据文件超过允许大小。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    crypt(&data, domain, false).map(Some)
}

// macOS 不再走登录钥匙串：ad-hoc 签名每次构建都会换 cdhash，钥匙串的访问控制
// 认不出来，于是每开一个受保护文件都要输一次登录密码，而且 Touch ID 满足不了它
// （条目是通用密码，没有生物识别策略）。改为和 Windows 分支一样落在应用目录的
// 0600 文件里；旧版本留在钥匙串里的条目在第一次读到时迁移过来，之后不再碰钥匙串。
#[cfg(target_os = "macos")]
mod local {
    use super::Result;
    use std::{fs, io::ErrorKind, os::unix::fs::PermissionsExt, path::Path};
    use zeroize::Zeroizing;

    const SERVICE: &str = "local.note.app";
    const MAX: u64 = 65_536;

    fn account(path: &Path, domain: &[u8]) -> String {
        format!("{}:{}", String::from_utf8_lossy(domain), path.to_string_lossy())
    }

    pub fn load(path: &Path, domain: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        match fs::read(path) {
            Ok(data) if data.len() as u64 <= MAX => Ok(Some(Zeroizing::new(data))),
            Ok(_) => Err("本机凭据文件超过允许大小。".into()),
            Err(error) if error.kind() == ErrorKind::NotFound => migrate(path, domain),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn store(path: &Path, data: &[u8], _domain: &[u8], _replace: bool) -> Result<()> {
        write(path, data)
    }

    fn write(path: &Path, data: &[u8]) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        crate::workspace::atomic_write(path, data, true)?;
        let mut permissions = fs::metadata(path).map_err(|error| error.to_string())?.permissions();
        permissions.set_mode(0o600);
        fs::set_permissions(path, permissions).map_err(|error| error.to_string())
    }

    /// 失败计数没有迁移价值（重建就是从零计），迁移反而会为每个受保护文件多弹一次框。
    fn worth_migrating(domain: &[u8]) -> bool {
        !domain.ends_with(b".attempts.v1")
    }

    fn migrate(path: &Path, domain: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        if !worth_migrating(domain) {
            return Ok(None);
        }
        let Some(secret) = legacy(&account(path, domain))? else { return Ok(None) };
        // 迁移写入失败不该挡住解锁：先把秘密交出去，下次再尝试落盘。
        let _ = write(path, &secret);
        Ok(Some(secret))
    }

    fn legacy(account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        use security_framework::passwords::get_generic_password;
        match get_generic_password(SERVICE, account) {
            Ok(data) => Ok(Some(Zeroizing::new(data))),
            Err(error) if error.code() == security_framework_sys::base::errSecItemNotFound => Ok(None),
            Err(error) => Err(format!("无法迁移钥匙串中的旧凭据：{error}")),
        }
    }
}

#[cfg(target_os = "macos")]
pub use local::{load, store};

#[cfg(not(any(windows, target_os = "macos")))]
pub fn store(_: &Path, _: &[u8], _: &[u8], _: bool) -> Result<()> {
    Err("当前平台不支持 Note 的本机凭据存储。".into())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn load(_: &Path, _: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
    Err("当前平台不支持 Note 的本机凭据存储。".into())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn credentials_live_in_a_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault-device.bin");
        let secret = [7u8; 32];
        store(&path, &secret, b"Note.vault.device.v1", false).unwrap();
        assert_eq!(&load(&path, b"Note.vault.device.v1").unwrap().unwrap()[..], &secret);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // 失败计数不迁移，缺文件时直接返回空，不碰钥匙串。
        assert!(load(&dir.path().join("file-attempt-x.bin"), b"Note.file.attempts.v1")
            .unwrap()
            .is_none());
    }
}
