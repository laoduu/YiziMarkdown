//! AI 代理：流式 agent 步骤 + 密钥管理（v0.5.0 起由 `ai_step` 承担）。
//!
//! 三种 wire format（线格式的拼接与解析在 `ai_wire`，纯函数、可单测）：
//!   - "openai"     — OpenAI Chat Completions（DeepSeek / Qwen / GLM / Kimi / 豆包 / xAI / Groq 等兼容）
//!   - "anthropic"  — Anthropic Messages API
//!   - "ollama"     — 本地 Ollama（无需密钥）
//!
//! `ai_step` 返回 request_id 后立即异步发起一次模型步骤，通过事件向前端推送：
//!   - `yizi://ai-chunk`      — 增量文本
//!   - `yizi://ai-thinking`   — 增量思考内容
//!   - `yizi://ai-tool-start` — 一个工具调用开始（index + call_id + name）
//!   - `yizi://ai-tool-args`  — 该调用参数的一段原文
//!   - `yizi://ai-step-done`  — 整步结束，带 `StepResult`（done 或 toolCalls）
//!   - `yizi://ai-error`      — 失败（含用户取消 "cancelled"）
//! 取消是协作式的：每解析一个 chunk 检查一次取消标志。
//!
//! `tools` 为空时就是一次普通补全，与改造前的 `ai_chat` 行为一致。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::ai_keystore;
use crate::ai_wire;

// ---------------------------------------------------------------------------
// Provider helpers
// ---------------------------------------------------------------------------

/// `local` → `ollama`；各类本地/自定义端点别名 → `custom`；其余原样返回。
fn resolve_provider(id: &str) -> &str {
    match id {
        "local" => "ollama",
        "openai-compat" | "openai-compatible" | "llama" | "llama-cpp" | "llamacpp"
        | "llama.cpp" | "lmstudio" | "lm-studio" | "vllm" => "custom",
        other => other,
    }
}

/// 无需密钥（或密钥可选）的本地/自定义运行时。
fn is_keyless_provider(provider: &str) -> bool {
    matches!(resolve_provider(provider), "ollama" | "custom")
}

/// 一次请求实际走的三种线格式之一。
///
/// 事实是：只有 Anthropic 与 Ollama 用别家协议，其余所有供应商（含自定义端点、
/// 各类 OpenAI 兼容云服务、Gemini 的 openai 兼容入口）都是 Chat Completions。
/// 所以这里只挑出那两家，其余一律 `openai` —— 早先的写法把 provider 名原样
/// 当格式返回，前端一旦漏传 `api_format` 就会得到 "unknown api_format: deepseek"。
fn wire_format(format: &str) -> String {
    match resolve_provider(format) {
        "anthropic" => "anthropic".to_string(),
        "ollama" => "ollama".to_string(),
        _ => "openai".to_string(),
    }
}

/// 只有确实有密钥时才附加 `Authorization: Bearer …`。
/// 供应商特定的认证头：MiMo 的 OpenAI 兼容端点要求 `api-key`（也兼容 Bearer）。
fn with_provider_auth(rb: reqwest::RequestBuilder, provider: &str, key: &str) -> reqwest::RequestBuilder {
    let rb = with_optional_bearer(rb, key);
    if !key.is_empty() && resolve_provider(provider) == "mimo" {
        rb.header("api-key", key)
    } else {
        rb
    }
}

fn with_optional_bearer(rb: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    if key.trim().is_empty() {
        rb
    } else {
        rb.bearer_auth(key)
    }
}

/// 规范化 OpenAI 兼容 base URL：无 scheme 补 http/https、无路径补 /v1。
fn normalize_openai_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let has_scheme = trimmed.contains("://");
    let after_scheme = if has_scheme {
        trimmed.splitn(2, "://").nth(1).unwrap_or("")
    } else {
        trimmed
    };
    let host = after_scheme.split('/').next().unwrap_or("");
    let host_only = host.rsplit('@').next().unwrap_or(host);
    let hostname = if let Some(rest) = host_only.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_only.split(':').next().unwrap_or("")
    };
    let looks_local = hostname == "localhost"
        || hostname.ends_with(".local")
        || hostname.parse::<std::net::IpAddr>().is_ok();
    let with_scheme = if has_scheme {
        trimmed.to_string()
    } else if looks_local || host_only.contains(':') {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let path = with_scheme
        .splitn(2, "://")
        .nth(1)
        .and_then(|rest| rest.split_once('/'))
        .map(|(_, p)| p.trim_matches('/').to_string())
        .unwrap_or_default();
    if path.is_empty() {
        Some(format!("{}/v1", with_scheme.trim_end_matches('/')))
    } else {
        Some(with_scheme.trim_end_matches('/').to_string())
    }
}

