//! Wire formats for one agent step: the conversation and the tools turned into
//! the body a provider takes, and the provider's stream turned back into a
//! `StepResult`.
//!
//! Pure - no network, no Tauri, no cancellation - so its tests drive it
//! directly. `ai_proxy` does the HTTP and the events.
//!
//! The shapes mirror `src/agent/types.ts` (`AgentTurn`, `ToolSpec`,
//! `StepResult`); change both together.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// The conversation, as both sides of the bridge write it
// ---------------------------------------------------------------------------

/// One entry in an agent conversation. Mirrors `AgentTurn` in
/// `src/agent/types.ts`.
///
/// `arguments` stays an **unparsed JSON string**: it arrives a fragment at a
/// time while streaming, and providers want the original string back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentTurn {
    User {
        text: String,
    },
    Assistant {
        text: String,
    },
    ToolCall {
        call_id: String,
        name: String,
        arguments: String,
    },
    ToolResult {
        call_id: String,
        output: String,
        /// The call was turned down; `output` says why.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refused: Option<bool>,
    },
}

/// A tool the model may call. `parameters` is a JSON Schema object.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

/// What one model step produced. Mirrors `StepResult` in
/// `src/agent/types.ts`.
///
/// `turns` may end with an `Assistant` carrying the prose written with the
/// calls; the loop keeps it as the reply when the step settles.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StepResult {
    Done { text: String },
    ToolCalls { turns: Vec<AgentTurn> },
}

impl StepResult {
    /// A step's tool calls and the text written with them, if any.
    pub fn calls_with_text(mut turns: Vec<AgentTurn>, text: String) -> StepResult {
        if !text.trim().is_empty() {
            turns.push(AgentTurn::Assistant { text });
        }
        StepResult::ToolCalls { turns }
    }
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions - also every OpenAI-compatible endpoint and Ollama
// ---------------------------------------------------------------------------

/// The OpenAI `messages` array for `turns`, `system` first when it has text.
///
/// Every call of one step goes into **one** assistant message: providers group
/// calls by that message, not by id, and splitting them re-reads the cache.
pub fn openai_messages(turns: &[AgentTurn], system: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(text) = system.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(json!({ "role": "system", "content": text }));
    }
    let mut at = 0;
    while at < turns.len() {
        match &turns[at] {
            AgentTurn::User { text } => {
                out.push(json!({ "role": "user", "content": text }));
                at += 1;
            }
            AgentTurn::Assistant { text } => {
                out.push(json!({ "role": "assistant", "content": text }));
                at += 1;
            }
            AgentTurn::ToolCall { .. } => {
                let mut calls = Vec::new();
                while let Some(AgentTurn::ToolCall {
                    call_id,
                    name,
                    arguments,
                }) = turns.get(at)
                {
                    calls.push(json!({
                        "id": call_id,
                        "type": "function",
                        "function": { "name": name, "arguments": arguments },
                    }));
                    at += 1;
                }
                out.push(json!({
                    "role": "assistant",
                    "content": Value::Null,
                    "tool_calls": calls,
                }));
            }
            AgentTurn::ToolResult {
                call_id, output, ..
            } => {
                out.push(json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": output,
                }));
                at += 1;
            }
        }
    }
    out
}

/// The OpenAI `tools` array. An empty list is left out of the body: a strict
/// endpoint rejects `"tools": []`.
pub fn openai_tools(tools: &[ToolSpec]) -> Option<Vec<Value>> {
    (!tools.is_empty()).then(|| {
        tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "function": {
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters,
                    },
                })
            })
            .collect()
    })
}

/// The whole OpenAI body for one step.
pub fn openai_body(
    model: &str,
    turns: &[AgentTurn],
    tools: &[ToolSpec],
    system: Option<&str>,
) -> Value {
    openai_body_with(model, turns, tools, system, &[], None)
}

