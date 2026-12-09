//! `ai_wire`'s shapes and parsers, driven directly - no network, no Tauri.

use super::*;

fn call(id: &str, name: &str, arguments: &str) -> AgentTurn {
    AgentTurn::ToolCall {
        call_id: id.into(),
        name: name.into(),
        arguments: arguments.into(),
    }
}

fn spec(name: &str) -> ToolSpec {
    ToolSpec {
        name: name.into(),
        description: "does a thing".into(),
        parameters: json!({ "type": "object", "properties": {} }),
    }
}

// ------------------------------------------------------------- wire shapes

#[test]
fn turns_carry_the_kind_the_typescript_side_uses() {
    let turns = vec![
        AgentTurn::User { text: "hi".into() },
        AgentTurn::Assistant { text: "hello".into() },
        call("c1", "read_document", "{}"),
        AgentTurn::ToolResult {
            call_id: "c1".into(),
            output: "text".into(),
            refused: None,
        },
    ];
    let json = serde_json::to_value(&turns).unwrap();

    assert_eq!(json[0]["kind"], "user");
    assert_eq!(json[1]["kind"], "assistant");
    assert_eq!(json[2]["kind"], "toolCall");
    assert_eq!(json[2]["callId"], "c1");
    assert_eq!(json[3]["kind"], "toolResult");
    // A result with no verdict leaves the field out, as `refused?: boolean` does.
    assert!(json[3].get("refused").is_none());
}

#[test]
fn a_turn_arrives_from_the_frontend_in_camel_case() {
    let turn: AgentTurn =
        serde_json::from_value(json!({ "kind": "toolCall", "callId": "c1", "name": "x", "arguments": "{}" }))
            .unwrap();
    assert_eq!(turn, call("c1", "x", "{}"));
}

#[test]
fn a_refused_result_keeps_the_flag() {
    let turn: AgentTurn = serde_json::from_value(json!({
        "kind": "toolResult", "callId": "c1", "output": "no", "refused": true
    }))
    .unwrap();
    assert!(matches!(turn, AgentTurn::ToolResult { refused: Some(true), .. }));
}

#[test]
fn a_step_result_is_tagged_done_or_tool_calls() {
    let done = serde_json::to_value(StepResult::Done { text: "ok".into() }).unwrap();
    assert_eq!(done["kind"], "done");
    assert_eq!(done["text"], "ok");

    let calls = serde_json::to_value(StepResult::calls_with_text(
        vec![call("c1", "x", "{}")],
        String::new(),
    ))
    .unwrap();
    assert_eq!(calls["kind"], "toolCalls");
    assert_eq!(calls["turns"].as_array().unwrap().len(), 1);
}

// ------------------------------------------------------------- OpenAI

#[test]
fn openai_puts_the_system_prompt_first_only_when_it_has_words() {
    let turns = vec![AgentTurn::User { text: "hi".into() }];
    assert_eq!(openai_messages(&turns, None)[0]["role"], "user");
    assert_eq!(openai_messages(&turns, Some("  "))[0]["role"], "user");
    let with = openai_messages(&turns, Some("be brief"));
    assert_eq!(with[0]["role"], "system");
    assert_eq!(with[0]["content"], "be brief");
    assert_eq!(with[1]["role"], "user");
}