/// 各 provider 的默认 base URL（与前端 ai-providers.ts 保持一致）。
/// base_url 为空时按 provider 取默认，避免一律回退到 OpenAI 端点。
fn default_base_url(provider: &str, format: &str) -> String {
    match (resolve_provider(provider), format) {
        ("openai", "openai") => "https://api.openai.com/v1".to_string(),
        ("anthropic", "anthropic") => "https://api.anthropic.com".to_string(),
        ("gemini", _) => "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
        ("xai", _) => "https://api.x.ai/v1".to_string(),
        ("mistral", _) => "https://api.mistral.ai/v1".to_string(),
        ("groq", _) => "https://api.groq.com/openai/v1".to_string(),
        ("deepseek", _) => "https://api.deepseek.com/v1".to_string(),
        ("qwen", _) => "https://dashscope.aliyuncs.com/compatible-mode/v1".to_string(),
        ("glm", _) => "https://open.bigmodel.cn/api/paas/v4".to_string(),
        ("kimi", _) => "https://api.moonshot.cn/v1".to_string(),
        ("volcengine", _) => "https://ark.cn-beijing.volces.com/api/v3".to_string(),
        ("siliconflow", _) => "https://api.siliconflow.cn/v1".to_string(),
        ("minimax", _) => "https://api.minimax.io/v1".to_string(),
        ("mimo", _) => "https://api.xiaomimimo.com/v1".to_string(),
        ("longcat", _) => "https://api.longcat.chat/openai".to_string(),
        ("openrouter", _) => "https://openrouter.ai/api/v1".to_string(),
        ("opencode-go", _) => "https://opencode.ai/zen/go/v1".to_string(),
        ("ollama", _) => "http://localhost:11434".to_string(),
        ("custom", _) => String::new(),
        _ => match format {
            "anthropic" => "https://api.anthropic.com".to_string(),
            "ollama" => "http://localhost:11434".to_string(),
            _ => "https://api.openai.com/v1".to_string(),
        },
    }
}

fn openai_base(provider: &str, base_url: Option<&str>) -> String {
    base_url
        .and_then(normalize_openai_base)
        .unwrap_or_else(|| default_base_url(provider, "openai"))
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(n).collect();
        out.push('…');
        out
    }
}

