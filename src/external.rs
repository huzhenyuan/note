use crate::workspace::{Library, Result};
use note::history_retention::HistoryRetention;
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct ExternalDocuments(Mutex<BTreeMap<String, ExternalDocument>>);

struct ExternalDocument {
    library: Library,
    files: Vec<String>,
}

fn error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl ExternalDocuments {
    pub fn set_history_retention(&self, policy: HistoryRetention) {
        for open in self.0.lock().unwrap().values() {
            open.library.set_history_retention(policy);
        }
    }

    pub fn remove(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }

    pub fn selected<T>(
        &self,
        label: &str,
        path: &str,
        action: impl FnOnce(&Library) -> Result<T>,
    ) -> Result<T> {
        let documents = self.0.lock().unwrap();
        let editor = documents.get(label).ok_or("找不到独立 Markdown 窗口。")?;
        if !editor.files.iter().any(|file| file == path) {
            return Err("这个文件未在当前窗口中打开。".into());
        }
        action(&editor.library)
    }
}

#[tauri::command]
pub async fn open_markdown(app: AppHandle) -> Result<()> {
    crate::ensure_public(&app)?;
    let Some(path) = app
        .dialog()
        .file()
        .set_title("打开 Markdown 文件")
        .add_filter("Markdown", &["md", "markdown", "mdown"])
        .blocking_pick_file()
    else {
        return Ok(());
    };
    let home = crate::app_data(&app)?;
    let metadata = home.join("Standalone Markdown");
    let (library, path) = Library::standalone(&path.into_path().map_err(error)?, &metadata)?;
    if let Ok(policy) = HistoryRetention::load(&home) {
        library.set_history_retention(policy);
    }
    let documents = app.state::<ExternalDocuments>();
    let present = documents
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|(_, open)| open.library.root == library.root && open.files.contains(&path))
        .map(|(label, _)| label.clone());
    if let Some(window) = present.and_then(|label| app.get_webview_window(&label)) {
        window.set_focus().map_err(error)?;
        return Ok(());
    }
    let label = format!("markdown-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    let window_title = path.clone();
    documents.0.lock().unwrap().insert(
        label.clone(),
        ExternalDocument {
            library,
            files: vec![path],
        },
    );
    let builder = WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::App("index.html?standalone=1".into()),
    )
    .title(window_title)
    .inner_size(940., 740.)
    .min_inner_size(480., 380.);
    #[cfg(windows)]
    let builder = builder.drag_and_drop(false).browser_accelerator_keys(false);
    let created = builder.build();
    if let Err(err) = created {
        documents.remove(&label);
        return Err(error(err));
    }
    Ok(())
}

fn json<T: Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(error)
}

#[tauri::command]
pub fn standalone_request(
    window: WebviewWindow,
    documents: State<'_, ExternalDocuments>,
    command: String,
    parameters: Value,
) -> Result<Value> {
    let mut documents = documents.0.lock().unwrap();
    let editor = documents
        .get_mut(window.label())
        .ok_or("找不到独立 Markdown 窗口。")?;
    if command == "list" {
        return json(editor.library.selected_listing(&editor.files)?);
    }
    let path = parameters
        .get("path")
        .and_then(Value::as_str)
        .ok_or("缺少文件名称。")?;
    let index = editor
        .files
        .iter()
        .position(|file| file == path)
        .ok_or("这个文件未在当前窗口中打开。")?;
    let text = |key| parameters.get(key).and_then(Value::as_str).unwrap_or("");
    match command.as_str() {
        "read" => json(editor.library.read(path)?),
        "save" => json(editor.library.save(path, text("text"), text("revision"))?),
        "history" => json(editor.library.history(path)?),
        "change" => {
            let action = text("action");
            if !matches!(action, "rename" | "snapshot" | "recovery") {
                return Err("此操作仅在资料库窗口可用。".into());
            }
            let changed = editor.library.change(action, path, text("value"))?;
            if action == "rename" {
                editor.files[index] = changed.clone();
                let _ = window.set_title(&changed);
            } else if action == "recovery" {
                editor.files.push(changed.clone());
            }
            json(changed)
        }
        _ => Err("此操作仅在资料库窗口可用。".into()),
    }
}
