//! 实机验证：`ai_step` 打真实供应商，确认工具调用能被解析出来。
//!
//! 需要真的 key（OS 钥匙串里存的，或环境变量），所以默认 `#[ignore]`。
//! 手动跑：
//!
//! ```sh
//! cd src-tauri
//! cargo test ai_live -- --ignored --nocapture --test-threads=1
//! ```
//!
//! `YIZI_LIVE_PROVIDERS=deepseek,mimo` 可只跑几家；缺省跑钥匙串里能读到的全部。

use crate::ai_keystore;
use crate::ai_proxy::{format_of, step_without_app, StepRequest, StepSink};
use crate::ai_wire::{AgentTurn, StepResult, ToolSpec};
use serde_json::json;

/// 只打印、不发事件的 sink。
struct PrintSink;

impl StepSink for PrintSink {
    fn text(&self, _chunk: &str) {}
    fn thinking(&self, _chunk: &str) {}
    fn tool_start(&self, index: u32, call_id: Option<&str>, name: Option<&str>) {
        println!("  [tool-start] #{index} {:?} {:?}", call_id, name);
    }
    fn tool_args(&self, index: u32, delta: &str) {
        println!("  [tool-args] #{index} +{} 字节", delta.len());
    }
}

/// 一个参数极简的工具，模型容易调对。
fn read_tool() -> ToolSpec {
    ToolSpec {
        name: "read_document".into(),
        description:
            "Read part of the user's document. Call this before answering questions about it."
                .into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "heading": { "type": "string", "description": "The heading whose section to read" }
            },
            "required": ["heading"]
        }),
    }
}

fn search_tool() -> ToolSpec {
    ToolSpec {
        name: "search_document".into(),
        description: "Search the user's document for a word or phrase.".into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Text to search for" }
            },
            "required": ["query"]
        }),
    }
}

/// 每家一个默认模型（偏小、便宜、都支持工具调用）。
fn model_for(provider: &str) -> Option<&'static str> {
    Some(match provider {
        // 用 /models 拉回来的真实名字，不猜。
        "deepseek" => "deepseek-v4-pro",
        "openrouter" => "deepseek/deepseek-v4-pro",
        "mimo" => "mimo-v2.6-flash",
        "longcat" => "LongCat-2.5",
        "volcengine" => "doubao-seed-2.1-pro",
        _ => return None,
    })
}

/// 钥匙串里有 key 的 provider。
fn with_keys() -> Vec<&'static str> {
    // openai 槽位里存的是 LongCat 的 key（前缀 ak_2Ul7Q…，与 longcat 相同），
    // 打 OpenAI 必然 401；anthropic 没有 key。都不进默认列表。
    ["deepseek", "openrouter", "mimo", "longcat", "volcengine"]
        .into_iter()
        .filter(|provider| ai_keystore::has_key(provider).unwrap_or(false))
        .collect()
}

fn chosen() -> Vec<String> {
    match std::env::var("YIZI_LIVE_PROVIDERS") {
        Ok(list) => list
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Err(_) => with_keys().into_iter().map(str::to_string).collect(),
    }
}

fn request_for(provider: &str, turns: Vec<AgentTurn>, tools: Vec<ToolSpec>) -> Option<StepRequest> {
    let model = std::env::var("YIZI_LIVE_MODEL")
        .ok()
        .or_else(|| model_for(provider).map(str::to_string))?;
    Some(StepRequest {
        provider: provider.to_string(),
        api_format: None,
        model,
        base_url: None,
        request_id: None,
        turns,
        tools,
        system: Some("You are a careful writing assistant. Use the tools you are given.".into()),
        server_tools: Vec::new(),
        extra_body: None,
    })
}

