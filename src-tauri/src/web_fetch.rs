//! 抓一个网页，把正文取出来交给模型。
//!
//! 只做「读已知 URL」：发现来源仍由供应商的联网搜索或用户给的链接负责。
//! 因此这里的重点是**安全与可读**，不是爬虫：
//!   - 只允许 http/https，拒绝 localhost、私网、链路本地地址（含 DNS 解析后）；
//!   - 手动跟随重定向，每一跳重新校验，最多 4 跳；
//!   - 15 秒总超时、2 MB 字节上限，不信任 `Content-Length`；
//!   - 只接受文本类 content-type；按 charset 解码（GBK 等页面不花屏）；
//!   - 去掉脚本 / 样式 / 导航，按块取正文，附前 10 个链接供模型继续读。
//!
//! 网页内容在提示词里被标成「不可信数据」：它可能包含针对模型的指令。

use std::collections::HashSet;
use std::net::IpAddr;
use std::time::Duration;

use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use scraper::{Html, Selector};
use serde::Serialize;
use url::Url;

/// 正文字节上限：再大的页面也不是一篇文章，读进来只会挤掉别的内容。
const MAX_BYTES: usize = 2 * 1024 * 1024;
/// 最多跟随几次重定向。
const MAX_REDIRECTS: usize = 4;
/// 一次抓取的总时限。
const TIMEOUT_SECS: u64 = 15;
/// 返回给模型的默认上限（字符）。
const DEFAULT_CHARS: usize = 8_000;
/// 模型可以把上限调高，但不超过这个数。
const MOST_CHARS: usize = 40_000;
/// 附带的链接最多几个。
const MAX_LINKS: usize = 10;

const USER_AGENT: &str = "YiziMarkdown/0.5 (+https://github.com/laoduu/YiziMarkdown)";

/// 一次抓取的结果。字段名按 camelCase 给前端。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedPage {
    pub title: String,
    /// 请求的 URL。
    pub url: String,
    /// 实际取到的 URL（跟随重定向之后）。
    pub final_url: String,
    /// 正文。
    pub text: String,
    /// 页面里的前 10 个链接，供模型决定下一步读哪一页。
    pub links: Vec<Link>,
    /// 正文被截断（字符上限或字节上限）。
    pub truncated: bool,
    pub status: u16,
    pub redirects: usize,
}

#[derive(Serialize)]
pub struct Link {
    pub title: String,
    pub url: String,
}