/// The OpenAI body plus provider-native entries: server tools (for example
/// MiMo/DeepSeek web search) and top-level fields (Qwen `enable_search`,
/// Volcengine `web_search_options`). The caller owns the provider-specific
/// shapes; this function only merges them, so a new provider needs no change
/// here.
pub fn openai_body_with(
    model: &str,
    turns: &[AgentTurn],
    tools: &[ToolSpec],
    system: Option<&str>,
    server_tools: &[Value],
    extra_body: Option<&Value>,
) -> Value {
    let mut body = json!({
        "model": model,
        "stream": true,
        "messages": openai_messages(turns, system),
    });
    let mut list = openai_tools(tools).unwrap_or_default();
    list.extend(server_tools.iter().cloned());
    if !list.is_empty() {
        body["tools"] = json!(list);
    }
    if let Some(Value::Object(fields)) = extra_body {
        for (key, value) in fields {
            body[key] = value.clone();
        }
    }
    body
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

/// The Anthropic `messages` array: strictly alternating roles, with tool calls
/// as `tool_use` blocks in one assistant message and their results as
/// `tool_result` blocks in one user message, matched by id.
///
/// Anthropic takes a call's input as a JSON **object**, where OpenAI takes a
/// string, so the arguments are parsed here - an unparseable call goes as `{}`
/// and the tool itself reports what was wrong with it.
pub fn anthropic_messages(turns: &[AgentTurn]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut at = 0;
    while at < turns.len() {
        match &turns[at] {
            AgentTurn::User { text } => {
                out.push(json!({ "role": "user", "content": text }));
                at += 1;
            }
            AgentTurn::Assistant { text } => {
                out.push(json!({ "role": "assistant", "content": text }));
                at += 1;
            }
            AgentTurn::ToolCall { .. } => {
                let mut blocks = Vec::new();
                while let Some(AgentTurn::ToolCall {
                    call_id,
                    name,
                    arguments,
                }) = turns.get(at)
                {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call_id,
                        "name": name,
                        "input": parse_input(arguments),
                    }));
                    at += 1;
                }
                out.push(json!({ "role": "assistant", "content": blocks }));
            }
            AgentTurn::ToolResult { .. } => {
                let mut blocks = Vec::new();
                while let Some(AgentTurn::ToolResult {
                    call_id,
                    output,
                    refused,
                }) = turns.get(at)
                {
                    let mut block = json!({
                        "type": "tool_result",
                        "tool_use_id": call_id,
                        "content": output,
                    });
                    if *refused == Some(true) {
                        block["is_error"] = json!(true);
                    }
                    blocks.push(block);
                    at += 1;
                }
                out.push(json!({ "role": "user", "content": blocks }));
            }
        }
    }
    out
}

/// A call's arguments as the object Anthropic wants.
fn parse_input(arguments: &str) -> Value {
    match serde_json::from_str::<Value>(arguments) {
        Ok(value @ Value::Object(_)) => value,
        _ => json!({}),
    }
}

/// The Anthropic `tools` array: `input_schema`, not OpenAI's `parameters`.
pub fn anthropic_tools(tools: &[ToolSpec]) -> Option<Vec<Value>> {
    (!tools.is_empty()).then(|| {
        tools
            .iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "input_schema": tool.parameters,
                })
            })
            .collect()
    })
}

/// The whole Anthropic body for one step.
pub fn anthropic_body(
    model: &str,
    turns: &[AgentTurn],
    tools: &[ToolSpec],
    system: Option<&str>,
    max_tokens: u32,
) -> Value {
    anthropic_body_with(model, turns, tools, system, max_tokens, &[])
}

/// The Anthropic body plus server tools (for example `web_search`). Same
/// merge rule as `openai_body_with`.
pub fn anthropic_body_with(
    model: &str,
    turns: &[AgentTurn],
    tools: &[ToolSpec],
    system: Option<&str>,
    max_tokens: u32,
    server_tools: &[Value],
) -> Value {
    let mut body = json!({
        "model": model,
        "messages": anthropic_messages(turns),
        "stream": true,
        "max_tokens": max_tokens,
    });
    if let Some(text) = system.map(str::trim).filter(|s| !s.is_empty()) {
        body["system"] = json!(text);
    }
    let mut list = anthropic_tools(tools).unwrap_or_default();
    list.extend(server_tools.iter().cloned());
    if !list.is_empty() {
        body["tools"] = json!(list);
    }
    body
}

