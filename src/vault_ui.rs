use crate::{
    app_data,
    workspace::{Listing, Result},
    Session, NO_LIBRARY,
};
#[cfg(windows)]
use note::workspace::Library;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::Zeroizing;

const IDLE: Duration = Duration::from_secs(300);

#[tauri::command]
pub(crate) async fn unlock_vault(
    app: AppHandle,
    credential: String,
    new_pin: Option<String>,
) -> Result<Listing> {
    let credential = Zeroizing::new(credential);
    let new_pin = new_pin.map(Zeroizing::new);
    let home = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Session>();
        let current = session.lock().unwrap();
        let library = current.as_ref().ok_or(NO_LIBRARY)?;
        library.unlock_vault(
            &home,
            &credential,
            new_pin.as_ref().map(|value| value.as_str()),
        )?;
        library.listing()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn lock_vault(session: State<'_, Session>) -> Result<Listing> {
    let current = session.lock().unwrap();
    let library = current.as_ref().ok_or(NO_LIBRARY)?;
    library.lock_vault();
    library.listing()
}

#[tauri::command]
pub(crate) fn vault_activity(app: AppHandle, session: State<'_, Session>) {
    app.state::<crate::access::Access>().touch();
    if let Some(library) = session.lock().unwrap().as_ref() {
        library.touch_vault();
    }
}

pub(crate) fn monitor(app: AppHandle) {
    let worker = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        if worker.get_webview_window("main").is_none() {
            break;
        }
        let session = worker.state::<Session>();
        let access = worker.state::<crate::access::Access>();
        if access.notify_before_idle_lock(IDLE - Duration::from_secs(3)) {
            let _ = worker.emit("save-before-idle-lock", ());
        }
        if access.lock_if_idle(IDLE) {
            if let Some(library) = session.lock().unwrap().as_ref() {
                library.lock_vault();
            }
            let _ = worker.emit("note-locked", ());
            continue;
        }
        let locked = session
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|library| library.lock_idle_vault(IDLE));
        if locked {
            let _ = worker.emit_to("main", "vault-locked", ());
        }
    });
    #[cfg(windows)]
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(handle) = window.hwnd() {
            windows_events::attach(handle.0, app);
        }
    }
}

#[cfg(windows)]
mod windows_events {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::RemoteDesktop::{
            WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
            NOTIFY_FOR_THIS_SESSION,
        },
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                SIZE_MINIMIZED, WA_INACTIVE, WM_ACTIVATE, WM_NCDESTROY, WM_SIZE,
                WM_WTSSESSION_CHANGE, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_LOGOFF,
            },
        },
    };
    const SUBCLASS: usize = 0x4e4f5445;
    pub fn attach(window: HWND, app: AppHandle) {
        // Setup and destruction run on the thread that owns the main window.
        unsafe {
            WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION);
            let data = Box::into_raw(Box::new(app));
            if SetWindowSubclass(window, Some(window_proc), SUBCLASS, data as usize) == 0 {
                drop(Box::from_raw(data));
                WTSUnRegisterSessionNotification(window);
            }
        }
    }
    unsafe extern "system" fn window_proc(
        window: HWND,
        message: u32,
        reason: WPARAM,
        parameter: LPARAM,
        id: usize,
        data: usize,
    ) -> LRESULT {
        if message == WM_WTSSESSION_CHANGE
            && matches!(
                reason as u32,
                WTS_SESSION_LOCK | WTS_SESSION_LOGOFF | WTS_REMOTE_DISCONNECT
            )
        {
            let app = (&*(data as *const AppHandle)).clone();
            // An unlock worker may still own the mutex and derive the PIN key.
            std::thread::spawn(move || {
                let note_locked = app.state::<crate::access::Access>().lock();
                let session = app.state::<Session>();
                let locked = session
                    .lock()
                    .map(|library| library.as_ref().is_some_and(Library::lock_vault))
                    .unwrap_or(false);
                if note_locked {
                    let _ = app.emit("note-locked", ());
                } else if locked {
                    let _ = app.emit_to("main", "vault-locked", ());
                }
            });
        } else if (message == WM_ACTIVATE && (reason as u32 & 0xffff) == WA_INACTIVE)
            || (message == WM_SIZE && reason as u32 == SIZE_MINIMIZED)
        {
            let app = (&*(data as *const AppHandle)).clone();
            tauri::async_runtime::spawn(async move {
                let _ = app.emit_to("main", "window-focus-lost", ());
            });
        } else if message == WM_NCDESTROY {
            RemoveWindowSubclass(window, Some(window_proc), id);
            WTSUnRegisterSessionNotification(window);
            drop(Box::from_raw(data as *mut AppHandle));
        }
        DefSubclassProc(window, message, reason, parameter)
    }
}

#[tauri::command]
pub(crate) async fn unlock_file(
    app: AppHandle,
    relative: String,
    credential: String,
    new_pin: Option<String>,
) -> Result<()> {
    let credential = Zeroizing::new(credential);
    let new_pin = new_pin.map(Zeroizing::new);
    let home = app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Session>();
        let current = session.lock().unwrap();
        let library = current.as_ref().ok_or(NO_LIBRARY)?;
        library.unlock_file(
            &relative,
            &home,
            &credential,
            new_pin.as_ref().map(|pin| pin.as_str()),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn lock_file(session: State<'_, Session>, relative: String) -> Result<()> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .lock_file(&relative)
}