/// 脱敏密钥指纹：`sk-a1b2…z9x8`（前4后4，中间省略）。空 key 返回 "<empty>"。
fn key_fingerprint(key: &str) -> String {
    if key.is_empty() {
        return "<empty>".to_string();
    }
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return key.chars().map(|_| '*').collect();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

// ---------------------------------------------------------------------------
// Request / event types
// ---------------------------------------------------------------------------

/// 一次 agent 步骤的请求（v0.5.0）。取代 `ChatRequest`：历史是
/// `AgentTurn`，带工具调用与结果；`tools` 为空时就是一次普通补全，
/// 内联 AI 仍走这里。
#[derive(Debug, Clone, Deserialize)]
pub struct StepRequest {
    pub provider: String,
    #[serde(default)]
    pub api_format: Option<String>,
    pub model: String,
    #[serde(default)]
    pub base_url: Option<String>,
    /// 调用方预先生成的 request_id。
    #[serde(default)]
    pub request_id: Option<String>,
    /// 历史对话，最后的通常是一条 user。
    pub turns: Vec<ai_wire::AgentTurn>,
    /// 这次可用的工具；空数组表示不给工具（普通补全）。
    #[serde(default)]
    pub tools: Vec<ai_wire::ToolSpec>,
    /// 系统提示，放在最前。
    #[serde(default)]
    pub system: Option<String>,
    /// 供应商原生的服务端工具（联网搜索等），原样并入 `tools`。
    #[serde(default)]
    pub server_tools: Vec<Value>,
    /// 供应商原生的顶层字段（Qwen `enable_search`、火山 `web_search_options` 等）。
    #[serde(default)]
    pub extra_body: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
struct ChunkEvent {
    request_id: String,
    chunk: String,
}

/// 一次 agent 步骤消耗的 token：缓存命中由供应商在 usage 里报告。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsage {
    input_tokens: u64,
    output_tokens: u64,
    /// 命中前缀缓存的输入 token。
    cached_tokens: u64,
    /// 写入缓存的输入 token（Anthropic 才有）。
    cache_write_tokens: u64,
}

/// 一次 agent 步骤结束：整步的结果。前端拿它推进循环，
/// 不再靠 `full_text` 拼字符串。
#[derive(Debug, Clone, Serialize)]
struct StepDoneEvent {
    request_id: String,
    step: ai_wire::StepResult,
    #[serde(default)]
    full_thinking: String,
    /// 这一步的 token 用量；供应商没报就省略。
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<TokenUsage>,
}

/// 模型打开了一个工具调用；它的参数随后以 `ToolArgsEvent` 到达。
#[derive(Debug, Clone, Serialize)]
struct ToolStartEvent {
    request_id: String,
    index: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

/// 工具调用参数的一段原文。
#[derive(Debug, Clone, Serialize)]
struct ToolArgsEvent {
    request_id: String,
    index: u32,
    delta: String,
}

#[derive(Debug, Clone, Serialize)]
struct ErrorEvent {
    request_id: String,
    error: String,
}

// ---------------------------------------------------------------------------
// Cancellation registry
// ---------------------------------------------------------------------------

static CANCEL_FLAGS: Lazy<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

static REQ_COUNTER: AtomicU64 = AtomicU64::new(0);

fn make_request_id() -> String {
    let n = REQ_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("req-{ts}-{n}")
}

fn register_cancel_flag(id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = CANCEL_FLAGS.lock() {
        map.insert(id.to_string(), flag.clone());
    }
    flag
}

fn drop_cancel_flag(id: &str) {
    if let Ok(mut map) = CANCEL_FLAGS.lock() {
        map.remove(id);
    }
}

// ---------------------------------------------------------------------------
// Key commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn ai_set_key(provider: String, key: String) -> Result<(), String> {
    ai_keystore::set_key(&provider, &key)
}

#[tauri::command]
pub fn ai_has_key(provider: String) -> Result<bool, String> {
    ai_keystore::has_key(&provider)
}

#[tauri::command]
pub fn ai_clear_key(provider: String) -> Result<(), String> {
    ai_keystore::clear_key(&provider)
}

fn read_key(provider: &str) -> Result<String, String> {
    ai_keystore::read_key(provider)
}

/// 验证密钥 + base_url 是否可用。返回 Ok(简短信息) 或 Err(用户可读原因)。
/// 设置页保存后用于显示绿色"已验证 ✓" / 红色"密钥无效"。
#[tauri::command]
pub async fn ai_verify_key(
    provider: String,
    key: Option<String>,
    api_format: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    let format = wire_format(&api_format.unwrap_or_else(|| provider.clone()));
    // 输入框有内容优先用输入；否则回退 keychain（设置页需展示来源，避免用错旧 key）。
    // custom 为可选 key：keychain 有则用，无则 keyless（兼容本地端点）。
    let (key_str, key_source) = match key {
        Some(k) if !k.trim().is_empty() => (k.trim().to_string(), "input".to_string()),
        _ if resolve_provider(&provider) == "custom" => match read_key(&provider) {
            Ok(k) if !k.trim().is_empty() => (k.trim().to_string(), "keychain".to_string()),
            _ => (String::new(), "keyless".to_string()),
        },
        _ if is_keyless_provider(&provider) => (String::new(), "keyless".to_string()),
        _ => (read_key(&provider)?, "keychain".to_string()),
    };
    // 实际发送的密钥指纹（脱敏），用于诊断粘贴错误 / keychain 旧 key
    let fp = key_fingerprint(&key_str);
    let diag = format!(
        " [key: src={key_source} len={} mask={fp} format={format}]",
        key_str.len()
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    match format.as_str() {
        "openai" => {
            let base = openai_base(&provider, base_url.as_deref());
            let url = format!("{base}/models");
            let res = with_provider_auth(client.get(&url), &provider, &key_str)
                .send()
                .await
                .map_err(|e| format!("network: {e}"))?;
            let status = res.status();
            if status.is_success() {
                let body: Value = res.json().await.map_err(|e| e.to_string())?;
                let n = body
                    .get("data")
                    .and_then(|d| d.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                return Ok(format!("OK · {n} models available"));
            }
            let txt = res.text().await.unwrap_or_default();
            Err(format!("HTTP {status} (GET {url}): {}{diag}", truncate(&txt, 200)))
        }
        "anthropic" => {
            let base = base_url
                .as_deref()
                .map(|s| s.trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "https://api.anthropic.com".to_string());
            let url = format!("{base}/v1/messages");
            // 验证请求用用户填写的模型 ID（自定义服务可能不提供默认的 claude-haiku-4-5）
            let verify_model = model
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| "claude-haiku-4-5".to_string());
            let body = serde_json::json!({
                "model": verify_model,
                "max_tokens": 1,
                "messages": [{"role":"user","content":"ping"}]
            });
            // 同时发 x-api-key 与 Authorization: Bearer：Anthropic 官方两者都认，
            // 部分 OpenAI 兼容网关只认 Bearer，只发 x-api-key 会被当作 missing_api_key。
            let mut rb = client
                .post(&url)
                .header("x-api-key", &key_str)
                .header("anthropic-version", "2023-06-01");
            if !key_str.is_empty() {
                rb = rb.bearer_auth(&key_str);
            }
            let res = rb
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("network: {e}"))?;
            let status = res.status();
            if status.is_success() {
                Ok("OK · key accepted".to_string())
            } else {
                let txt = res.text().await.unwrap_or_default();
                Err(format!("HTTP {status} (POST {url}): {}{diag}", truncate(&txt, 200)))
            }
        }
        "ollama" => {
            let base = base_url
                .as_deref()
                .map(|s| s.trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "http://localhost:11434".to_string());
            let url = format!("{base}/api/tags");
            let res = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("network: {e} (is Ollama running?)"))?;
            if res.status().is_success() {
                let body: Value = res.json().await.map_err(|e| e.to_string())?;
                let n = body
                    .get("models")
                    .and_then(|d| d.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                Ok(format!("OK · {n} local models"))
            } else {
                Err(format!("HTTP {}: ollama not reachable", res.status()))
            }
        }
        other => Err(format!("unknown api_format: {other}")),
    }
}

fn model_ids_from_body(body: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for key in ["data", "models"] {
        if let Some(items) = body.get(key).and_then(|v| v.as_array()) {
            for item in items {
                let id = item
                    .get("id")
                    .or_else(|| item.get("name"))
                    .or_else(|| item.get("model"))
                    .and_then(|v| v.as_str());
                if let Some(id) = id {
                    let id = id.trim();
                    if !id.is_empty() {
                        out.push(id.to_string());
                    }
                }
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

/// 获取供应商可用模型列表（设置页的「获取模型」下拉）。
///
/// OpenAI 兼容端点 GET `{base}/models`；Ollama GET `{base}/api/tags`；
/// Anthropic GET `{base}/v1/models`。与 `ai_verify_key` 使用同一套 key / base 解析。
#[tauri::command]
pub async fn ai_list_models(
    provider: String,
    key: Option<String>,
    api_format: Option<String>,
    base_url: Option<String>,
) -> Result<Vec<String>, String> {
    list_models_inner(provider, key, api_format.map(|format| (format, base_url))).await
}

/// `ai_list_models` 的实现，供 Tauri 命令与本地诊断共用。
async fn list_models_inner(
    provider: String,
    key: Option<String>,
    format_and_base: Option<(String, Option<String>)>,
) -> Result<Vec<String>, String> {
    let (api_format, base_url) = match format_and_base {
        Some((format, base)) => (Some(format), base),
        None => (None, None),
    };
    let format = wire_format(&api_format.unwrap_or_else(|| provider.clone()));
    let key_str = match key {
        Some(k) if !k.trim().is_empty() => k.trim().to_string(),
        _ if resolve_provider(&provider) == "custom" => read_key(&provider).unwrap_or_default(),
        _ if is_keyless_provider(&provider) => String::new(),
        _ => match read_key(&provider) {
            Ok(k) => k,
            Err(e) if e.contains("no API key set") => return Err("no_api_key".to_string()),
            Err(e) => return Err(e),
        },
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    match format.as_str() {
        "openai" => {
            let base = openai_base(&provider, base_url.as_deref());
            let base = base.trim_end_matches('/');
            // 多数 OpenAI 兼容端点用 `{base}/models`；LongCat 的 base 是 `/openai`，
            // 官方模型列表在 `/openai/v1/models`，因此 base 不以 `/v1` 结尾时再试一次。
            let mut candidates = vec![format!("{base}/models")];
            if !base.ends_with("/v1") {
                candidates.push(format!("{base}/v1/models"));
            }
            let mut last_err = String::new();
            for url in candidates {
                let res = match with_provider_auth(client.get(&url), &provider, &key_str)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(e) => {
                        last_err = format!("network: {e}");
                        continue;
                    }
                };
                let status = res.status();
                if !status.is_success() {
                    let txt = res.text().await.unwrap_or_default();
                    last_err = format!("HTTP {status} (GET {url}): {}", truncate(&txt, 300));
                    continue;
                }
                let body: Value = res.json().await.map_err(|e| e.to_string())?;
                let ids = model_ids_from_body(&body);
                if !ids.is_empty() {
                    return Ok(ids);
                }
                last_err = format!("{url} returned no models");
            }
            Err(last_err)
        }
        "anthropic" => {
            let base = base_url
                .as_deref()
                .map(|s| s.trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "https://api.anthropic.com".to_string());
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            let mut rb = client
                .get(&url)
                .header("x-api-key", &key_str)
                .header("anthropic-version", "2023-06-01");
            if !key_str.is_empty() {
                rb = rb.bearer_auth(&key_str);
            }
            let res = rb.send().await.map_err(|e| format!("network: {e}"))?;
            let status = res.status();
            if !status.is_success() {
                let txt = res.text().await.unwrap_or_default();
                return Err(format!("HTTP {status} (GET {url}): {}", truncate(&txt, 300)));
            }
            let body: Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(model_ids_from_body(&body))
        }
        "ollama" => {
            let base = base_url
                .as_deref()
                .map(|s| s.trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "http://localhost:11434".to_string());
            let url = format!("{base}/api/tags");
            let res = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("network: {e} (is Ollama running?)"))?;
            let status = res.status();
            if !status.is_success() {
                return Err(format!("HTTP {status}: ollama not reachable"));
            }
            let body: Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(model_ids_from_body(&body))
        }
        other => Err(format!("unknown api_format: {other}")),
    }
}

// ---------------------------------------------------------------------------
// Streaming entrypoint
// ---------------------------------------------------------------------------

/// 这次请求走哪种线格式。
pub(crate) fn format_of(request: &StepRequest) -> String {
    wire_format(
        &request
            .api_format
            .clone()
            .unwrap_or_else(|| request.provider.clone()),
    )
}

/// 不打 Tauri 命令直接拉模型列表（async 版本）：本地诊断用。
#[cfg(test)]
pub(crate) async fn list_models_for_test(provider: &str) -> Result<Vec<String>, String> {
    list_models_inner(provider.to_string(), None, None).await
}

/// 请求的前置校验与密钥解析：`ai_step` 与实机测试共用，保证两条路
/// 用同一套规则（自定义服务必须有 base URL 与模型；ollama 无 key；
/// custom 可选；其余必须有）。
pub(crate) fn prepare(request: &StepRequest) -> Result<String, String> {
    if resolve_provider(&request.provider) == "custom"
        && (request.model.trim().is_empty()
            || request
                .base_url
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true))
    {
        return Err("custom provider requires base_url and model".to_string());
    }
    match resolve_provider(&request.provider) {
        "ollama" => Ok(String::new()),
        "custom" => Ok(read_key(&request.provider).unwrap_or_default()),
        _ => read_key(&request.provider),
    }
}

/// 不打 Tauri 事件、直接跑一步：实机测试用，与 `ai_step` 走同一条
/// HTTP、解析与密钥路径。
#[cfg(test)]
pub(crate) async fn step_without_app(
    request: &StepRequest,
    sink: &dyn StepSink,
) -> Result<(ai_wire::StepResult, String, Option<TokenUsage>), String> {
    let api_key = prepare(request)?;
    let cancel = Arc::new(AtomicBool::new(false));
    match format_of(request).as_str() {
        "openai" => run_openai(sink, request, &api_key, cancel).await,
        "anthropic" => run_anthropic(sink, request, &api_key, cancel).await,
        "ollama" => run_ollama(sink, request, cancel).await,
        other => Err(format!("unknown api_format: {other}")),
    }
}

/// 发起一次 agent 步骤（v0.5.0）。返回 request_id；
/// 回复的文本与思考内容通过 `yizi://ai-chunk` / `yizi://ai-thinking` 推送，
/// 工具调用的开头与参数片段通过 `yizi://ai-tool-start` / `yizi://ai-tool-args`，
/// 整步结束时通过 `yizi://ai-step-done`（带 `StepResult`），失败通过 `yizi://ai-error`。
///
/// `tools` 为空时就是一次普通补全：内联 AI 仍走这里，行为与改造前一致。
#[tauri::command]
pub async fn ai_step(app: AppHandle, request: StepRequest) -> Result<String, String> {
    let request_id = request
        .request_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(make_request_id);
    let cancel = register_cancel_flag(&request_id);

    let api_key = match prepare(&request) {
        Ok(key) => key,
        Err(error) => {
            drop_cancel_flag(&request_id);
            return Err(error);
        }
    };

    let format = format_of(&request);
    let id_for_task = request_id.clone();
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let sink = AppSink {
            app: &app_clone,
            request_id: &id_for_task,
        };
        let result = match format.as_str() {
            "openai" => run_openai(&sink, &request, &api_key, cancel.clone()).await,
            "anthropic" => run_anthropic(&sink, &request, &api_key, cancel.clone()).await,
            "ollama" => run_ollama(&sink, &request, cancel.clone()).await,
            other => Err(format!("unknown api_format: {other}")),
        };

        match result {
            Ok((step, full_thinking, usage)) => {
                let _ = app_clone.emit(
                    "yizi://ai-step-done",
                    StepDoneEvent {
                        request_id: id_for_task.clone(),
                        step,
                        full_thinking,
                        usage,
                    },
                );
            }
            Err(err) => {
                let _ = app_clone.emit(
                    "yizi://ai-error",
                    ErrorEvent {
                        request_id: id_for_task.clone(),
                        error: err,
                    },
                );
            }
        }
        drop_cancel_flag(&id_for_task);
    });

    Ok(request_id)
}

/// 取消指定 request_id 的流式请求。
#[tauri::command]
pub fn ai_cancel(request_id: String) -> Result<(), String> {
    if let Ok(map) = CANCEL_FLAGS.lock() {
        if let Some(flag) = map.get(&request_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

fn http_client() -> Result<reqwest::Client, String> {
    // 不要给整条响应设总超时：推理模型一步可能流好几分钟，只要还在出
    // token 就不该被杀。`read_timeout` 是「两次读到数据之间」的上限，
    // 连接卡死时才会触发。整体时限由前端 `runChat` 的 10 分钟兜底。
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("http client init failed: {e}"))
}

/// 连接层失败补一次重试：偶发的连接重置 / 超时不该让整轮对话失败。
///
/// 只重试「还没拿到响应」的请求 —— 重试不会重复已经产生的内容。
/// 其余错误直接报出完整原因链（DNS / TLS / 代理 / 连接被拒），
/// 而不是一句看不出所以然的 `error sending request`。
async fn send_request(
    provider: &str,
    request: reqwest::RequestBuilder,
) -> Result<reqwest::Response, String> {
    let retry = request.try_clone();
    match request.send().await {
        Ok(response) => Ok(response),
        Err(error) => {
            let transient = error.is_connect() || error.is_timeout();
            let Some(retry) = retry.filter(|_| transient) else {
                return Err(network_error(provider, error));
            };
            tokio::time::sleep(Duration::from_millis(400)).await;
            retry
                .send()
                .await
                .map_err(|second| network_error(provider, second))
        }
    }
}

/// 把 reqwest 的 `source` 链一路拼出来：真正的原因在第二、三层。
fn network_error(provider: &str, error: reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut cause = std::error::Error::source(&error);
    while let Some(next) = cause {
        text.push_str(": ");
        text.push_str(&next.to_string());
        cause = next.source();
    }
    format!("{provider} request failed: {text}")
}

/// 供应商的 usage 字段 → 统一结构。
fn token_count(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64)
}

/// OpenAI 兼容端点的 usage（最后一帧）。
///
/// DeepSeek 用 `prompt_cache_hit_tokens`；OpenAI 用
/// `prompt_tokens_details.cached_tokens`。两者都认。
fn openai_usage(json: &Value) -> Option<TokenUsage> {
    let usage = json.get("usage")?;
    if usage.is_null() {
        return None;
    }
    let input = token_count(usage.get("prompt_tokens"))
        .or_else(|| token_count(usage.get("input_tokens")))
        .unwrap_or(0);
    let output = token_count(usage.get("completion_tokens"))
        .or_else(|| token_count(usage.get("output_tokens")))
        .unwrap_or(0);
    if input == 0 && output == 0 {
        return None;
    }
    let cached = token_count(usage.pointer("/prompt_tokens_details/cached_tokens"))
        .or_else(|| token_count(usage.get("prompt_cache_hit_tokens")))
        .unwrap_or(0);
    Some(TokenUsage {
        input_tokens: input,
        output_tokens: output,
        cached_tokens: cached,
        cache_write_tokens: 0,
    })
}

/// Anthropic 把用量拆在 `message_start` 与 `message_delta` 里。
fn apply_anthropic_usage(json: &Value, usage: &mut TokenUsage) {
    match json.get("type").and_then(Value::as_str) {
        Some("message_start") => {
            if let Some(found) = json.pointer("/message/usage") {
                usage.input_tokens = token_count(found.get("input_tokens")).unwrap_or(0);
                usage.output_tokens = token_count(found.get("output_tokens")).unwrap_or(0);
                usage.cached_tokens =
                    token_count(found.get("cache_read_input_tokens")).unwrap_or(0);
                usage.cache_write_tokens =
                    token_count(found.get("cache_creation_input_tokens")).unwrap_or(0);
            }
        }
        Some("message_delta") => {
            if let Some(output) = token_count(json.pointer("/usage/output_tokens")) {
                usage.output_tokens = output;
            }
        }
        _ => {}
    }
}

/// 用量全为 0 时当成「供应商没报」，避免界面显示 0%。
fn finish_usage(usage: TokenUsage) -> Option<TokenUsage> {
    if usage.input_tokens == 0 && usage.output_tokens == 0 {
        None
    } else {
        Some(usage)
    }
}

/// 这些 OpenAI 兼容端点接受 `stream_options.include_usage`，能拿到缓存命中数。
/// 自定义端点不加：字段不认识时可能直接 400。
fn wants_stream_usage(provider: &str) -> bool {
    matches!(
        provider,
        "openai" | "deepseek" | "qwen" | "mimo" | "longcat" | "groq" | "xai" | "mistral"
    )
}

/// 流中断时给用户一句能行动的话，而不是裸的
/// `error decoding response body`。
fn stream_error(provider: &str, error: reqwest::Error) -> String {
    let text = error.to_string();
    if text.contains("error decoding response body") || text.contains("operation timed out") {
        format!(
            "{provider} stream interrupted after a long wait ({text}). Retry, or switch to a model with shorter reasoning."
        )
    } else {
        format!("{provider} stream error: {text}")
    }
}

fn emit_chunk(app: &AppHandle, request_id: &str, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let _ = app.emit(
        "yizi://ai-chunk",
        ChunkEvent {
            request_id: request_id.to_string(),
            chunk: chunk.to_string(),
        },
    );
}

/// 推送思考内容增量（reasoning / thinking），事件结构与 chunk 相同。
fn emit_thinking(app: &AppHandle, request_id: &str, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let _ = app.emit(
        "yizi://ai-thinking",
        ChunkEvent {
            request_id: request_id.to_string(),
            chunk: chunk.to_string(),
        },
    );
}

/// 一步的显示事件去哪里。生产环境是 Tauri 事件；实机测试用一个只打印的
/// 实现，所以 `run_*` 不必绑在 `AppHandle` 上。
pub(crate) trait StepSink: Sync {
    fn text(&self, chunk: &str);
    fn thinking(&self, chunk: &str);
    fn tool_start(&self, index: u32, call_id: Option<&str>, name: Option<&str>);
    fn tool_args(&self, index: u32, delta: &str);
}

/// 发到前端窗口的那个 sink。
struct AppSink<'a> {
    app: &'a AppHandle,
    request_id: &'a str,
}

impl StepSink for AppSink<'_> {
    fn text(&self, chunk: &str) {
        emit_chunk(self.app, self.request_id, chunk);
    }

    fn thinking(&self, chunk: &str) {
        emit_thinking(self.app, self.request_id, chunk);
    }

    fn tool_start(&self, index: u32, call_id: Option<&str>, name: Option<&str>) {
        let _ = self.app.emit(
            "yizi://ai-tool-start",
            ToolStartEvent {
                request_id: self.request_id.to_string(),
                index,
                call_id: call_id.map(str::to_string),
                name: name.map(str::to_string),
            },
        );
    }

    fn tool_args(&self, index: u32, delta: &str) {
        let _ = self.app.emit(
            "yizi://ai-tool-args",
            ToolArgsEvent {
                request_id: self.request_id.to_string(),
                index,
                delta: delta.to_string(),
            },
        );
    }
}