/// 抓一个网页。所有失败都变成一句能读的英文，交给模型判断下一步。
#[tauri::command]
pub async fn fetch_url(url: String, max_chars: Option<usize>) -> Result<FetchedPage, String> {
    let requested = checked_url(&url)?;
    let mut current = requested.clone();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|error| format!("Could not create an HTTP client: {error}"))?;

    let mut redirects = 0usize;
    let response = loop {
        validate_host(&current).await?;
        let response = client
            .get(current.clone())
            .send()
            .await
            .map_err(|error| format!("Could not fetch {}: {error}", current))?;
        if response.status().is_redirection() {
            if redirects >= MAX_REDIRECTS {
                return Err(format!(
                    "Stopped after {MAX_REDIRECTS} redirects; the page kept pointing elsewhere."
                ));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "The server redirected without a Location header.".to_string())?;
            let next = current
                .join(location)
                .map_err(|_| format!("The redirect target is not a valid URL: {location}"))?;
            current = checked_url(next.as_str())?;
            redirects += 1;
            continue;
        }
        break response;
    };

    let status = response.status();
    if !status.is_success() {
        return Err(format!("The server answered HTTP {status} for {}", current));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let media = content_type
        .as_deref()
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let html = media == "text/html" || media == "application/xhtml+xml";
    let json = media == "application/json" || media.ends_with("+json");
    let texty = html || json || media == "text/plain" || media == "text/markdown";
    if !texty {
        return Err(format!(
            "Not a readable page: content type is {}.",
            if media.is_empty() { "(none)" } else { media.as_str() }
        ));
    }

    let mut bytes: Vec<u8> = Vec::new();
    let mut capped = false;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("The page stopped mid-transfer: {error}"))?;
        let room = MAX_BYTES.saturating_sub(bytes.len());
        if chunk.len() > room {
            bytes.extend_from_slice(&chunk[..room]);
            capped = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
    }

    let decoded = decode_body(&bytes, content_type.as_deref());
    let extracted = if html {
        html_to_text(&decoded, &current)
    } else if json {
        // 模型可能直接读一个 API 地址：美化后当正文，比原样一行好读。
        Extracted {
            title: String::new(),
            text: pretty_json(&decoded),
            links: Vec::new(),
        }
    } else {
        Extracted {
            title: String::new(),
            text: normalize(&decoded),
            links: Vec::new(),
        }
    };

    // 单页应用（Vue/React）只发一个壳，正文由脚本渲染。抓 HTML 看不到，
    // 如实报错并叫模型别再试同一个地址，而不是交一段「请启用 JavaScript」。
    if html && javascript_shell(&decoded, &extracted.text) {
        return Err(
            "This page renders its content with JavaScript, so its HTML has no readable text. \
             Do not retry the same URL: ask the user to paste the text, or give a static/API link."
                .to_string(),
        );
    }

    let most = max_chars
        .unwrap_or(DEFAULT_CHARS)
        .clamp(500, MOST_CHARS);
    let (text, cut) = truncate_chars(&extracted.text, most);

    Ok(FetchedPage {
        title: extracted.title,
        url: requested.to_string(),
        final_url: current.to_string(),
        text,
        links: extracted.links,
        truncated: capped || cut,
        status: status.as_u16(),
        redirects,
    })
}

/// 只看 URL 本身的安全约束：协议、账号信息、主机名。
fn checked_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| format!("Not a valid URL: {raw}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Only http and https can be read; this is {other}."
            ))
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("URLs with a username or password are not fetched.".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "The URL has no host.".to_string())?;
    if forbidden_host(host) {
        return Err(format!(
            "Refusing to fetch a local or private address ({host})."
        ));
    }
    if let Some(ip) = host_ip(host) {
        if forbidden_ip(ip) {
            return Err(format!(
                "Refusing to fetch a local or private address ({host})."
            ));
        }
    }
    Ok(url)
}

/// `Url::host_str()` 给 IPv6 带方括号（`[::1]`），解析前要去掉。
fn host_ip(host: &str) -> Option<IpAddr> {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse()
        .ok()
}

/// DNS 解析后再查一次：域名可以指向 127.0.0.1。
async fn validate_host(url: &Url) -> Result<(), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "The URL has no host.".to_string())?;
    if let Some(ip) = host_ip(host) {
        return if forbidden_ip(ip) {
            Err(format!("Refusing to fetch a private address ({ip})."))
        } else {
            Ok(())
        };
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let addrs = tokio::net::lookup_host((bare, port))
        .await
        .map_err(|error| format!("Could not resolve {host}: {error}"))?
        .collect::<Vec<_>>();
    if addrs.is_empty() {
        return Err(format!("Could not resolve {host}."));
    }
    if addrs.iter().any(|addr| forbidden_ip(addr.ip())) {
        return Err(format!(
            "Refusing to fetch {host}: it resolves to a local or private address."
        ));
    }
    Ok(())
}

/// 明显指向本机 / 内网的主机名。
fn forbidden_host(host: &str) -> bool {
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    name == "localhost"
        || name.ends_with(".localhost")
        || name.ends_with(".local")
        || name.ends_with(".internal")
        || name.ends_with(".home.arpa")
        || name == "metadata.google.internal"
}

