//! 本地诊断：拉某家的模型列表，确认要用的模型名真的存在。
//!
//! 跑：cd src-tauri && YIZI_LIVE_PROVIDERS=deepseek cargo test ai_live_tests::list_models -- --ignored --nocapture

use crate::ai_proxy::list_models_for_test;

#[test]
#[ignore = "实机请求：需要真实 key 与网络"]
fn list_models() {
    let providers: Vec<String> = std::env::var("YIZI_LIVE_PROVIDERS")
        .unwrap_or_else(|_| "deepseek,volcengine,openrouter,mimo,longcat".into())
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();

    for provider in providers {
        match block_on(list_models_for_test(&provider)) {
            Ok(models) => {
                println!("\n=== {provider}：{} 个模型 ===", models.len());
                for model in models.iter().take(30) {
                    println!("  {model}");
                }
                if models.len() > 30 {
                    println!("  …还有 {} 个", models.len() - 30);
                }
            }
            Err(error) => println!("\n=== {provider}：失败 {error} ==="),
        }
    }
}

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(future)
}
