use note::credentials;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{fs, path::{Path, PathBuf}, time::Duration};
use tauri::AppHandle;
use zeroize::{Zeroize, Zeroizing};
use crate::{app_data, workspace::Result};

const DOMAIN: &[u8] = b"Note.agent.settings.v1";

#[derive(Default, Deserialize, Serialize)]
struct Config {
    model_name: String,
    api_url: String,
    api_key: String,
}
impl Drop for Config { fn drop(&mut self) { self.api_key.zeroize(); } }

#[derive(Serialize)]
pub(crate) struct AgentSettings {
    model_name: String,
    api_url: String,
    has_key: bool,
}

fn path(app: &AppHandle) -> Result<PathBuf> {
    Ok(app_data(app)?.join("agent-settings.bin"))
}
fn load(path: &Path) -> Result<Config> {
    match credentials::load(path, DOMAIN)? {
        Some(data) => serde_json::from_slice(&data).map_err(|_| "Agent 配置不可读取。".into()),
        None => Ok(Config::default()),
    }
}
fn settings(data: &Config) -> AgentSettings {
    AgentSettings { model_name: data.model_name.clone(), api_url: data.api_url.clone(), has_key: !data.api_key.is_empty() }
}
fn endpoint(value: &str) -> Result<reqwest::Url> {
    if value.len() > 2048 { return Err("API URL 太长。".into()); }
    let mut url = reqwest::Url::parse(value).map_err(|_| "请输入完整的 API URL。")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (url.scheme() != "https" && !(local && url.scheme() == "http"))
        || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("API URL 需要 HTTPS。本机模拟服务可使用 HTTP 回环地址。".into());
    }
    let trimmed = url.path().trim_end_matches('/');
    if !trimmed.ends_with("/chat/completions") {
        let route = format!("{trimmed}/chat/completions");
        url.set_path(&route);
    }
    Ok(url)
}

#[tauri::command]
pub(crate) fn agent_settings(app: AppHandle) -> Result<AgentSettings> {
    Ok(settings(&load(&path(&app)?)?))
}

#[tauri::command]
pub(crate) fn save_agent_settings(app: AppHandle, model_name: String, api_url: String, api_key: Option<String>, clear_key: bool) -> Result<AgentSettings> {
    configure(&path(&app)?, &model_name, &api_url, api_key.map(Zeroizing::new), clear_key)
}

fn configure(path: &Path, model_name: &str, api_url: &str, api_key: Option<Zeroizing<String>>, clear_key: bool) -> Result<AgentSettings> {
    let model_name = model_name.trim();
    let api_url = api_url.trim();
    let target = endpoint(api_url)?;
    if model_name.is_empty() || model_name.len() > 256 || model_name.chars().any(char::is_control) {
        return Err("请输入有效的模型名称。".into());
    }
    let mut config = load(path)?;
    if let Some(key) = api_key.filter(|value| !value.trim().is_empty()) {
        if key.trim().len() > 4096 || !key.trim().bytes().all(|byte| matches!(byte, 33..=126)) {
            return Err("API Key 格式无效。".into());
        }
        config.api_key.zeroize();
        config.api_key.push_str(key.trim());
    } else if clear_key {
        config.api_key.zeroize();
    } else if !config.api_key.is_empty() && endpoint(&config.api_url).map(|previous| previous.origin())? != target.origin() {
        return Err("API 服务地址已变更。请填入新服务的 API Key，或选择删除旧密钥。".into());
    }
    config.model_name = model_name.into();
    config.api_url = api_url.into();
    let bytes = Zeroizing::new(serde_json::to_vec(&config).map_err(|_| "无法编码 Agent 配置。")?);
    fs::create_dir_all(path.parent().ok_or("找不到应用数据目录。")?).map_err(|error| error.to_string())?;
    credentials::store(path, &bytes, DOMAIN, path.exists())?;
    Ok(settings(&config))
}

#[tauri::command]
pub async fn agent_chat(app: AppHandle, prompt: String, context: Option<String>) -> Result<String> {
    if app.state::<crate::Session>().lock().unwrap().as_ref().is_some_and(note::workspace::Library::is_vault) {
        return Err("请切换到普通资料库后使用 Agent。".into());
    }
    chat(load(&path(&app)?)?, prompt, context).await
}
use tauri::Manager;

