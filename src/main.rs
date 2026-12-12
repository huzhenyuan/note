#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod access;
mod agent;
mod cli;
mod external;
mod printing;
mod protection_ui;
mod vault_ui;
#[cfg(all(target_os = "windows", target_env = "gnu", target_arch = "x86_64"))]
mod webview_loader;

use external::ExternalDocuments;
use note::{
    file_protection,
    history_retention::{self, HistoryCleanup, HistoryRetention},
    library_root, workspace,
};
use std::{path::PathBuf, process::ExitCode, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use workspace::{Library, Result};

type Session = Mutex<Option<Library>>;
const NO_LIBRARY: &str = "请先选择资料库根目录。";

fn app_data(app: &AppHandle) -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("NOTE_STATE_HOME") {
        return Ok(path.into());
    }
    app.path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())
}

fn check_history(
    app: &AppHandle,
    library: &Library,
    listing: &workspace::Listing,
    policy: HistoryRetention,
) -> Result<HistoryCleanup> {
    let home = app_data(app)?;
    let master = file_protection::hello_master(&home).ok();
    library.set_history_retention(policy);
    Ok(library.clean_history(listing, master.as_ref()))
}

#[tauri::command]
fn history_policy(app: AppHandle) -> Result<HistoryRetention> {
    HistoryRetention::load(&app_data(&app)?)
}

#[tauri::command]
async fn set_history_policy(
    window: WebviewWindow,
    policy: HistoryRetention,
) -> Result<HistoryCleanup> {
    if window.label() != "main" {
        return Err("请在资料库窗口设置版本历史。".into());
    }
    let app = window.app_handle();
    let home = app_data(app)?;
    let session = app.state::<Session>();
    let current = session.lock().unwrap();
    let library = current.as_ref().ok_or(NO_LIBRARY)?;
    let listing = library.listing()?;
    if policy.days == 0 && policy.latest == 0 {
        return Err("保留天数和版本数不能同时为 0。".into());
    }
    policy.store(&home)?;
    app.state::<ExternalDocuments>()
        .set_history_retention(policy);
    let mut report = history_retention::clean_standalone(&home, policy);
    report.merge(check_history(app, library, &listing, policy)?);
    Ok(report)
}

#[tauri::command]
async fn library_usage(session: State<'_, Session>) -> Result<workspace::Usage> {
    let (root, metadata) = {
        let guard = session.lock().map_err(|_| "资料库状态不可用。".to_owned())?;
        let library = guard.as_ref().ok_or(NO_LIBRARY)?;
        (library.root.clone(), library.metadata_path())
    };
    tauri::async_runtime::spawn_blocking(move || workspace::Usage::measure(&root, &metadata))
        .await
        .map_err(|error| error.to_string())
}

fn check_history_on_open(
    app: &AppHandle,
    library: Option<(&Library, &workspace::Listing)>,
    include_standalone: bool,
) {
    let report = (|| -> Result<HistoryCleanup> {
        let home = app_data(app)?;
        let policy = HistoryRetention::load(&home)?;
        let mut report = if include_standalone {
            history_retention::clean_standalone(&home, policy)
        } else {
            HistoryCleanup::default()
        };
        if let Some((library, listing)) = library {
            report.merge(check_history(app, library, listing, policy)?);
        }
        Ok(report)
    })();
    let message = match report {
        Ok(report) if report.failures > 0 => format!(
            "有 {} 处版本历史未能清理，下次打开将重试。",
            report.failures
        ),
        Err(error) => format!("版本历史未能清理：{error}"),
        _ => return,
    };
    let _ = app.emit_to("main", "history-cleanup-warning", message);
}

fn ensure_public(app: &AppHandle) -> Result<()> {
    if app
        .state::<Session>()
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .is_vault()
    {
        return Err("请切换到普通资料库后使用此操作。".into());
    }
    Ok(())
}

#[tauri::command]
fn native_theme(window: WebviewWindow, theme: String) -> Result<()> {
    let theme = match theme.as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    window.set_theme(theme).map_err(|error| error.to_string())
}

#[tauri::command]
fn list(session: State<'_, Session>) -> Result<workspace::Listing> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .listing()
}

#[tauri::command]
fn entry_usage(path: String, session: State<'_, Session>) -> Result<workspace::EntryUsage> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .entry_usage(&path)
}

#[tauri::command]
fn read(path: String, session: State<'_, Session>) -> Result<workspace::Document> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .read(&path)
}

