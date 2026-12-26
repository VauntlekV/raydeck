use crate::transport::https_get;
use serde_json::Value;
use std::sync::{Arc, OnceLock};
use tokio::time::{Duration, sleep, timeout};

const SOURCES: [&str; 3] = [
    "https://ipwho.is/",
    "https://api.ip.sb/geoip",
    "https://api.country.is/",
];

pub fn start(disable: Option<&str>) -> Arc<OnceLock<String>> {
    let region = Arc::new(OnceLock::new());
    if disable != Some("1") {
        let cache = region.clone();
        tokio::spawn(async move {
            for delay in [0, 10, 60] {
                sleep(Duration::from_secs(delay)).await;
                if let Some(name) = probe(fetch).await {
                    let _ = cache.set(name);
                    break;
                }
            }
        });
    }
    region
}

async fn fetch(url: &str) -> Option<String> {
    let data = timeout(
        Duration::from_secs(5),
        https_get(url, 16 << 10, 0, None, false),
    )
    .await
    .ok()?
    .ok()?;
    parse(&data)
}

async fn probe(fetch: impl AsyncFn(&str) -> Option<String>) -> Option<String> {
    for url in SOURCES {
        if let Some(region) = fetch(url).await {
            return Some(region);
        }
    }
    None
}

fn parse(data: &[u8]) -> Option<String> {
    let body: Value = serde_json::from_slice(data).ok()?;
    if body.get("success").is_some_and(|v| v != true) {
        return None;
    }
    let code = body
        .get("country_code")
        .or_else(|| body.get("country"))?
        .as_str()?;
    if code.len() != 2 || !code.bytes().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let code = code.to_ascii_uppercase();
    let country = match code.as_str() {
        "CN" => "中国",
        "HK" => "中国香港",
        "TW" => "中国台湾",
        "MO" => "中国澳门",
        "JP" => "日本",
        "SG" => "新加坡",
        "US" => "美国",
        "GB" => "英国",
        "DE" => "德国",
        "NL" => "荷兰",
        "KR" => "韩国",
        "FR" => "法国",
        "CA" => "加拿大",
        "AU" => "澳大利亚",
        "RU" => "俄罗斯",
        "TR" => "土耳其",
        "MY" => "马来西亚",
        "TH" => "泰国",
        "VN" => "越南",
        "IN" => "印度",
        "CH" => "瑞士",
        "SE" => "瑞典",
        "FI" => "芬兰",
        "NO" => "挪威",
        "PL" => "波兰",
        "IT" => "意大利",
        "ES" => "西班牙",
        "BR" => "巴西",
        "AE" => "阿联酋",
        _ => &code,
    };
    // Only emit known city labels. Never forward arbitrary text from the IP lookup.
    let city = body["city"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let suffix = match (code.as_str(), city.as_str()) {
        ("JP", "tokyo") => "东京",
        ("JP", "osaka") => "大阪",
        ("US", "los angeles") => "洛杉矶",
        ("US", "san jose") => "圣何塞",
        ("US", "silicon valley") => "硅谷",
        ("US", "seattle") => "西雅图",
        ("US", "new york" | "new york city") => "纽约",
        ("DE", "frankfurt" | "frankfurt am main") => "法兰克福",
        ("GB", "london") => "伦敦",
        ("KR", "seoul") => "首尔",
        ("NL", "amsterdam") => "阿姆斯特丹",
        ("TW", "taipei") => "台北",
        ("FR", "paris") => "巴黎",
        _ => "",
    };
    Some(format!("{country}{suffix}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_without_runtime() {
        assert!(start(Some("1")).get().is_none());
    }

    #[test]
    fn local_labels_only() {
        for (input, expected) in [
            (
                r#"{"success":true,"country_code":"jp","city":"Tokyo","ip":"192.0.2.1"}"#,
                "日本东京",
            ),
            (r#"{"country_code":"US","city":"San Jose"}"#, "美国圣何塞"),
            (r#"{"country_code":"HK","city":"Hong Kong"}"#, "中国香港"),
            (r#"{"country":"sg"}"#, "新加坡"),
            (r#"{"country":"NZ"}"#, "NZ"),
            (r#"{"country_code":"US","city":"192.0.2.1\n"}"#, "美国"),
        ] {
            assert_eq!(parse(input.as_bytes()).as_deref(), Some(expected));
        }
        for bad in [
            "{}",
            "not json",
            r#"{"success":false,"country_code":"JP"}"#,
            r#"{"country":"A\n"}"#,
            r#"{"country":"USA"}"#,
        ] {
            assert_eq!(parse(bad.as_bytes()), None);
        }
        let long = serde_json::json!({"country_code":"JP","city":"x".repeat(100)});
        assert_eq!(parse(long.to_string().as_bytes()).as_deref(), Some("日本"));
    }

    #[tokio::test]
    async fn fallback_stops_at_first_valid_source() {
        let result = probe(async |url| {
            if url == SOURCES[0] {
                return parse(b"{}");
            }
            assert_eq!(url, SOURCES[1]);
            parse(br#"{"country_code":"TW"}"#)
        })
        .await;
        assert_eq!(result.as_deref(), Some("中国台湾"));
        assert_eq!(probe(async |_| None).await, None);
    }
}