// ---------------------------------------------------------------------------
// Streaming deltas
// ---------------------------------------------------------------------------

/// One live fragment of a step's stream.
#[derive(Debug, Clone, PartialEq)]
pub enum Delta {
    /// A chunk of the reply's prose.
    Text(String),
    /// A chunk of the model's reasoning; never part of the reply.
    Thinking(String),
    /// A tool call opened. `id` and `name` come on its first fragment.
    ToolStart { index: u32, id: Option<String>, name: Option<String> },
    /// A fragment of a tool call's JSON `arguments`.
    ToolArgs { index: u32, delta: String },
    /// A cited source from a provider's server-side web search.
    Citation { url: String, title: String },
}

/// The deltas of one OpenAI chunk. The `choices[0].delta` shape is shared by
/// every OpenAI-compatible endpoint; reasoning arrives under
/// `reasoning_content` on DeepSeek/Qwen/GLM/Kimi and under `reasoning` on
/// others.
pub fn openai_deltas(chunk: &Value) -> Vec<Delta> {
    let mut out = Vec::new();
    let Some(choice) = chunk.get("choices").and_then(|choices| choices.get(0)) else {
        return out;
    };
    // Web search citations: MiMo puts them on `delta.annotations` while
    // streaming; some compatible endpoints put them on `message.annotations`.
    push_citations(choice.get("delta"), &mut out);
    push_citations(choice.get("message"), &mut out);
    let Some(delta) = choice.get("delta") else {
        return out;
    };
    let reasoning = delta
        .get("reasoning_content")
        .and_then(Value::as_str)
        .or_else(|| delta.get("reasoning").and_then(Value::as_str));
    if let Some(text) = reasoning.filter(|text| !text.is_empty()) {
        out.push(Delta::Thinking(text.to_string()));
    }
    if let Some(text) = delta
        .get("content")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        out.push(Delta::Text(text.to_string()));
    }
    if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            // Parallel calls arrive interleaved, each fragment naming its own
            // `index`; that is the only thing tying a fragment to its call.
            let index = call.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string);
            let name = call
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_string);
            if id.is_some() || name.is_some() {
                out.push(Delta::ToolStart { index, id, name });
            }
            if let Some(fragment) = call
                .get("function")
                .and_then(|function| function.get("arguments"))
                .and_then(Value::as_str)
                .filter(|fragment| !fragment.is_empty())
            {
                out.push(Delta::ToolArgs {
                    index,
                    delta: fragment.to_string(),
                });
            }
        }
    }
    out
}

