//! 一次性小工具：把钥匙串里各 provider 的 key 前缀与长度打出来，
//! 用来判断某个 provider 槽位里存的到底是谁的 key。不打印完整值。
//!
//! 跑：cd src-tauri && cargo test ai_live_tests::key_slots -- --ignored --nocapture

use crate::ai_keystore;

#[test]
#[ignore = "本地诊断：读钥匙串"]
fn key_slots() {
    for provider in [
        "openai",
        "anthropic",
        "deepseek",
        "volcengine",
        "openrouter",
        "mimo",
        "longcat",
        "custom",
        "siliconflow",
        "glm",
        "qwen",
        "kimi",
    ] {
        match ai_keystore::read_key(provider) {
            Ok(key) => {
                let head: String = key.chars().take(12).collect();
                println!("{provider:14} 长度={:3} 前缀={head}…", key.chars().count());
            }
            Err(_) => println!("{provider:14} 未设置"),
        }
    }
}