/// 把一个流式片段落到累积器上，并把要显示的推给 sink。
fn forward_delta(
    sink: &dyn StepSink,
    delta: &ai_wire::Delta,
    full: &mut String,
    thinking: &mut String,
    calls: &mut ai_wire::CallAccumulator,
) {
    calls.push(delta);
    match delta {
        ai_wire::Delta::Text(text) => {
            full.push_str(text);
            sink.text(text);
        }
        ai_wire::Delta::Thinking(text) => {
            thinking.push_str(text);
            sink.thinking(text);
        }
        ai_wire::Delta::ToolStart { index, id, name } => {
            sink.tool_start(*index, id.as_deref(), name.as_deref());
        }
        ai_wire::Delta::ToolArgs { index, delta } => {
            sink.tool_args(*index, delta);
        }
        // 服务端联网返回的来源：累积器会拼到最终回复里，不需要单独推送。
        ai_wire::Delta::Citation { .. } => {}
    }
}

/// SSE 事件边界：\n\n 或 \r\n\r\n。返回边界起始下标。
fn find_event_boundary(buf: &str) -> Option<usize> {
    buf.find("\n\n").or_else(|| buf.find("\r\n\r\n"))
}

/// 从字节缓冲中解码出完整文本，被网络块切碎的多字节字符（如中文）尾部
/// 保留在缓冲中等后续字节补齐，避免 from_utf8_lossy 将半个字符替换为
/// U+FFFD 导致中文乱码/缺字。
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                if valid > 0 {
                    out.push_str(&String::from_utf8_lossy(&pending[..valid]));
                    pending.drain(..valid);
                }
                if let Some(len) = e.error_len() {
                    pending.drain(..len.min(pending.len()));
                } else {
                    break; // 末尾多字节字符不完整：保留待补齐
                }
            }
        }
    }
    out
}