#[tauri::command]
async fn database_sql(app: AppHandle, path: String, sql: String, allow_write: bool, revision: Option<String>) -> Result<note::database_sql::SqlResult> {
    let generation = app.state::<access::Access>().generation();
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Session>();
        let current = session.lock().unwrap();
        app.state::<access::Access>().require(generation)?;
        current.as_ref().ok_or(NO_LIBRARY)?.database_sql(&path, &sql, allow_write, revision.as_deref())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn image(path: String, session: State<'_, Session>) -> Result<tauri::ipc::Response> {
    Ok(tauri::ipc::Response::new(
        session
            .lock()
            .unwrap()
            .as_ref()
            .ok_or(NO_LIBRARY)?
            .image(&path)?,
    ))
}

#[tauri::command]
fn markdown_image(
    document: String,
    url: String,
    window: WebviewWindow,
    external: State<'_, ExternalDocuments>,
    session: State<'_, Session>,
) -> Result<tauri::ipc::Response> {
    let data = if window.label() == "main" {
        session
            .lock()
            .unwrap()
            .as_ref()
            .ok_or(NO_LIBRARY)?
            .markdown_image(&document, &url)?
    } else {
        external.selected(window.label(), &document, |lib| {
            lib.markdown_image(&document, &url)
        })?
    };
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
async fn editor_file(image_only: bool, app: AppHandle) -> Result<Option<workspace::SelectedFile>> {
    let mut picker = app.dialog().file().set_title(if image_only {
        "选择图片"
    } else {
        "选择文件"
    });
    if image_only {
        picker = picker.add_filter("图片", &["png", "jpeg", "jpg", "gif", "webp"]);
    }
    picker
        .blocking_pick_file()
        .map(|path| {
            workspace::SelectedFile::read(&path.into_path().map_err(|e| e.to_string())?, image_only)
        })
        .transpose()
}

#[tauri::command]
async fn pick_csv(app: AppHandle) -> Result<Option<workspace::SelectedFile>> {
    app.dialog()
        .file()
        .set_title("导入 CSV")
        .add_filter("CSV 文件", &["csv"])
        .blocking_pick_file()
        .map(|path| {
            workspace::SelectedFile::read(&path.into_path().map_err(|e| e.to_string())?, false)
        })
        .transpose()
}

#[tauri::command]
fn put_markdown_asset(
    document: String,
    name: String,
    bytes: Vec<u8>,
    window: WebviewWindow,
    external: State<'_, ExternalDocuments>,
    session: State<'_, Session>,
) -> Result<String> {
    if window.label() == "main" {
        session
            .lock()
            .unwrap()
            .as_ref()
            .ok_or(NO_LIBRARY)?
            .put_markdown_asset(&document, &name, &bytes)
    } else {
        external.selected(window.label(), &document, |lib| {
            lib.put_markdown_asset(&document, &name, &bytes)
        })
    }
}

#[tauri::command]
async fn save_export(name: String, bytes: Vec<u8>, app: AppHandle) -> Result<bool> {
    ensure_public(&app)?;
    let Some(path) = app
        .dialog()
        .file()
        .set_title("导出")
        .set_file_name(&name)
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    workspace::write_export(&path, &bytes)?;
    Ok(true)
}

#[tauri::command]
fn exit(window: WebviewWindow, external: State<'_, ExternalDocuments>) -> Result<()> {
    external.remove(window.label());
    window.destroy().map_err(|err| err.to_string())
}

#[tauri::command]
fn save(
    path: String,
    text: String,
    revision: String,
    session: State<'_, Session>,
) -> Result<String> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .save(&path, &text, &revision)
}

#[tauri::command]
fn change(
    action: String,
    path: String,
    value: Option<String>,
    session: State<'_, Session>,
) -> Result<String> {
    session.lock().unwrap().as_ref().ok_or(NO_LIBRARY)?.change(
        &action,
        &path,
        value.as_deref().unwrap_or_default(),
    )
}

#[tauri::command]
fn history(path: String, session: State<'_, Session>) -> Result<Vec<workspace::Snapshot>> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .history(&path)
}

#[tauri::command]
fn search(
    query: String,
    title_only: bool,
    case_sensitive: bool,
    session: State<'_, Session>,
) -> Result<Vec<workspace::Hit>> {
    session
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .search(&query, title_only, case_sensitive)
}

fn override_library_root() -> Option<PathBuf> {
    std::env::var_os("NOTE_HOME").map(PathBuf::from)
}

#[tauri::command]
async fn startup_library(app: AppHandle) -> Result<Option<workspace::Listing>> {
    let session = app.state::<Session>();
    let mut current = session.lock().unwrap();
    if let Some(library) = current.as_ref() {
        return library.listing().map(Some);
    }
    let library = if let Some(path) = override_library_root() {
        let library = Library::open(path)?;
        library.seed()?;
        Some(library)
    } else {
        library_root::saved_library(&app_data(&app)?)?
    };
    let listing = library.as_ref().map(Library::listing).transpose()?;
    check_history_on_open(&app, library.as_ref().zip(listing.as_ref()), true);
    *current = library;
    Ok(listing)
}

#[tauri::command]
async fn select_folder(window: WebviewWindow) -> Result<Option<workspace::Listing>> {
    let app = window.app_handle();
    let access = app.state::<access::Access>();
    let generation = access.generation();
    let Some(path) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("选择资料库根目录")
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    let session = app.state::<Session>();
    let mut current = session.lock().unwrap();
    access.require(generation)?;
    let next = Library::open_existing(&path)?;
    let listing = next.listing()?;
    if override_library_root().is_none() {
        library_root::remember(&app_data(app)?, &next)?;
    }
    check_history_on_open(app, Some((&next, &listing)), false);
    *current = Some(next);
    Ok(Some(listing))
}

#[tauri::command]
async fn import_files(folder: String, app: AppHandle) -> Result<Vec<String>> {
    let root = app
        .state::<Session>()
        .lock()
        .unwrap()
        .as_ref()
        .ok_or(NO_LIBRARY)?
        .root
        .clone();
    let paths = app
        .dialog()
        .file()
        .set_title("导入文件")
        .add_filter(
            "Note 文件",
            &[
                "md",
                "xml",
                "sqlite",
                "excalidraw",
                "png",
                "jpg",
                "jpeg",
                "webp",
                "gif",
            ],
        )
        .blocking_pick_files()
        .unwrap_or_default();
    let session = app.state::<Session>();
    let current = session.lock().unwrap();
    let library = current.as_ref().ok_or(NO_LIBRARY)?;
    if library.root != root {
        return Err("资料库已切换，请重新选择文件。".into());
    }
    paths
        .into_iter()
        .map(|path| {
            library.import(
                &folder,
                &path.into_path().map_err(|error| error.to_string())?,
            )
        })
        .collect()
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref().is_some_and(|arg| arg == "--cli") {
        return cli::execute(args);
    }
    #[cfg(all(target_os = "windows", target_env = "gnu", target_arch = "x86_64"))]
    let _loader = match webview_loader::Loader::load() {
        Ok(loader) => loader,
        Err(error) => {
            webview_loader::show_error(&error);
            return ExitCode::FAILURE;
        }
    };
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(Session::default());
            app.manage(ExternalDocuments::default());
            app.manage(access::Access::default());
            vault_ui::monitor(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            let notification = match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    "request-close"
                }
                tauri::WindowEvent::Focused(false) => "window-focus-lost",
                _ => return,
            };
            let app = window.app_handle().clone();
            let target = window.label().to_owned();
            tauri::async_runtime::spawn(async move {
                let _ = app.emit_to(target, notification, ());
            });
        })
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                native_theme,
                list,
                read,
                database_sql,
                image,
                markdown_image,
                editor_file,
                pick_csv,
                put_markdown_asset,
                save_export,
                save,
                change,
                history,
                history_policy,
                set_history_policy,
                library_usage,
                entry_usage,
                search,
                startup_library,
                select_folder,
                import_files,
                external::open_markdown,
                external::standalone_request,
                printing::export_pdf,
                agent::agent_chat,
                agent::agent_edit,
                agent::agent_settings,
                agent::save_agent_settings,
                agent::web_search,
                protection_ui::hello_login,
                protection_ui::hello_session,
                protection_ui::hello_lock,
                protection_ui::show_recovery_code,
                protection_ui::import_recovery_profile,
                protection_ui::open_library_backup,
                protection_ui::export_library,
                protection_ui::import_library_zip,
                protection_ui::manage_file_protection,
                vault_ui::unlock_file,
                vault_ui::lock_file,
                vault_ui::unlock_vault,
                vault_ui::lock_vault,
                vault_ui::vault_activity,
                exit
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                let command = invoke.message.command();
                if !matches!(
                    command,
                    "hello_login"
                        | "hello_session"
                        | "exit"
                        | "native_theme"
                        | "plugin:event|listen"
                        | "plugin:event|unlisten"
                ) && !invoke
                    .message
                    .webview()
                    .app_handle()
                    .state::<access::Access>()
                    .active()
                {
                    invoke
                        .resolver
                        .reject(format!("请先通过 {} 登录 Note。", access::AUTH_NAME));
                    return true;
                }
                handler(invoke)
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 Note");
    ExitCode::from(u8::try_from(app.run_return(|_, _| {})).unwrap_or(1))
}