#[test]
fn openai_groups_a_steps_calls_into_one_assistant_message() {
    // Two calls that the loop recorded back to back are one assistant message
    // with two `tool_calls`: providers group by message, not by id.
    let turns = vec![
        AgentTurn::User { text: "go".into() },
        call("c1", "read_document", r#"{"a":1}"#),
        call("c2", "search_document", r#"{"b":2}"#),
        AgentTurn::ToolResult { call_id: "c1".into(), output: "one".into(), refused: None },
        AgentTurn::ToolResult { call_id: "c2".into(), output: "two".into(), refused: None },
    ];
    let messages = openai_messages(&turns, None);

    assert_eq!(messages.len(), 4, "user, one assistant, two tool results");
    assert_eq!(messages[1]["role"], "assistant");
    let calls = messages[1]["tool_calls"].as_array().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["id"], "c1");
    assert_eq!(calls[0]["function"]["name"], "read_document");
    // The arguments go back exactly as they came - still a JSON string.
    assert_eq!(calls[0]["function"]["arguments"], r#"{"a":1}"#);
    assert_eq!(messages[2]["role"], "tool");
    assert_eq!(messages[2]["tool_call_id"], "c1");
}

#[test]
fn openai_splits_calls_after_a_result_into_a_new_message() {
    // A call right after a result belongs to the next step, so it gets its own
    // assistant message - this is what keeps step boundaries intact.
    let turns = vec![
        call("c1", "read_document", "{}"),
        AgentTurn::ToolResult { call_id: "c1".into(), output: "one".into(), refused: None },
        call("c2", "read_document", "{}"),
    ];
    let messages = openai_messages(&turns, None);
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[0]["tool_calls"].as_array().unwrap().len(), 1);
    assert_eq!(messages[2]["tool_calls"].as_array().unwrap().len(), 1);
}

#[test]
fn openai_leaves_tools_out_of_the_body_when_there_are_none() {
    let turns = vec![AgentTurn::User { text: "hi".into() }];
    let body = openai_body("m", &turns, &[], None);
    assert!(body.get("tools").is_none(), "a strict endpoint rejects an empty tools array");
    assert_eq!(body["stream"], true);

    let body = openai_body("m", &turns, &[spec("read_document")], None);
    let tools = body["tools"].as_array().unwrap();
    assert_eq!(tools[0]["type"], "function");
    assert_eq!(tools[0]["function"]["name"], "read_document");
    assert_eq!(tools[0]["function"]["parameters"]["type"], "object");
}

// ------------------------------------------------------------- Anthropic

#[test]
fn anthropic_keeps_every_call_of_a_step_in_one_assistant_message() {
    let turns = vec![
        AgentTurn::User { text: "go".into() },
        call("c1", "read_document", r#"{"a":1}"#),
        call("c2", "search_document", r#"{"b":2}"#),
        AgentTurn::ToolResult { call_id: "c1".into(), output: "one".into(), refused: None },
        AgentTurn::ToolResult { call_id: "c2".into(), output: "two".into(), refused: None },
    ];
    let messages = anthropic_messages(&turns);

    assert_eq!(messages.len(), 3, "user, one assistant of tool_use, one user of tool_result");
    let blocks = messages[1]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0]["type"], "tool_use");
    assert_eq!(blocks[0]["id"], "c1");
    // Anthropic takes the input as an object, not a JSON string.
    assert_eq!(blocks[0]["input"]["a"], 1);
    let results = messages[2]["content"].as_array().unwrap();
    assert_eq!(results[0]["type"], "tool_result");
    assert_eq!(results[0]["tool_use_id"], "c1");
}

#[test]
fn anthropic_marks_a_refused_result_as_an_error() {
    let turns = vec![AgentTurn::ToolResult {
        call_id: "c1".into(),
        output: "no such block".into(),
        refused: Some(true),
    }];
    let messages = anthropic_messages(&turns);
    let block = &messages[0]["content"][0];
    assert_eq!(block["is_error"], true);
}

#[test]
fn anthropic_sends_unparseable_arguments_as_an_empty_object() {
    let turns = vec![call("c1", "x", "not json")];
    let messages = anthropic_messages(&turns);
    assert_eq!(messages[0]["content"][0]["input"], json!({}));
}

#[test]
fn anthropic_uses_input_schema_not_parameters() {
    let body = anthropic_body("m", &[], &[spec("read_document")], Some("be brief"), 4096);
    let tool = &body["tools"][0];
    assert_eq!(tool["name"], "read_document");
    assert!(tool.get("input_schema").is_some());
    assert!(tool.get("parameters").is_none());
    assert_eq!(body["system"], "be brief");
    assert_eq!(body["max_tokens"], 4096);
    assert!(body.get("tools").is_some());
}

// ------------------------------------------------------------- deltas

#[test]
fn an_openai_chunk_yields_its_text_and_reasoning() {
    let chunk = json!({ "choices": [{ "delta": { "content": "hi", "reasoning_content": "hmm" } }] });
    let deltas = openai_deltas(&chunk);
    assert!(deltas.contains(&Delta::Text("hi".into())));
    assert!(deltas.contains(&Delta::Thinking("hmm".into())));
}

#[test]
fn an_openai_chunk_reads_the_other_reasoning_key_too() {
    let chunk = json!({ "choices": [{ "delta": { "reasoning": "hmm" } }] });
    assert_eq!(openai_deltas(&chunk), vec![Delta::Thinking("hmm".into())]);
}

#[test]
fn openai_tool_fragments_keep_their_index() {
    // The fragments of two parallel calls interleave; `index` is the only
    // thing that keeps them apart.
    let first = json!({ "choices": [{ "delta": { "tool_calls": [
        { "index": 0, "id": "c0", "function": { "name": "read_document", "arguments": "" } }
    ] } }] });
    let second = json!({ "choices": [{ "delta": { "tool_calls": [
        { "index": 1, "id": "c1", "function": { "name": "search_document", "arguments": "" } }
    ] } }] });
    let third = json!({ "choices": [{ "delta": { "tool_calls": [
        { "index": 0, "function": { "arguments": "{\"block\":\"k3f9\"}" } }
    ] } }] });

    let mut calls = CallAccumulator::default();
    for chunk in [first, second, third] {
        for delta in openai_deltas(&chunk) {
            calls.push(&delta);
        }
    }

    let StepResult::ToolCalls { turns } = calls.into_step(String::new()) else {
        panic!("expected tool calls");
    };
    assert_eq!(turns.len(), 2);
    assert_eq!(
        turns[0],
        call("c0", "read_document", r#"{"block":"k3f9"}"#)
    );
    assert_eq!(turns[1], call("c1", "search_document", ""));
}

#[test]
fn an_anthropic_tool_use_accumulates_its_partial_json() {
    let start = json!({
        "type": "content_block_start", "index": 0,
        "content_block": { "type": "tool_use", "id": "tu_1", "name": "read_document" }
    });
    let more = json!({
        "type": "content_block_delta", "index": 0,
        "delta": { "type": "input_json_delta", "partial_json": "{\"hea" }
    });
    let rest = json!({
        "type": "content_block_delta", "index": 0,
        "delta": { "type": "input_json_delta", "partial_json": "ding\":\"x\"}" }
    });

    let mut calls = CallAccumulator::default();
    for event in [start, more, rest] {
        for delta in anthropic_deltas(&event) {
            calls.push(&delta);
        }
    }

    let StepResult::ToolCalls { turns } = calls.into_step(String::new()) else {
        panic!("expected tool calls");
    };
    assert_eq!(turns, vec![call("tu_1", "read_document", r#"{"heading":"x"}"#)]);
}

#[test]
fn an_anthropic_text_delta_is_the_reply() {
    let event = json!({
        "type": "content_block_delta", "index": 0,
        "delta": { "type": "text_delta", "text": "done" }
    });
    assert_eq!(anthropic_deltas(&event), vec![Delta::Text("done".into())]);
}

#[test]
fn an_ollama_call_arrives_whole_and_still_assembles() {
    let message = json!({
        "message": {
            "content": "",
            "tool_calls": [{ "function": { "name": "read_document", "arguments": { "heading": "x" } } }]
        }
    });
    let mut calls = CallAccumulator::default();
    for delta in ollama_deltas(&message) {
        calls.push(&delta);
    }
    let StepResult::ToolCalls { turns } = calls.into_step(String::new()) else {
        panic!("expected tool calls");
    };
    // Ollama sends no call id; one is made so the result can be matched back.
    assert_eq!(turns[0].clone(), call("call_0", "read_document", r#"{"heading":"x"}"#));
}

#[test]
fn a_step_with_no_calls_is_done_with_its_text() {
    let mut calls = CallAccumulator::default();
    calls.push(&Delta::Text("hello".into()));
    assert!(calls.is_empty());
    assert_eq!(calls.into_step("hello".into()), StepResult::Done { text: "hello".into() });
}

#[test]
fn the_prose_written_with_calls_rides_along_as_the_reply() {
    let mut calls = CallAccumulator::default();
    calls.push(&Delta::ToolStart { index: 0, id: Some("c1".into()), name: Some("propose_edit".into()) });
    calls.push(&Delta::ToolArgs { index: 0, delta: "{}".into() });

    let StepResult::ToolCalls { turns } = calls.into_step("Tightened it.".into()) else {
        panic!("expected tool calls");
    };
    assert_eq!(turns.len(), 2, "the call and the reply written with it");
    assert_eq!(turns[1], AgentTurn::Assistant { text: "Tightened it.".into() });
}

#[test]
fn server_tools_and_extra_body_are_merged_into_the_openai_body() {
    let server = vec![json!({ "type": "web_search", "max_keyword": 3 })];
    let extra = json!({ "enable_search": true });
    let body = openai_body_with(
        "m",
        &[],
        &[spec("read_document")],
        None,
        &server,
        Some(&extra),
    );
    let tools = body["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 2, "the function tool plus the server tool");
    assert_eq!(tools[1]["type"], "web_search");
    assert_eq!(body["enable_search"], json!(true));
}

#[test]
fn an_empty_tool_list_stays_empty_unless_a_server_tool_is_added() {
    let body = openai_body("m", &[], &[], None);
    assert!(body.get("tools").is_none(), "a strict endpoint rejects tools: []");
    let body = openai_body_with("m", &[], &[], None, &[json!({ "type": "web_search" })], None);
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
}

#[test]
fn openai_annotations_become_citations() {
    let chunk = json!({
        "choices": [{
            "delta": {
                "annotations": [
                    { "url": "https://example.com/a", "title": "A" },
                    { "url": "https://example.com/a", "title": "A again" }
                ]
            }
        }]
    });
    let deltas = openai_deltas(&chunk);
    assert_eq!(deltas.len(), 2, "parsing does not dedupe; the accumulator does");
    assert_eq!(
        deltas[0],
        Delta::Citation {
            url: "https://example.com/a".into(),
            title: "A".into()
        }
    );
}

#[test]
fn citations_are_appended_once_and_only_when_there_is_text() {
    let mut calls = CallAccumulator::default();
    calls.push(&Delta::Citation {
        url: "https://example.com/a#1".into(),
        title: "A".into(),
    });
    calls.push(&Delta::Citation {
        url: "https://example.com/a#2".into(),
        title: "A again".into(),
    });
    let StepResult::Done { text } = calls.into_step("Answer.".into()) else {
        panic!("expected done");
    };
    assert!(text.starts_with("Answer."));
    assert_eq!(text.matches("https://example.com/a").count(), 1);
    assert!(text.contains("Sources:"));

    let mut empty = CallAccumulator::default();
    empty.push(&Delta::Citation {
        url: "https://example.com/a".into(),
        title: "A".into(),
    });
    assert_eq!(empty.into_step(String::new()), StepResult::Done { text: String::new() });
}