/// 发一次 OpenAI 兼容请求：统一带上认证、重试与连接层错误说明。
async fn openai_request(
    client: &reqwest::Client,
    req: &StepRequest,
    api_key: &str,
    url: &str,
    body: &Value,
) -> Result<reqwest::Response, String> {
    send_request(
        "openai",
        with_provider_auth(client.post(url), &req.provider, api_key)
            .header("content-type", "application/json")
            .json(body),
    )
    .await
}

/// --- OpenAI Chat Completions（含 DeepSeek/Qwen/GLM/Kimi/豆包等兼容端点） ---
async fn run_openai(
    sink: &dyn StepSink,
    req: &StepRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<(ai_wire::StepResult, String, Option<TokenUsage>), String> {
    let base = openai_base(&req.provider, req.base_url.as_deref());
    let url = format!("{base}/chat/completions");

    let mut body = ai_wire::openai_body_with(
        &req.model,
        &req.turns,
        &req.tools,
        req.system.as_deref(),
        &req.server_tools,
        req.extra_body.as_ref(),
    );
    // 不请求 usage 就永远不知道缓存命中率；只对确认支持的服务加，
    // 自定义端点保持原样，免得因为不认识的字段直接 400。
    if wants_stream_usage(&req.provider) {
        body["stream_options"] = serde_json::json!({ "include_usage": true });
    }

    let client = http_client()?;
    let mut resp = openai_request(&client, req, api_key, &url, &body).await?;

    // 少数网关不认 `stream_options`：报 4xx 且点名这个字段时去掉重发一次，
    // 仍然拿不到 usage 也不影响对话本身。
    if !resp.status().is_success() && body.get("stream_options").is_some() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.is_client_error() && text.contains("stream_options") {
            if let Value::Object(fields) = &mut body {
                fields.remove("stream_options");
            }
            resp = openai_request(&client, req, api_key, &url, &body).await?;
        } else {
            return Err(format!("openai {status}: {text}"));
        }
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("openai {status}: {txt}"));
    }

    let mut full = String::new();
    let mut thinking = String::new();
    let mut calls = ai_wire::CallAccumulator::default();
    let mut usage: Option<TokenUsage> = None;
    let mut buf = String::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }
        let bytes = chunk.map_err(|e| stream_error("openai", e))?;
        pending.extend_from_slice(&bytes);
        buf.push_str(&drain_utf8(&mut pending));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                if payload == "[DONE]" {
                    return Ok((calls.into_step(full), thinking, usage));
                }
                let json: Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if let Some(found) = openai_usage(&json) {
                    usage = Some(found);
                }
                for delta in ai_wire::openai_deltas(&json) {
                    forward_delta(sink, &delta, &mut full, &mut thinking, &mut calls);
                }
            }
        }
    }
    Ok((calls.into_step(full), thinking, usage))
}

