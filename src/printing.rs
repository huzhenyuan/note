#[cfg(windows)]
use crate::workspace::Result;
#[cfg(windows)]
use std::{os::windows::ffi::OsStrExt, sync::mpsc, time::Duration};
#[cfg(windows)]
use tauri::{Manager, WebviewWindow};
#[cfg(windows)]
use tauri_plugin_dialog::DialogExt;
#[cfg(windows)]
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{ICoreWebView2PrintSettings, ICoreWebView2_7},
    PrintToPdfCompletedHandler,
};
#[cfg(windows)]
use windows_core::{Interface, PCWSTR};

#[cfg(windows)]
fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(windows)]
#[tauri::command]
pub async fn export_pdf(window: WebviewWindow, name: String) -> Result<bool> {
    crate::ensure_public(window.app_handle())?;
    let Some(target) = window
        .dialog()
        .file()
        .set_title("保存为 PDF")
        .add_filter("PDF", &["pdf"])
        .set_file_name(&name)
        .blocking_save_file()
    else {
        return Ok(false);
    };
    let target = target.into_path().map_err(message)?;
    if !target
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        return Err("保存为 PDF 时请使用 .pdf 扩展名。".into());
    }
    let parent = target.parent().ok_or("保存位置无效。")?;
    let temporary = tempfile::Builder::new()
        .prefix(".quiet-print-")
        .suffix(".pdf")
        .tempfile_in(parent)
        .map_err(message)?
        .into_temp_path();
    let output: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
    let (sender, receiver) = mpsc::sync_channel(1);
    window
        .with_webview(move |webview| {
            let completed = sender.clone();
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |result, saved| {
                let result = result.map_err(message).and_then(|_| {
                    if saved {
                        Ok(())
                    } else {
                        Err("WebView2 未能生成 PDF。".into())
                    }
                });
                let _ = completed.send(result);
                Ok(())
            }));
            // The COM controller is used on its UI thread. WebView2 copies the UTF-16 path in PrintToPdf.
            let result = unsafe {
                webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_7>())
                    .and_then(|printer| {
                        printer.PrintToPdf(
                            PCWSTR(output.as_ptr()),
                            None::<&ICoreWebView2PrintSettings>,
                            &handler,
                        )
                    })
            };
            if let Err(error) = result {
                let _ = sender.send(Err(message(error)));
            }
        })
        .map_err(message)?;
    tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(Duration::from_secs(90))
            .map_err(message)??;
        if std::fs::metadata(&temporary).map_err(message)?.len() == 0 {
            return Err("生成的 PDF 为空。".into());
        }
        temporary.persist(target).map_err(message)?;
        Ok(true)
    })
    .await
    .map_err(message)?
}

#[cfg(not(windows))]
use crate::workspace::Result;
#[cfg(not(windows))]
use tauri::WebviewWindow;

#[cfg(not(windows))]
#[tauri::command]
pub async fn export_pdf(_window: WebviewWindow, _name: String) -> Result<bool> {
    Err("当前平台暂不支持下载为 PDF。".into())
}