/// 不允许访问的 IP 段：环回、私网、链路本地、组播、保留段。
fn forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || octets[0] == 0
                // 100.64.0.0/10：运营商级 NAT
                || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
                // 192.0.0.0/24：协议分配
                || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
                // 198.18.0.0/15：基准测试
                || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
                // 240.0.0.0/4：保留
                || octets[0] >= 240
        }
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // fe80::/10：链路本地
                || (segments[0] & 0xffc0) == 0xfe80
                // fc00::/7：唯一本地
                || (segments[0] & 0xfe00) == 0xfc00
                // IPv4 映射地址（::ffff:127.0.0.1）
                || v6
                    .to_ipv4_mapped()
                    .map(|v4| forbidden_ip(IpAddr::V4(v4)))
                    .unwrap_or(false)
        }
    }
}

/// 从 HTML 里取标题、正文块与前 10 个链接。
struct Extracted {
    title: String,
    text: String,
    links: Vec<Link>,
}

fn html_to_text(html: &str, base: &Url) -> Extracted {
    let cleaned = strip_noise(html);
    let document = Html::parse_document(&cleaned);

    let title = Selector::parse("title")
        .ok()
        .and_then(|selector| document.select(&selector).next())
        .map(|element| normalize(&element.text().collect::<String>()))
        .unwrap_or_default();

    let text = block_text(&document);
    let links = links_of(&document, base);

    Extracted { title, text, links }
}

/// 去掉脚本、样式、导航等与正文无关的整段内容。
///
/// Rust 的 `regex` 不支持反向引用，所以每个标签各编一条，用 `Lazy` 只编一次。
static NOISE: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        "script", "style", "noscript", "iframe", "svg", "form", "nav", "footer", "aside", "header",
    ]
    .iter()
    .filter_map(|tag| Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}\s*>")).ok())
    .collect()
});

fn strip_noise(html: &str) -> String {
    let mut text = html.to_string();
    for pattern in NOISE.iter() {
        text = pattern.replace_all(&text, " ").to_string();
    }
    text
}

/// 按块取正文：段落、列表项、标题、引用、代码、表格单元各算一块。
fn block_text(document: &Html) -> String {
    let Ok(selector) = Selector::parse(
        "p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, figcaption",
    ) else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::new();
    for element in document.select(&selector) {
        let line = normalize(&element.text().collect::<String>());
        if line.is_empty() {
            continue;
        }
        // 内层块（li 里的 p、td 里的 p）不重复收一遍。
        let nested = element
            .ancestors()
            .filter_map(scraper::ElementRef::wrap)
            .any(|ancestor| {
                ancestor.value().name() != element.value().name()
                    && matches!(
                        ancestor.value().name(),
                        "li" | "blockquote" | "td" | "th" | "figcaption"
                    )
            });
        if nested {
            continue;
        }
        parts.push(line);
    }
    if parts.is_empty() {
        if let Ok(selector) = Selector::parse("body") {
            if let Some(body) = document.select(&selector).next() {
                let line = normalize(&body.text().collect::<String>());
                if !line.is_empty() {
                    parts.push(line);
                }
            }
        }
    }
    parts.join("\n\n")
}

/// 页面里的前 10 个 http(s) 链接，相对地址转绝对，去掉重复。
fn links_of(document: &Html, base: &Url) -> Vec<Link> {
    let Ok(selector) = Selector::parse("a[href]") else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut links: Vec<Link> = Vec::new();
    for anchor in document.select(&selector) {
        let href = anchor.value().attr("href").unwrap_or("").trim();
        if href.is_empty() || href.starts_with('#') {
            continue;
        }
        let Ok(url) = base.join(href) else {
            continue;
        };
        if url.scheme() != "http" && url.scheme() != "https" {
            continue;
        }
        if forbidden_host(url.host_str().unwrap_or("")) {
            continue;
        }
        if !seen.insert(url.to_string()) {
            continue;
        }
        let title = normalize(&anchor.text().collect::<String>());
        links.push(Link {
            title: if title.is_empty() {
                url.to_string()
            } else {
                title
            },
            url: url.to_string(),
        });
        if links.len() >= MAX_LINKS {
            break;
        }
    }
    links
}