/// --- Anthropic Messages API ---
async fn run_anthropic(
    sink: &dyn StepSink,
    req: &StepRequest,
    api_key: &str,
    cancel: Arc<AtomicBool>,
) -> Result<(ai_wire::StepResult, String, Option<TokenUsage>), String> {
    let base = req
        .base_url
        .as_ref()
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://api.anthropic.com".to_string());
    let url = format!("{base}/v1/messages");

    // Anthropic 的 system 独立于 messages，由 ai_wire 放好。
    let body = ai_wire::anthropic_body_with(
        &req.model,
        &req.turns,
        &req.tools,
        req.system.as_deref(),
        4096,
        &req.server_tools,
    );

    let client = http_client()?;
    // 同时发 x-api-key 与 Authorization: Bearer：Anthropic 官方两者都认，
    // 部分 OpenAI 兼容网关只认 Bearer，只发 x-api-key 会被当作 missing_api_key。
    let mut rb = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json");
    if !api_key.is_empty() {
        rb = rb.bearer_auth(api_key);
    }
    let resp = send_request("anthropic", rb.json(&body)).await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("anthropic {status}: {txt}"));
    }

    let mut full = String::new();
    let mut thinking = String::new();
    let mut calls = ai_wire::CallAccumulator::default();
    let mut usage = TokenUsage::default();
    let mut buf = String::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }
        let bytes = chunk.map_err(|e| stream_error("anthropic", e))?;
        pending.extend_from_slice(&bytes);
        buf.push_str(&drain_utf8(&mut pending));
        while let Some(idx) = find_event_boundary(&buf) {
            let event = buf[..idx].to_string();
            let after = if buf[idx..].starts_with("\r\n\r\n") {
                idx + 4
            } else {
                idx + 2
            };
            buf = buf[after..].to_string();

            for line in event.lines() {
                let line = line.trim_start();
                let payload = match line.strip_prefix("data:") {
                    Some(p) => p.trim(),
                    None => continue,
                };
                let json: Value = match serde_json::from_str(payload) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                apply_anthropic_usage(&json, &mut usage);
                if json.get("type").and_then(|t| t.as_str()) == Some("error") {
                    let msg = json
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("anthropic stream error");
                    return Err(msg.to_string());
                }
                if json.get("type").and_then(|t| t.as_str()) == Some("message_stop") {
                    return Ok((calls.into_step(full), thinking, finish_usage(usage)));
                }
                for delta in ai_wire::anthropic_deltas(&json) {
                    forward_delta(sink, &delta, &mut full, &mut thinking, &mut calls);
                }
            }
        }
    }
    Ok((calls.into_step(full), thinking, finish_usage(usage)))
}

