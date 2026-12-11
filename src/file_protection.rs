#[cfg(test)]
use crate::workspace::clock;
use crate::{
    credentials, vault,
    workspace::{atomic_write, Result},
};
#[cfg(test)]
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    path::Path,
};
use zeroize::Zeroizing;

#[cfg(windows)]
const AUTH_NAME: &str = "Windows Hello";
#[cfg(target_os = "macos")]
const AUTH_NAME: &str = "Touch ID / Mac 密码";
#[cfg(not(any(windows, target_os = "macos")))]
const AUTH_NAME: &str = "本机验证";

const PROFILE: &str = "file-protection.key";
const HELLO: &str = "file-protection-hello.bin";
const MAGIC: &[u8; 8] = b"NOTEK001";
const RECOVERY_MAGIC: &[u8; 8] = b"NOTEK002";
const BINDING: &[u8] = b"Note.file-protection.hello.v1";
#[cfg(test)]
const ATTEMPTS: &[u8] = b"Note.file-protection.attempts.v1";

pub struct MasterKey {
    pub(crate) id: [u8; 16],
    pub(crate) key: Zeroizing<[u8; 32]>,
}
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
#[cfg(test)]
fn password_key(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    if password.chars().count() < 8 || password.len() > 1024 || password.trim().is_empty() {
        return Err("全局密码至少 8 个字符，且不能全为空白。".into());
    }
    let params = Params::new(65_536, 3, 4, Some(32)).map_err(error)?;
    let mut key = Zeroizing::new([0; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut key[..])
        .map_err(error)?;
    Ok(key)
}
fn profile(home: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let file = File::open(home.join(PROFILE)).map_err(error)?;
    file.take(113).read_to_end(&mut bytes).map_err(error)?;
    if bytes.len() != 112 || !(bytes.starts_with(MAGIC) || bytes.starts_with(RECOVERY_MAGIC)) {
        return Err("加密配置文件损坏或版本不受支持。".into());
    }
    Ok(bytes)
}
#[cfg(test)]
pub fn create(home: &Path, password: &str) -> Result<()> {
    if home.join(PROFILE).exists() {
        return Err("Note 已设置全局密码。".into());
    }
    let id = vault::random::<16>()?;
    let salt = vault::random::<16>()?;
    let key = Zeroizing::new(vault::random::<32>()?);
    let wrapping = password_key(password, &salt)?;
    let header = [MAGIC.as_slice(), &id, &salt].concat();
    let sealed = vault::encrypt(&wrapping[..], &header, &key[..])?;
    fs::create_dir_all(home).map_err(error)?;
    atomic_write(&home.join(PROFILE), &[header, sealed].concat(), false)
}
#[cfg(test)]
pub fn password(home: &Path, password: &str) -> Result<MasterKey> {
    let profile = profile(home)?;
    let attempts = home.join("file-protection-attempts.bin");
    let (failures, until): (u32, u64) = credentials::load(&attempts, ATTEMPTS)?
        .map_or(Ok((0, 0)), |data| {
            serde_json::from_slice(&data).map_err(|_| "尝试记录无法读取。")
        })?;
    if (clock() as u64) < until {
        return Err("尝试过于频繁，请稍后重试。".into());
    }
    let proof = (|| -> Result<MasterKey> {
        let wrapping = password_key(password, &profile[24..40])?;
        let key = vault::decrypt(&wrapping[..], &profile[..40], &profile[40..])
            .map_err(|_| "全局密码不正确或配置已损坏。")?;
        Ok(MasterKey {
            id: profile[8..24].try_into().map_err(error)?,
            key: Zeroizing::new(key.as_slice().try_into().map_err(error)?),
        })
    })();
    if proof.is_err() || attempts.exists() {
        let count = if proof.is_err() {
            failures.saturating_add(1)
        } else {
            0
        };
        let delay = if count < 3 {
            0
        } else {
            (1_u64 << count.min(6)).min(60) * 1000
        };
        let record = serde_json::to_vec(&(count, clock() as u64 + delay)).map_err(error)?;
        credentials::store(&attempts, &record, ATTEMPTS, attempts.exists())?;
    }
    proof
}
#[cfg(test)]
pub fn enroll_hello(home: &Path, master: &MasterKey) -> Result<()> {
    let bound = Zeroizing::new([master.id.as_slice(), &master.key[..]].concat());
    let path = home.join(HELLO);
    credentials::store(&path, &bound, BINDING, path.exists())
}
pub fn hello_master(home: &Path) -> Result<MasterKey> {
    let profile = profile(home)?;
    let bound = credentials::load(&home.join(HELLO), BINDING)?
        .ok_or_else(|| format!("找不到原有 {AUTH_NAME} 密钥绑定。请导入匹配的离线恢复配置。"))?;
    if !matches!(bound.len(), 48 | 80) || bound[..16] != profile[8..24] {
        return Err(format!("请为当前加密配置重新启用 {AUTH_NAME}。"));
    }
    Ok(MasterKey {
        id: bound[..16].try_into().map_err(error)?,
        key: Zeroizing::new(bound[16..48].try_into().map_err(error)?),
    })
}

fn config_lock(home: &Path) -> Result<File> {
    fs::create_dir_all(home).map_err(error)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(home.join("file-protection.lock"))
        .map_err(error)?;
    fs2::FileExt::lock_exclusive(&lock).map_err(error)?;
    Ok(lock)
}

fn store_recovery_profile(home: &Path, bound: &[u8], replace: bool) -> Result<()> {
    let header = [
        RECOVERY_MAGIC.as_slice(),
        &bound[..16],
        &vault::random::<16>()?,
    ]
    .concat();
    let wrapped = vault::encrypt(&bound[48..80], &header, &bound[16..48])?;
    atomic_write(&home.join(PROFILE), &[header, wrapped].concat(), replace)
}

/// Call only after a successful native Hello verification. Provisioning never
/// generates a replacement key for an existing profile.
pub fn provision_hello(home: &Path) -> Result<MasterKey> {
    let _lock = config_lock(home)?;
    let exists = home.join(PROFILE).exists();
    let existing = if exists { Some(profile(home)?) } else { None };
    let binding_path = home.join(HELLO);
    let mut binding = match credentials::load(&binding_path, BINDING)? {
        Some(bytes) => bytes,
        None if !exists => Zeroizing::new(vault::random::<48>()?.to_vec()),
        None => {
            return Err(
                format!("此加密配置没有可用的 {AUTH_NAME} 绑定。请导入原配置及离线恢复密钥。"),
            )
        }
    };
    if !matches!(binding.len(), 48 | 80)
        || existing
            .as_ref()
            .is_some_and(|head| head[8..24] != binding[..16])
    {
        return Err(
            format!("{AUTH_NAME} 绑定与当前加密配置不符。请保留现有配置并找回匹配的备份。"),
        );
    }
    if let Some(profile) = existing
        .as_ref()
        .filter(|head| head.starts_with(RECOVERY_MAGIC))
    {
        let code = binding
            .get(48..80)
            .ok_or("当前绑定缺少离线恢复密钥。请导入原来的恢复配置。")?;
        let key = vault::decrypt(code, &profile[..40], &profile[40..])?;
        if key[..] != binding[16..48] {
            return Err(format!("{AUTH_NAME} 绑定与离线恢复配置不符。"));
        }
    } else if binding.len() == 48 {
        binding.extend_from_slice(&Zeroizing::new(vault::random::<32>()?)[..]);
        credentials::store(&binding_path, &binding, BINDING, binding_path.exists())?;
    }
    if existing.as_ref().is_none_or(|head| head.starts_with(MAGIC)) {
        store_recovery_profile(home, &binding, exists)?;
    }
    hello_master(home)
}

pub fn recovery_code(home: &Path) -> Result<String> {
    provision_hello(home)?;
    let binding = credentials::load(&home.join(HELLO), BINDING)?.ok_or("没有恢复密钥。")?;
    let code = binding.get(48..80).ok_or("恢复密钥不可用。")?;
    Ok(B64.encode(code))
}

/// Pair an offline backup with this Windows account after Hello verification.
fn read_recovery_profile(backup: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(backup)
        .map_err(error)?
        .take(113)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() != 112 || !bytes.starts_with(RECOVERY_MAGIC) {
        return Err("请选择 Note 导出的离线恢复配置文件。".into());
    }
    Ok(bytes)
}

pub fn recovery_matches_hello(home: &Path, backup: &Path) -> Result<bool> {
    let bytes = read_recovery_profile(backup)?;
    Ok(hello_master(home).is_ok_and(|master| master.id == bytes[8..24]))
}

pub fn import_recovery(home: &Path, backup: &Path, code: &str) -> Result<()> {
    let _lock = config_lock(home)?;
    let bytes = read_recovery_profile(backup)?;
    let recovery = Zeroizing::new(B64.decode(code.trim()).map_err(|_| "离线恢复密钥无效。")?);
    let key = vault::decrypt(&recovery, &bytes[..40], &bytes[40..])?;
    let exists = home.join(PROFILE).exists();
    if exists && profile(home)?[8..24] != bytes[8..24] {
        return Err("当前 Note 使用另一份加密配置。请在独立配置中验证该备份。".into());
    }
    let binding = Zeroizing::new([&bytes[8..24], &key, &recovery].concat());
    let path = home.join(HELLO);
    if let Ok(Some(current)) = credentials::load(&path, BINDING) {
        if current.get(..48) != Some(&binding[..48]) {
            return Err("恢复配置与本机已有的文件密钥不符。".into());
        }
    }
    credentials::store(&path, &binding, BINDING, path.exists())?;
    atomic_write(&home.join(PROFILE), &bytes, exists)
}

pub fn write_recovery_profile(home: &Path, dest: &Path) -> Result<()> {
    provision_hello(home)?;
    atomic_write(dest, &profile(home)?, false)
}
#[cfg(test)]
pub fn disable_hello(home: &Path) -> Result<()> {
    match fs::remove_file(home.join(HELLO)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(cause) => Err(error(cause)),
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn migrates_existing_hello_binding_without_changing_the_file_key() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let old_password = "temporary legacy credential";
        create(home, old_password).unwrap();
        let original_profile = profile(home).unwrap();
        assert!(provision_hello(home).is_err());
        assert_eq!(profile(home).unwrap(), original_profile);
        let before = password(home, old_password).unwrap();
        enroll_hello(home, &before).unwrap();
        let after = provision_hello(home).unwrap();
        assert_eq!(before.id, after.id);
        assert!(*before.key == *after.key);
        assert!(profile(home).unwrap().starts_with(RECOVERY_MAGIC));
        assert_eq!(recovery_code(home).unwrap(), recovery_code(home).unwrap());
    }
}
