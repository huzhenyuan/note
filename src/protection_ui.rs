use crate::{access::Access, app_data, workspace::Result, Session, NO_LIBRARY};
use note::{
    file_protection,
    library_export::{self, ZipImport},
    workspace,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

#[cfg(windows)]
fn handle(window: &WebviewWindow) -> Result<usize> {
    Ok(window.hwnd().map_err(|error| error.to_string())?.0 as usize)
}

#[cfg(not(windows))]
fn handle(_window: &WebviewWindow) -> Result<usize> {
    Ok(0)
}

#[tauri::command]
pub(crate) fn hello_session(app: AppHandle) -> bool {
    app.state::<Access>().active()
}

#[tauri::command]
pub(crate) async fn hello_login(window: WebviewWindow) -> Result<()> {
    let handle = handle(&window)?;
    let app = window.app_handle().clone();
    let generation = app.state::<Access>().generation();
    tauri::async_runtime::spawn_blocking(move || {
        verify_hello(handle, "登录 Note")?;
        app.state::<Access>().login(generation)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn hello_lock(app: AppHandle) {
    app.state::<Access>().lock();
    if let Some(library) = app.state::<Session>().lock().unwrap().as_ref() {
        library.lock_vault();
    }
    let _ = app.emit("note-locked", ());
}

#[tauri::command]
pub(crate) async fn show_recovery_code(window: WebviewWindow) -> Result<String> {
    let handle = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    tauri::async_runtime::spawn_blocking(move || {
        verify_hello(handle, "查看 Note 离线恢复密钥")?;
        app.state::<Access>().require(generation)?;
        file_protection::recovery_code(&home)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn import_recovery_profile(window: WebviewWindow, code: String) -> Result<bool> {
    let handle = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    let code = Zeroizing::new(code);
    let Some(path) = app
        .dialog()
        .file()
        .set_title("打开 Note 恢复配置")
        .add_filter("Note 恢复配置", &["key"])
        .blocking_pick_file()
    else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        verify_hello(handle, "恢复 Note 加密配置")?;
        app.state::<Access>().require(generation)?;
        file_protection::import_recovery(&home, &path, &code)?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn open_library_backup(window: WebviewWindow, code: String) -> Result<Option<crate::workspace::Listing>> {
    if window.label() != "main" { return Err("请在资料库窗口打开备份。".into()); }
    let hwnd = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    let code = Zeroizing::new(code);
    let Some(folder) = app.dialog().file().set_parent(&window)
        .set_title("选择 Note 导出的文件夹").blocking_pick_folder() else { return Ok(None); };
    let folder = folder.into_path().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (library, recovery) = library_export::open_backup(&folder)?;
        let listing = library.listing()?;
        if let Some(recovery) = recovery {
            if !file_protection::recovery_matches_hello(&home, &recovery)? {
                if code.trim().is_empty() { return Err("请输入该备份的离线恢复密钥。".into()); }
                verify_hello(hwnd, "将 Note 备份绑定到此设备")?;
                app.state::<Access>().require(generation)?;
                file_protection::import_recovery(&home, &recovery, &code)?;
            }
        }
        let session = app.state::<Session>();
        let mut current = session.lock().unwrap();
        app.state::<Access>().require(generation)?;
        if crate::override_library_root().is_none() {
            note::library_root::remember(&home, &library)?;
        }
        crate::check_history_on_open(&app, Some((&library, &listing)), false);
        *current = Some(library);
        Ok(Some(listing))
    }).await.map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Operation {
    Encrypt,
    Unlock,
    Decrypt,
    Migrate,
}

/// 加密/取消加密会重命名文件，命令需要把新路径交回前端以便刷新标签页。
#[derive(Serialize)]
pub(crate) struct ProtectionResult {
    pub(crate) remaining: usize,
    pub(crate) path: String,
}

#[tauri::command]
pub(crate) async fn manage_file_protection(
    window: WebviewWindow,
    relative: String,
    operation: Operation,
    revision: Option<String>,
    old_pin: Option<String>,
) -> Result<ProtectionResult> {
    if window.label() != "main" {
        return Err("请从 Note 资料库窗口管理文件加密。".into());
    }
    let handle = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    let root = app
        .state::<Session>()
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .root
        .clone();
    let old_pin = old_pin.map(Zeroizing::new);
    tauri::async_runtime::spawn_blocking(move || {
        verify_hello(handle, "验证身份以管理 Note 加密文件")?;
        let session = app.state::<Session>();
        let current = session.lock().unwrap();
        let library = current.as_ref().ok_or(NO_LIBRARY)?;
        app.state::<Access>().require(generation)?;
        if library.root != root {
            return Err("当前资料库已切换，请重新操作。".into());
        }
        let master = match operation {
            Operation::Encrypt | Operation::Migrate => file_protection::provision_hello(&home)?,
            Operation::Unlock | Operation::Decrypt => file_protection::hello_master(&home)?,
        };
        let (remaining, path) = match operation {
            Operation::Encrypt => {
                let remaining = library.encrypt_with_master(
                    &relative,
                    revision.as_deref().ok_or("文件版本不可用。")?,
                    &master,
                )?;
                (remaining, workspace::note_relative(&relative))
            }
            Operation::Unlock => {
                library.unlock_with_master(&relative, &master)?;
                (0, relative)
            }
            Operation::Decrypt => {
                library.decrypt_with_master(&relative, &master)?;
                (0, workspace::plain_relative(&relative))
            }
            Operation::Migrate => {
                library.migrate_file_protection(
                    &relative,
                    &home,
                    old_pin.as_deref().map(String::as_str)
                        .ok_or("请输入此旧文件加密时设置的 PIN。")?,
                    &master,
                )?;
                (0, workspace::note_relative(&relative))
            }
        };
        Ok(ProtectionResult { remaining, path })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn export_library(
    window: WebviewWindow,
    password: String,
    preferences: serde_json::Value,
) -> Result<Option<String>> {
    if window.label() != "main" {
        return Err("请从 Note 资料库窗口导出。".into());
    }
    let handle = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    let password = Zeroizing::new(password);
    if password.trim().chars().count()<8 || password.len()>1024 { return Err("ZIP 密码至少需要 8 个字符。".into()); }
    let root = app
        .state::<Session>()
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .root
        .clone();
    let Some(path) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("保存资料库 ZIP")
        .set_file_name("Note 资料库.zip")
        .add_filter("ZIP 压缩包", &["zip"])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let mut destination = path.into_path().map_err(|error| error.to_string())?;
    if !destination.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) { destination.set_extension("zip"); }
    tauri::async_runtime::spawn_blocking(move || {
        verify_hello(handle, "授权解密并导出 Note 资料库 ZIP")?;
        let session = app.state::<Session>();
        let current = session.lock().unwrap();
        let library = current.as_ref().ok_or(NO_LIBRARY)?;
        app.state::<Access>().require(generation)?;
        if library.root != root {
            return Err("当前资料库已切换，请重新操作。".into());
        }
        let master = file_protection::hello_master(&home).ok();
        library_export::export_zip(library, &destination, master.as_ref(), &password, &preferences).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn import_library_zip(window: WebviewWindow, password: String) -> Result<Option<crate::workspace::Listing>> {
    if window.label() != "main" { return Err("请从资料库窗口导入 ZIP。".into()); }
    let hwnd = handle(&window)?;
    let app = window.app_handle().clone();
    let home = app_data(&app)?;
    let generation = app.state::<Access>().generation();
    let password = Zeroizing::new(password);
    let Some(archive) = app.dialog().file().set_parent(&window).set_title("选择 Note 迁移 ZIP")
        .add_filter("ZIP 压缩包", &["zip"]).blocking_pick_file() else { return Ok(None); };
    let archive = archive.into_path().map_err(|error| error.to_string())?;
    let Some(destination) = app.dialog().file().set_parent(&window).set_title("选择新资料库的保存位置")
        .blocking_pick_folder() else { return Ok(None); };
    let destination = destination.into_path().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let import = ZipImport::open(&archive, &password)?;
        verify_hello(hwnd, "使用此电脑的 Windows Hello 导入 Note 备份")?;
        let session = app.state::<Session>();
        let mut current = session.lock().unwrap();
        app.state::<Access>().require(generation)?;
        let master = if import.needs_key() { Some(file_protection::provision_hello(&home)?) } else { None };
        let root = import.import(&destination, master.as_ref())?;
        let library = crate::workspace::Library::open_existing(&root)?;
        let listing = library.listing()?;
        if crate::override_library_root().is_none() { note::library_root::remember(&home, &library)?; }
        crate::check_history_on_open(&app, Some((&library, &listing)), false);
        *current = Some(library);
        Ok(Some(listing))
    }).await.map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn verify_hello(hwnd: usize, message: &str) -> Result<()> {
    use windows::{
        Security::Credentials::UI::{
            UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
        },
        Win32::{
            Foundation::HWND,
            System::WinRT::{
                IUserConsentVerifierInterop, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
            },
        },
    };
    use windows_core::{factory, HSTRING};
    use windows_future::IAsyncOperation;
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() };
        }
    }
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "无法初始化 Windows Hello。")?;
    let _apartment = Apartment;
    let available = UserConsentVerifier::CheckAvailabilityAsync()
        .and_then(|operation| operation.join())
        .map_err(|_| "无法检查 Windows Hello 状态。")?;
    if available != UserConsentVerifierAvailability::Available {
        return Err("此 Windows 账户的 Hello 当前不可用，请在 Windows 登录选项中检查。".into());
    }
    let verifier: IUserConsentVerifierInterop =
        factory::<UserConsentVerifier, IUserConsentVerifierInterop>()
            .map_err(|_| "当前 Windows 版本无法打开此验证窗口。")?;
    let result: IAsyncOperation<UserConsentVerificationResult> = unsafe {
        verifier.RequestVerificationForWindowAsync(HWND(hwnd as *mut _), &HSTRING::from(message))
    }
    .map_err(|_| "无法打开 Windows Hello 验证窗口。")?;
    match result.join() {
        Ok(value) if value == UserConsentVerificationResult::Verified => Ok(()),
        _ => Err("Windows Hello 验证未完成。".into()),
    }
}

// macOS 用 Touch ID / Mac 登录密码替代 Windows Hello。
#[cfg(target_os = "macos")]
fn verify_hello(_hwnd: usize, message: &str) -> Result<()> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::{sync::mpsc, time::Duration};

    let context = unsafe { LAContext::new() };
    let reason = NSString::from_str(message);
    let (sender, receiver) = mpsc::sync_channel(1);
    let reply = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        let result = if granted.as_bool() {
            Ok(())
        } else {
            let detail = unsafe { error.as_ref() }
                .map(|error| error.localizedDescription().to_string())
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "系统验证未完成。".into());
            Err(detail)
        };
        let _ = sender.send(result);
    });
    unsafe {
        context.evaluatePolicy_localizedReason_reply(
            LAPolicy::DeviceOwnerAuthentication,
            &reason,
            &reply,
        )
    };
    receiver
        .recv_timeout(Duration::from_secs(180))
        .map_err(|error| format!("等待系统验证超时：{error}"))??;
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn verify_hello(_hwnd: usize, _message: &str) -> Result<()> {
    Err("当前平台不支持本机身份验证。".into())
}