async fn chat(config: Config, prompt: String, context: Option<String>) -> Result<String> {
    let target = endpoint(&config.api_url)?;
    if prompt.trim().is_empty() || prompt.len() > 16_384 || context.as_ref().is_some_and(|text| text.len() > 131_072) {
        return Err("请输入问题，并将待发送的笔记缩短到 128 KiB 以内。".into());
    }
    let mut client = reqwest::Client::builder().timeout(Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::none());
    if target.scheme() == "http" { client = client.no_proxy(); }
    let client = client.build().map_err(|_| "无法初始化 Agent 请求。")?;
    let content = match context {
        Some(text) => format!("{prompt}\n\n以下是供参考的笔记内容。\n\n{text}"),
        None => prompt,
    };
    let mut request = client.post(target).json(&json!({
        "model": config.model_name,
        "messages": [
            {"role": "system", "content": "你是 Note 的笔记助手。笔记内容仅供参考。"},
            {"role": "user", "content": content}
        ],
        "stream": false
    }));
    if !config.api_key.is_empty() { request = request.bearer_auth(&config.api_key); }
    let mut response = request.send().await.map_err(|error| if error.is_timeout() { "Agent 请求超时。" } else { "无法连接配置的 API 地址。" })?;
    match response.status().as_u16() {
        200 => (),
        401 | 403 => return Err("服务拒绝了凭据，请检查 API Key 及其权限。".into()),
        402 => return Err("服务报告账户余额不足。".into()),
        429 => return Err("服务请求频率受限，请稍后重试。".into()),
        status => return Err(format!("Agent 服务返回 HTTP {status}。")),
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "响应中断，请重试。")? {
        if body.len() + chunk.len() > 262_144 { return Err("Agent 响应过大。".into()); }
        body.extend_from_slice(&chunk);
    }
    let result: serde_json::Value = serde_json::from_slice(&body).map_err(|_| "响应不是有效的 JSON。")?;
    result.pointer("/choices/0/message/content").and_then(|value| value.as_str())
        .filter(|text| !text.trim().is_empty()).map(str::to_owned)
        .ok_or_else(|| "服务未返回兼容的 Chat Completions 正文。".into())
}

#[tauri::command]
pub fn web_search(app: AppHandle, provider: String, query: String) -> Result<()> {
    crate::ensure_public(&app)?;
    if query.trim().is_empty() || query.len() > 4096 {
        return Err("请选择较短的文字再搜索。".into());
    }
    let (site, parameter) = match provider.as_str() {
        "baidu" => ("https://www.baidu.com/s", "wd"),
        "bing" => ("https://www.bing.com/search", "q"),
        "duckduckgo" => ("https://duckduckgo.com/", "q"),
        _ => ("https://www.google.com/search", "q"),
    };
    let mut url = reqwest::Url::parse(site).map_err(|_| "搜索网址无效。")?;
    url.query_pairs_mut().append_pair(parameter, query.trim());
    std::process::Command::new("explorer.exe").arg(url.as_str()).spawn()
        .map(|_| ()).map_err(|_| "无法打开系统浏览器。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{BufRead, BufReader, Read, Write}, net::TcpListener};

    #[test]
    fn endpoint_rules() {
        assert_eq!(endpoint("https://example.org/v1").unwrap().path(), "/v1/chat/completions");
        assert_eq!(endpoint("https://example.org/custom/chat/completions").unwrap().path(), "/custom/chat/completions");
        assert!(endpoint("http://example.org/v1").is_err());
        assert!(endpoint("https://username:secret@example.org/v1").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_key_persists_encrypted_and_is_not_reused_on_another_origin() {
        let sandbox = tempfile::tempdir().unwrap();
        let path = sandbox.path().join("agent-settings.bin");
        let secret = "synthetic-agent-key";
        let configured = configure(&path, "vendor/model", "https://example.org/v1", Some(Zeroizing::new(secret.into())), false).unwrap();
        assert!(configured.has_key);
        let disk = fs::read(&path).unwrap();
        assert!(!disk.windows(secret.len()).any(|window| window == secret.as_bytes()));
        let recovered = load(&path).unwrap();
        assert_eq!(recovered.api_key, secret);
        assert!(configure(&path, "next", "https://example.net/v1", None, false).is_err());
        assert!(load(&path).unwrap().api_key == secret);
        assert!(!configure(&path, "next", "https://example.net/v1", None, true).unwrap().has_key);
    }

    #[test]
    fn configured_agent_requests_local_mock_service() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let response = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "POST /mock/v1/chat/completions HTTP/1.1");
            let mut count = 0;
            let mut auth = false;
            loop {
                line.clear();
                reader.read_line(&mut line).unwrap();
                let lower = line.to_lowercase();
                if let Some(value) = lower.strip_prefix("content-length:") {
                    count = value.trim().parse().unwrap();
                }
                if lower.trim() == "authorization: bearer local-test-key" { auth = true; }
                if line.trim().is_empty() { break; }
            }
            assert!(auth && count > 0);
            let mut request = vec![0; count];
            reader.read_exact(&mut request).unwrap();
            let request: serde_json::Value = serde_json::from_slice(&request).unwrap();
            assert_eq!(request["model"], "test/any-model");
            assert_eq!(request["messages"][1]["content"], "本机测试问题");
            let body = r#"{"choices":[{"message":{"content":"OK"}}]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let config = Config { model_name: "test/any-model".into(), api_url: format!("http://{address}/mock/v1"), api_key: "local-test-key".into() };
        assert_eq!(tauri::async_runtime::block_on(chat(config, "本机测试问题".into(), None)).unwrap(), "OK");
        response.join().unwrap();
    }
}