/// 按 content-type 或页面里的 meta 声明解码；认不出按 UTF-8（坏字节替换）。
fn decode_body(bytes: &[u8], content_type: Option<&str>) -> String {
    let label = content_type
        .and_then(charset_of)
        .map(str::to_string)
        .or_else(|| sniff_charset(bytes));
    let encoding = label
        .as_deref()
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    let (text, _, _) = encoding.decode(bytes);
    text.into_owned()
}

fn charset_of(content_type: &str) -> Option<&str> {
    content_type
        .split(';')
        .map(str::trim)
        .find_map(|part| {
            let (name, value) = part.split_once('=')?;
            if name.trim().eq_ignore_ascii_case("charset") {
                Some(value.trim().trim_matches('"'))
            } else {
                None
            }
        })
}

/// 从 `&lt;meta charset="gbk"&gt;` 里认编码，只看开头 4 KB。
fn sniff_charset(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(4096)];
    let lower = String::from_utf8_lossy(head).to_ascii_lowercase();
    let at = lower.find("charset=")?;
    let rest = &lower[at + "charset=".len()..];
    let value: String = rest
        .trim_start_matches(['"', '\''])
        .chars()
        .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .collect();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

/// 空白压成一个空格并去掉首尾：正文按块拼，块内不需要保留排版。
fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// JSON 美化；解析失败就原样返回（有些接口返回的其实不是 JSON）。
fn pretty_json(text: &str) -> String {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|value| serde_json::to_string_pretty(&value).ok())
        .unwrap_or_else(|| text.to_string())
}

/// 页面是不是「只发了空壳、正文靠 JS 渲染」。
///
/// 判据：可读文本极少（< 200 字符），同时 HTML 里有应用挂载点或
/// 「请启用 JavaScript」。带正文的服务端渲染页即使有 `id="app"`，
/// 文本也会超过阈值，不会误判。
fn javascript_shell(html: &str, text: &str) -> bool {
    if text.chars().count() >= 200 {
        return false;
    }
    let lower = html.to_ascii_lowercase();
    let text_lower = text.to_ascii_lowercase();
    const MARKERS: [&str; 7] = [
        "id=\"app\"",
        "id='app'",
        "id=\"root\"",
        "id='root'",
        "id=\"__next\"",
        "enable javascript",
        "javascript is disabled",
    ];
    MARKERS
        .iter()
        .any(|marker| lower.contains(marker) || text_lower.contains(marker))
        || text_lower.contains("启用javascript")
        || text_lower.contains("启用 javascript")
}