/// Collect `annotations` from an OpenAI-shaped message/delta.
fn push_citations(holder: Option<&Value>, out: &mut Vec<Delta>) {
    let Some(list) = holder
        .and_then(|value| value.get("annotations"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for item in list {
        let Some(url) = item.get("url").and_then(Value::as_str) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(url)
            .to_string();
        out.push(Delta::Citation {
            url: url.to_string(),
            title,
        });
    }
}

/// The deltas of one Anthropic SSE event. A tool call's arguments come as
/// `input_json_delta` fragments keyed by the content block's index.
pub fn anthropic_deltas(event: &Value) -> Vec<Delta> {
    let mut out = Vec::new();
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let index = event.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
    match kind {
        "content_block_start" => {
            if let Some(block) = event.get("content_block") {
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    out.push(Delta::ToolStart {
                        index,
                        id: block
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        name: block
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    });
                }
            }
        }
        "content_block_delta" => {
            let Some(delta) = event.get("delta") else {
                return out;
            };
            match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                "text_delta" => {
                    if let Some(text) = delta
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                    {
                        out.push(Delta::Text(text.to_string()));
                    }
                }
                "thinking_delta" => {
                    if let Some(text) = delta
                        .get("thinking")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                    {
                        out.push(Delta::Thinking(text.to_string()));
                    }
                }
                "input_json_delta" => {
                    if let Some(fragment) = delta
                        .get("partial_json")
                        .and_then(Value::as_str)
                        .filter(|fragment| !fragment.is_empty())
                    {
                        out.push(Delta::ToolArgs {
                            index,
                            delta: fragment.to_string(),
                        });
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
    out
}

/// The deltas of one Ollama message. Ollama sends a call whole - name and
/// arguments together - so each becomes a start and its arguments at once.
pub fn ollama_deltas(message: &Value) -> Vec<Delta> {
    let mut out = Vec::new();
    let Some(body) = message.get("message") else {
        return out;
    };
    if let Some(text) = body
        .get("reasoning_content")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        out.push(Delta::Thinking(text.to_string()));
    }
    if let Some(text) = body
        .get("content")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        out.push(Delta::Text(text.to_string()));
    }
    if let Some(calls) = body.get("tool_calls").and_then(Value::as_array) {
        for (index, call) in calls.iter().enumerate() {
            let index = index as u32;
            let function = call.get("function");
            out.push(Delta::ToolStart {
                index,
                id: None,
                name: function
                    .and_then(|function| function.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
            // Some builds send the arguments as an object, some as a string.
            match function.and_then(|function| function.get("arguments")) {
                Some(Value::String(fragment)) if !fragment.is_empty() => {
                    out.push(Delta::ToolArgs {
                        index,
                        delta: fragment.clone(),
                    })
                }
                Some(object @ Value::Object(_)) => out.push(Delta::ToolArgs {
                    index,
                    delta: object.to_string(),
                }),
                _ => {}
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Assembling one step
// ---------------------------------------------------------------------------

/// A call being assembled from fragments, by its `index` in the step.
#[derive(Debug, Default)]
struct Partial {
    id: String,
    name: String,
    arguments: String,
}

/// Collects a step's tool-call fragments and hands the loop its `StepResult`.
#[derive(Debug, Default)]
pub struct CallAccumulator {
    calls: BTreeMap<u32, Partial>,
    /// Cited sources from a server-side web search, deduped by URL.
    sources: Vec<(String, String)>,
}

impl CallAccumulator {
    pub fn push(&mut self, delta: &Delta) {
        match delta {
            Delta::ToolStart { index, id, name } => {
                let call = self.calls.entry(*index).or_default();
                if let Some(id) = id {
                    call.id.clone_from(id);
                }
                if let Some(name) = name {
                    call.name.clone_from(name);
                }
            }
            Delta::ToolArgs { index, delta } => {
                self.calls.entry(*index).or_default().arguments.push_str(delta);
            }
            Delta::Citation { url, title } => {
                // 同一来源常带不同的锚点（`#1`、`#2`），按去掉锚点的地址去重。
                if !self
                    .sources
                    .iter()
                    .any(|(kept, _)| base_url(kept) == base_url(url))
                {
                    self.sources.push((url.clone(), title.clone()));
                }
            }
            Delta::Text(_) | Delta::Thinking(_) => {}
        }
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.calls.is_empty()
    }

    /// The step as the loop takes it: every call in `index` order, then `text`
    /// as the reply when it has words.
    ///
    /// A provider that sends no id (Ollama) gets one made from the index, so
    /// its result can still be matched back.
    pub fn into_step(self, text: String) -> StepResult {
        let CallAccumulator { calls, sources } = self;
        let text = with_sources(text, &sources);
        if calls.is_empty() {
            return StepResult::Done { text };
        }
        let turns: Vec<AgentTurn> = calls
            .into_iter()
            .map(|(index, call)| AgentTurn::ToolCall {
                call_id: if call.id.is_empty() {
                    format!("call_{index}")
                } else {
                    call.id
                },
                name: call.name,
                arguments: call.arguments,
            })
            .collect();
        StepResult::calls_with_text(turns, text)
    }
}

/// Append the cited sources to the reply, so the user sees where facts came
/// from even though the provider's server tool is invisible to the loop.
fn with_sources(text: String, sources: &[(String, String)]) -> String {
    if sources.is_empty() || text.trim().is_empty() {
        return text;
    }
    let mut out = text.trim_end().to_string();
    out.push_str("\n\nSources:\n");
    for (at, (url, title)) in sources.iter().enumerate() {
        out.push_str(&format!("{}. [{}]({})\n", at + 1, title, base_url(url)));
    }
    out
}

/// A URL without its fragment, for deduping citations.
fn base_url(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

#[cfg(test)]
mod tests;
