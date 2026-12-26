use super::*;
use futures_util::FutureExt;

#[test]
fn locations_and_catalog() {
    for (places, want) in [
        ("JP KR", "jp"),
        ("HK MO TW", "hk"),
        ("SG MY ID TH VN PH", "sg"),
        ("US CA", "us-west"),
        ("AU GB", ""),
    ] {
        for loc in places.split_whitespace() {
            assert_eq!(region(&format!("colo=YVR\r\nloc={loc}\r\n")), want)
        }
    }
    for trace in [
        "",
        "loc=CA",
        "loc=US\ncolo=LA",
        "loc=CA\ncolo=YYZ",
        "loc=DE\ncolo=LAX",
    ] {
        assert_eq!(region(trace), "")
    }
    let lists = [SNI_SPEED, SNI_US_WEST, SNI_JP, SNI_HK, SNI_SG];
    assert_eq!(lists.map(|a| a.len()), [29, 15, 17, 10, 7]);
    let mut seen = std::collections::HashSet::new();
    for name in lists.into_iter().flatten() {
        assert!(
            seen.insert(name) && !BANNED.is_match(name) && !CDN_NAME.is_match(name),
            "{name}"
        );
    }
}

#[test]
fn exclude_before_connect() {
    assert!(connector().is_ok());
    for domain in [
        "foo.Microsoft.test",
        "Bing.com",
        "x.azureedge.net",
        "x.office365.com",
        "x.windowsupdate.com",
        "foo.CloudFront.net.",
    ] {
        assert!(excluded(domain));
    }
    for d in ["notbing.com", "bing.com.test", "live.org"] {
        assert!(!BANNED.is_match(d))
    }
    for d in [
        "192.0.2.1 foo.example foo.cloudfront.net alias.example\n",
        "a.akamaiedge.net",
        "a.fastly-edge.com.",
        "x.eo.dnse123.com",
        "a.cdn.hstgr.net",
        "x.kunlunabc.com",
        "a.b-cdn.net",
        "a.webaccel.jp",
    ] {
        assert!(CDN_NAME.is_match(d), "{d}")
    }
    for d in ["a.fastly.net.test", "a.eo.dnse.com", "a.fastlynet"] {
        assert!(!CDN_NAME.is_match(d))
    }
    assert!(resolve("invalid\0host").is_err());
}

#[test]
fn provider_headers() {
    let check = |name: &'static str, value: &'static str| {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(name, hyper::header::HeaderValue::from_static(value));
        cdn_headers(&headers)
    };
    for name in [
        "cf-ray",
        "cf-cache-status",
        "x-amz-cf-id",
        "x-amz-cf-pop",
        "x-akamai-x",
        "x-fastly-x",
        "fastly-debug-digest",
        "x-nf-request-id",
        "x-hcdn-x",
        "x-iinfo",
        "eo-ray",
        "x-cdn-request-id",
    ] {
        assert!(check(name, ""), "{name}")
    }
    for prefix in [
        "Cloudflare",
        "AkamaiGHost",
        "CloudFront",
        "Netlify",
        "hcdn",
        "TencentEdgeOne",
        "BunnyCDN",
        "cdnfly",
    ] {
        assert!(check("server", prefix))
    }
    assert!(check("via", "1.1 Amazon CloudFront"));
    assert!(check("x-cache", "Hit from FASTLY"));
    assert!(check("x-cdn", "Imperva"));
    assert!(check("x-served-by", "cache-SEA123-test"));
    for (key, value) in [
        ("via", "1.1 proxy"),
        ("x-cache", "HIT"),
        ("server", "nginx cloudflare"),
        ("x-served-by", "cache-a123-test"),
    ] {
        assert!(!check(key, value))
    }
}

#[test]
fn order_and_limit() {
    let list = rank(
        (0..66)
            .rev()
            .map(|index| Candidate {
                index,
                domain: "a.example",
                group: if index < 29 { "speed" } else { "near" },
                latency_ms: if index == 65 { 0 } else { 1 },
            })
            .collect(),
    );
    assert_eq!(list.len(), 64);
    assert_eq!(list[0].index, 65);
    for (i, c) in list[1..].iter().enumerate() {
        assert_eq!(c.index, i)
    }
    assert_eq!(
        json!(list[1]),
        json!({"domain":"a.example","group":"speed","latencyMs":1})
    );
}

#[tokio::test]
async fn on_demand_coalescing_and_reconnect() {
    let trigger = Trigger::default();
    trigger.request(3);
    trigger.set(true);
    assert!(trigger.wake.notified().now_or_never().is_none());
    trigger.request(3);
    trigger.wake.notified().await;
    trigger.request(3);
    trigger.set(false);
    let attempts = Cell::new(0);
    let mut delivery = std::pin::pin!(trigger.deliver(async || {
        attempts.set(attempts.get() + 1);
        attempts.get() == 2
    }));
    assert!(delivery.as_mut().now_or_never().is_none());
    assert_eq!(attempts.get(), 0);
    trigger.set(true);
    assert!(delivery.as_mut().now_or_never().is_none());
    assert_eq!(attempts.get(), 1);
    trigger.set(false);
    trigger.set(true);
    trigger.request(3);
    assert!(delivery.as_mut().now_or_never().is_some());
    assert_eq!(attempts.get(), 2);
    assert!(trigger.wake.notified().now_or_never().is_none());
    trigger.request(3);
    assert!(trigger.wake.notified().now_or_never().is_none());
    trigger.request(4);
    assert!(trigger.wake.notified().now_or_never().is_some());
}