/// 截到 `max` 个字符（不是字节）。
fn truncate_chars(text: &str, max: usize) -> (String, bool) {
    let mut out = String::with_capacity(text.len().min(max * 2));
    let mut count = 0;
    for ch in text.chars() {
        if count >= max {
            return (out, true);
        }
        out.push(ch);
        count += 1;
    }
    (out, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_and_https() {
        assert!(checked_url("file:///etc/passwd").is_err());
        assert!(checked_url("javascript:alert(1)").is_err());
        assert!(checked_url("ftp://example.org/a").is_err());
        assert!(checked_url("https://example.org/a").is_ok());
    }

    #[test]
    fn no_credentials_in_the_url() {
        assert!(checked_url("https://user:pass@example.org/").is_err());
    }

    #[test]
    fn local_hosts_are_refused() {
        assert!(checked_url("http://localhost:8080/").is_err());
        assert!(checked_url("http://foo.localhost/").is_err());
        assert!(checked_url("http://printer.local/").is_err());
        assert!(checked_url("http://127.0.0.1/").is_err());
        assert!(checked_url("http://[::1]/").is_err());
        assert!(checked_url("http://10.0.0.5/").is_err());
        assert!(checked_url("http://192.168.1.1/").is_err());
        assert!(checked_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(checked_url("http://example.org/").is_ok());
    }

    #[test]
    fn private_ranges_are_forbidden() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.0.1",
            "100.64.0.1",
            "169.254.1.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(
                forbidden_ip(ip.parse().expect(ip)),
                "{ip} should be forbidden"
            );
        }
        for ip in ["93.184.216.34", "2606:2800::1"] {
            assert!(!forbidden_ip(ip.parse().expect(ip)), "{ip} should be allowed");
        }
    }

    #[test]
    fn extracts_text_title_and_links() {
        let html = r##"
            <html><head><title>示例 &amp; 页面</title></head>
            <body>
              <nav>导航不要</nav>
              <h1>标题</h1>
              <p>第一段 &amp; 实体。</p>
              <script>alert('不要')</script>
              <style>.x{color:red}</style>
              <ul><li>一项</li><li>二项</li></ul>
              <a href="/rel">相对链接</a>
              <a href="https://example.org/rel">重复链接</a>
              <a href="#top">锚点</a>
              <a href="mailto:a@b.c">邮件</a>
            </body></html>
        "##;
        let base = Url::parse("https://example.org/post").unwrap();
        let extracted = html_to_text(html, &base);

        assert_eq!(extracted.title, "示例 & 页面");
        assert!(extracted.text.contains("第一段 & 实体。"), "{}", extracted.text);
        assert!(extracted.text.contains("一项"));
        assert!(!extracted.text.contains("导航不要"));
        assert!(!extracted.text.contains("alert"));
        assert!(!extracted.text.contains("color:red"));
        assert_eq!(extracted.links.len(), 1, "重复与锚点/邮件都不收");
        assert_eq!(extracted.links[0].url, "https://example.org/rel");
        assert_eq!(extracted.links[0].title, "相对链接");
    }

    #[test]
    fn links_are_capped_at_ten() {
        let mut html = String::from("<html><body>");
        for index in 0..15 {
            html.push_str(&format!(r#"<a href="/p{index}">{index}</a>"#));
        }
        html.push_str("</body></html>");
        let base = Url::parse("https://example.org/").unwrap();
        let extracted = html_to_text(&html, &base);
        assert_eq!(extracted.links.len(), 10);
    }

    #[test]
    fn decodes_charset_from_header_and_meta() {
        // “中文” 的 GBK 编码。
        let bytes = [0xD6, 0xD0, 0xCE, 0xC4];
        assert_eq!(decode_body(&bytes, Some("text/html; charset=gbk")), "中文");

        let mut page = b"<html><head><meta charset=\"gbk\"></head><body>".to_vec();
        page.extend_from_slice(&bytes);
        assert_eq!(sniff_charset(&page).as_deref(), Some("gbk"));
        assert!(decode_body(&page, None).contains("中文"));
    }

    #[test]
    fn truncates_by_characters_not_bytes() {
        let (text, cut) = truncate_chars("一二三四五", 3);
        assert_eq!(text, "一二三");
        assert!(cut);

        let (text, cut) = truncate_chars("一二三", 3);
        assert_eq!(text, "一二三");
        assert!(!cut);
    }

    #[test]
    fn javascript_shell_is_detected_but_real_text_is_not() {
        let shell = r#"<div id="app"></div><noscript>请启用JavaScript</noscript><script src="/a.js"></script>"#;
        assert!(javascript_shell(shell, "请启用JavaScript"));
        assert!(!javascript_shell(shell, &"正".repeat(300)));
        assert!(!javascript_shell("<p>一段真正的正文</p>", "一段真正的正文"));
    }

    #[test]
    fn json_pages_are_pretty_printed() {
        assert!(pretty_json(r#"{"a":1}"#).contains("\"a\": 1"));
        assert_eq!(pretty_json("not json"), "not json");
    }
}