/// --- Ollama（本地，无需密钥） ---
async fn run_ollama(
    sink: &dyn StepSink,
    req: &StepRequest,
    cancel: Arc<AtomicBool>,
) -> Result<(ai_wire::StepResult, String, Option<TokenUsage>), String> {
    let base = req
        .base_url
        .as_ref()
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://localhost:11434".to_string());
    let url = format!("{base}/api/chat");

    let body = ai_wire::openai_body(&req.model, &req.turns, &req.tools, req.system.as_deref());

    let client = http_client()?;
    let resp = send_request("ollama", client.post(&url).json(&body)).await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(format!("ollama {status}: {txt}"));
    }

    let mut full = String::new();
    let mut thinking = String::new();
    let mut calls = ai_wire::CallAccumulator::default();
    let mut buf = String::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }
        let bytes = chunk.map_err(|e| stream_error("ollama", e))?;
        pending.extend_from_slice(&bytes);
        buf.push_str(&drain_utf8(&mut pending));
        // Ollama 流式返回逐行 JSON（每行一个完整对象）。
        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].to_string();
            buf = buf[nl + 1..].to_string();
            if line.trim().is_empty() {
                continue;
            }
            let json: Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            for delta in ai_wire::ollama_deltas(&json) {
                forward_delta(sink, &delta, &mut full, &mut thinking, &mut calls);
            }
            if json.get("done").and_then(|d| d.as_bool()).unwrap_or(false) {
                let usage = TokenUsage {
                    input_tokens: token_count(json.get("prompt_eval_count")).unwrap_or(0),
                    output_tokens: token_count(json.get("eval_count")).unwrap_or(0),
                    cached_tokens: 0,
                    cache_write_tokens: 0,
                };
                return Ok((calls.into_step(full), thinking, finish_usage(usage)));
            }
        }
    }
    Ok((calls.into_step(full), thinking, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 前端的 `PROVIDERS` 默认 base URL 必须与 Rust 侧保持一致；
    /// 缺失时 chat / list-models 会静默回退到 OpenAI 端点并返回 401。
    #[test]
    fn default_base_urls_cover_all_frontend_providers() {
        let expected = [
            ("openai", "https://api.openai.com/v1"),
            ("gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
            ("xai", "https://api.x.ai/v1"),
            ("mistral", "https://api.mistral.ai/v1"),
            ("groq", "https://api.groq.com/openai/v1"),
            ("deepseek", "https://api.deepseek.com/v1"),
            ("qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
            ("glm", "https://open.bigmodel.cn/api/paas/v4"),
            ("kimi", "https://api.moonshot.cn/v1"),
            ("volcengine", "https://ark.cn-beijing.volces.com/api/v3"),
            ("siliconflow", "https://api.siliconflow.cn/v1"),
            ("minimax", "https://api.minimax.io/v1"),
            ("mimo", "https://api.xiaomimimo.com/v1"),
            ("longcat", "https://api.longcat.chat/openai"),
            ("openrouter", "https://openrouter.ai/api/v1"),
            ("opencode-go", "https://opencode.ai/zen/go/v1"),
            ("ollama", "http://localhost:11434"),
        ];
        for (provider, url) in expected {
            assert_eq!(default_base_url(provider, "openai"), url, "{provider}");
        }
        assert_eq!(
            default_base_url("anthropic", "anthropic"),
            "https://api.anthropic.com"
        );
    }

    #[test]
    fn model_ids_from_body_reads_and_dedupes() {
        let body = serde_json::json!({
            "data": [
                {"id": "b"},
                {"id": "a"},
                {"id": "a"},
                {"id": ""},
                {"name": "c"}
            ]
        });
        assert_eq!(model_ids_from_body(&body), vec!["a", "b", "c"]);
    }

    #[test]
    fn openai_usage_reads_cache_hits_from_both_shapes() {
        let openai = serde_json::json!({
            "usage": {
                "prompt_tokens": 1200,
                "completion_tokens": 80,
                "prompt_tokens_details": { "cached_tokens": 900 }
            }
        });
        let usage = openai_usage(&openai).expect("usage");
        assert_eq!(usage.input_tokens, 1200);
        assert_eq!(usage.cached_tokens, 900);

        let deepseek = serde_json::json!({
            "usage": {
                "prompt_tokens": 500,
                "completion_tokens": 20,
                "prompt_cache_hit_tokens": 400
            }
        });
        assert_eq!(openai_usage(&deepseek).unwrap().cached_tokens, 400);
        assert!(openai_usage(&serde_json::json!({"usage": null})).is_none());
    }

    #[test]
    fn anthropic_usage_spans_start_and_delta() {
        let mut usage = TokenUsage::default();
        apply_anthropic_usage(
            &serde_json::json!({
                "type": "message_start",
                "message": {
                    "usage": {
                        "input_tokens": 900,
                        "output_tokens": 1,
                        "cache_read_input_tokens": 600,
                        "cache_creation_input_tokens": 100
                    }
                }
            }),
            &mut usage,
        );
        apply_anthropic_usage(
            &serde_json::json!({"type": "message_delta", "usage": {"output_tokens": 42}}),
            &mut usage,
        );
        assert_eq!(usage.input_tokens, 900);
        assert_eq!(usage.cached_tokens, 600);
        assert_eq!(usage.cache_write_tokens, 100);
        assert_eq!(usage.output_tokens, 42);
    }
}