#[test]
#[ignore = "实机请求：需要真实 key 与网络"]
fn a_real_provider_calls_the_tool_it_is_offered() {
    let providers = chosen();
    assert!(
        !providers.is_empty(),
        "没有可用的 key：先在应用里保存一个，或设 YIZI_LIVE_PROVIDERS"
    );

    let turns = vec![AgentTurn::User {
        text: "Read the section of my document titled 'Introduction' with the tool, then tell me what it says in one sentence.".into(),
    }];

    let mut passed = 0;
    for provider in &providers {
        let Some(request) = request_for(provider, turns.clone(), vec![read_tool()]) else {
            println!("\n=== {provider}：没有默认模型，设 YIZI_LIVE_MODEL 后重试 ===");
            continue;
        };
        println!("\n=== {provider} / {} / 格式 {} ===", request.model, format_of(&request));
        match block_on(step_without_app(&request, &PrintSink)) {
            Ok((step, thinking, _usage)) => {
                println!("  思考：{} 字", thinking.chars().count());
                if report(&step) {
                    passed += 1;
                }
            }
            Err(error) => println!("  请求失败：{error}"),
        }
    }
    println!("\n{passed} / {} 家真的调用了工具", providers.len());
    assert!(passed > 0, "没有一家成功调用工具");
}

#[test]
#[ignore = "实机请求：需要真实 key 与网络"]
fn a_real_provider_keeps_two_parallel_calls_apart() {
    let providers = chosen();
    assert!(!providers.is_empty(), "没有可用的 key");

    let turns = vec![AgentTurn::User {
        text: "Do these two things in one step: read the section of my document titled 'Introduction', and search the document for the word 'deadline'. Call both tools together.".into(),
    }];

    for provider in &providers {
        let Some(request) = request_for(
            provider,
            turns.clone(),
            vec![read_tool(), search_tool()],
        ) else {
            continue;
        };
        println!("\n=== {provider} / {} / 并行 ===", request.model);
        match block_on(step_without_app(&request, &PrintSink)) {
            Ok((StepResult::ToolCalls { turns }, _, _usage)) => {
                let calls: Vec<(&str, &str)> = turns
                    .iter()
                    .filter_map(|turn| match turn {
                        AgentTurn::ToolCall {
                            name, arguments, ..
                        } => Some((name.as_str(), arguments.as_str())),
                        _ => None,
                    })
                    .collect();
                println!("  {} 个调用", calls.len());
                for (name, arguments) in &calls {
                    // 关键：每个调用的参数必须能**单独**解析成 JSON。
                    // 粘在一起或截断的话这里会失败，正好是 index 归并写错的症状。
                    match serde_json::from_str::<serde_json::Value>(arguments) {
                        Ok(_) => println!("  {name}: 合法 JSON —— {arguments}"),
                        Err(error) => {
                            println!("  {name}: **参数不独立合法**（{error}）—— {arguments}")
                        }
                    }
                }
                for (_, arguments) in calls {
                    assert!(
                        serde_json::from_str::<serde_json::Value>(arguments).is_ok(),
                        "{provider}: 参数不是独立合法的 JSON，index 归并可能出错"
                    );
                }
            }
            Ok((StepResult::Done { text }, _, _usage)) => {
                println!("  没有调工具：{}", first_line(&text));
            }
            Err(error) => println!("  请求失败：{error}"),
        }
    }
}

/// 打印一步的结果；真的调了工具返回 true。
fn report(step: &StepResult) -> bool {
    match step {
        StepResult::ToolCalls { turns } => {
            let calls: Vec<&AgentTurn> = turns
                .iter()
                .filter(|turn| matches!(turn, AgentTurn::ToolCall { .. }))
                .collect();
            if calls.is_empty() {
                println!("  返回 toolCalls 但没有调用");
                return false;
            }
            let mut ok = true;
            for call in calls {
                if let AgentTurn::ToolCall {
                    call_id,
                    name,
                    arguments,
                } = call
                {
                    match serde_json::from_str::<serde_json::Value>(arguments) {
                        Ok(_) => println!(
                            "  调用 {name} id={call_id} arguments={arguments}（合法 JSON）"
                        ),
                        Err(error) => {
                            println!("  调用 {name} 的参数不是合法 JSON（{error}）：{arguments}");
                            ok = false;
                        }
                    }
                    if name != "read_document" {
                        println!("  注意：调的是 {name}，不是 read_document");
                    }
                }
            }
            if let Some(AgentTurn::Assistant { text }) = turns.last() {
                println!("  同一步的文本：{} 字", text.chars().count());
            }
            ok
        }
        StepResult::Done { text } => {
            println!(
                "  没有调工具，直接回答（{} 字）：{}",
                text.chars().count(),
                first_line(text)
            );
            false
        }
    }
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").chars().take(80).collect()
}

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(future)
}
