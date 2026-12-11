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

#[cfg(target_os = "macos")]
mod keychain {
    use super::Result;
    use security_framework::passwords::{get_generic_password, set_generic_password};
    use std::path::Path;
    use zeroize::Zeroizing;

    const SERVICE: &str = "local.quiet.tauri.prototype";

    fn account(path: &Path, domain: &[u8]) -> String {
        format!("{}:{}", String::from_utf8_lossy(domain), path.to_string_lossy())
    }

    pub fn load(path: &Path, domain: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        match get_generic_password(SERVICE, &account(path, domain)) {
            Ok(data) => Ok(Some(Zeroizing::new(data))),
            Err(error)
                if error.code()
                    == security_framework_sys::base::errSecItemNotFound as i32 =>
            {
                Ok(None)
            }
            Err(error) => Err(format!("无法读取钥匙串凭据：{error}")),
        }
    }

    pub fn store(path: &Path, data: &[u8], domain: &[u8], _replace: bool) -> Result<()> {
        // 钥匙串条目按服务+账户定位，set 自带创建/更新语义。
        set_generic_password(SERVICE, &account(path, domain), data)
            .map_err(|error| format!("无法写入钥匙串：{error}"))
    }
}

#[cfg(target_os = "macos")]
pub use keychain::{load, store};

#[cfg(not(any(windows, target_os = "macos")))]
pub fn store(_: &Path, _: &[u8], _: &[u8], _: bool) -> Result<()> {
    Err("当前平台不支持 Note 的本机凭据存储。".into())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn load(_: &Path, _: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
    Err("当前平台不支持 Note 的本机凭据存储。".into())
}
