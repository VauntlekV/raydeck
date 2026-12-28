use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};
use tokio::{net::TcpStream, time::timeout};

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Sync {
    pub hash: String,
    outbounds: Option<Vec<Outbound>>,
    rules: Option<Vec<Value>>,
}
#[derive(Deserialize)]
struct Outbound {
    tag: String,
    protocol: String,
    raw: Value,
}
pub(crate) fn custom_tag(tag: &str) -> bool {
    !matches!(tag, "direct" | "block" | "api")
        && tag.len() <= 48
        && tag
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
fn flatten(v: &mut Value) {
    let key = match v["protocol"].as_str() {
        Some("vless") => "vnext",
        Some("socks" | "http" | "trojan" | "shadowsocks") => "servers",
        _ => return,
    };
    let Some(settings) = v["settings"].as_object().filter(|s| s.len() == 1) else {
        return;
    };
    let Some(peers) = settings
        .get(key)
        .and_then(Value::as_array)
        .filter(|p| p.len() == 1)
    else {
        return;
    };
    let mut peer = peers[0].clone();
    if peer["address"].is_null() || peer["port"].is_null() {
        return;
    }
    if let Some(users) = peer.get("users") {
        let Some(user) = users
            .as_array()
            .filter(|u| u.len() == 1)
            .and_then(|u| u[0].as_object())
        else {
            return;
        };
        if user.keys().any(|k| peer.get(k).is_some()) {
            return;
        }
        let user = user.clone();
        let p = peer.as_object_mut().unwrap();
        p.remove("users");
        p.extend(user);
    }
    v["settings"] = peer;
}
pub(crate) fn rows(v: &Value) -> Result<&[Value]> {
    if v.is_null() {
        return Ok(&[]);
    }
    let rows = v.as_array().context("array required")?;
    ensure!(rows.iter().all(Value::is_object));
    Ok(rows)
}
pub(crate) fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub(crate) fn order_rules(rules: &mut [Value], api: &str) {
    rules.sort_by_key(|r| {
        let tag = string(&r["ruleTag"]);
        if r["outboundTag"] == "api" || !api.is_empty() && r["outboundTag"] == api {
            0
        } else if tag.starts_with("raydeck:default-block-") {
            1
        } else if tag.starts_with("raydeck-exit:") {
            2
        } else if tag == "raydeck:default-outbound" {
            5
        } else if tag.starts_with("raydeck:") {
            3
        } else {
            4
        }
    });
}
// Only forward fields shared by RoutingRuleSpec and ActiveRuleReport.
fn rule_fields(v: &Value, report: bool) -> Result<Value> {
    let mut out = json!({"outboundTag":string(&v["outboundTag"])});
    for k in ["domain", "ip", "protocol", "inboundTag", "user"] {
        if v[k].is_null() {
            continue;
        }
        if report && v[k].is_string() {
            out[k] = json!([v[k]]);
            continue;
        }
        let list = v[k].as_array().context("invalid rule list")?;
        ensure!(list.iter().all(Value::is_string));
        if !list.is_empty() {
            out[k] = v[k].clone()
        }
    }
    for k in ["port", "network", "outboundTag", "ruleTag"] {
        if v[k].is_null() || (!report && k == "ruleTag") {
            continue;
        }
        let s = match (report, k, &v[k]) {
            (true, "port", Value::Number(n)) => n.to_string(),
            (true, "network", Value::Array(a)) => {
                a.iter().map(string).collect::<Vec<_>>().join(",")
            }
            (_, _, Value::String(s)) => s.clone(),
            _ => anyhow::bail!("invalid rule value"),
        };
        if !s.is_empty() {
            out[k] = json!(s)
        }
    }
    Ok(out)
}
pub(crate) fn domain_strategy(
    routing: &mut Value,
    needed: bool,
    own_prev: Option<&str>,
    other_prev: Option<&str>,
) -> Option<String> {
    let current = string(&routing["domainStrategy"]);
    if needed {
        let original = own_prev.or(other_prev).unwrap_or(current).to_owned();
        routing["domainStrategy"] = json!("IPOnDemand");
        return Some(original);
    }
    if other_prev.is_none() {
        if current == "IPOnDemand"
            && let Some(original) = own_prev
        {
            routing["domainStrategy"] = json!(if original.is_empty() {
                "IPIfNonMatch"
            } else {
                original
            });
        } else if current.is_empty() {
            routing["domainStrategy"] = json!("IPIfNonMatch");
        }
    }
    None
}

impl Sync {
    pub fn tags(&self) -> Vec<&str> {
        self.outbounds
            .iter()
            .flatten()
            .map(|o| o.tag.as_str())
            .collect()
    }
    pub fn patch(
        &self,
        root: &mut Value,
        previous: &[String],
        own_prev: Option<&str>,
        other_prev: Option<&str>,
    ) -> Result<Option<String>> {
        ensure!(root.is_object());
        let mut custom = HashMap::new();
        for o in self.outbounds.iter().flatten() {
            let mut v = o.raw.clone();
            ensure!(
                custom_tag(&o.tag)
                    && v["tag"] == o.tag
                    && !o.protocol.is_empty()
                    && v["protocol"] == o.protocol
            );
            flatten(&mut v);
            ensure!(custom.insert(o.tag.as_str(), v).is_none());
        }
        let mut out = vec![
            json!({"tag":"direct","protocol":"freedom"}),
            json!({"tag":"block","protocol":"blackhole"}),
        ];
        for v in rows(&root["outbounds"])? {
            let tag = string(&v["tag"]);
            match tag {
                "direct" | "block" => {
                    let index = usize::from(tag == "block");
                    ensure!(v["protocol"] == out[index]["protocol"]);
                    out[index] = v.clone();
                }
                _ if tag.starts_with("raydeck-exit-out:") => out.push(v.clone()),
                _ if previous.iter().any(|s| s == tag) => (),
                _ => {
                    if let Some(next) = custom.get(tag) {
                        ensure!(next == v, "local outbound collision");
                    } else {
                        out.push(v.clone());
                    }
                }
            }
        }
        for tag in self.tags() {
            out.push(custom[tag].clone())
        }
        ensure!(root["policy"].is_null() || root["policy"].is_object());
        let system = &mut root["policy"]["system"];
        ensure!(system.is_null() || system.is_object());
        system["statsOutboundUplink"] = json!(true);
        system["statsOutboundDownlink"] = json!(true);
        root["outbounds"] = Value::Array(out);
        let api = string(&root["api"]["tag"]).to_owned();
        let is_api = |v: &Value| v == "api" || !api.is_empty() && *v == api;
        let routing = &mut root["routing"];
        ensure!(routing.is_null() || routing.is_object());
        let fallback = self
            .rules
            .iter()
            .flatten()
            .any(|r| r["ruleId"] == "default-outbound");
        let previous = domain_strategy(routing, fallback, own_prev, other_prev);
        let mut rules: Vec<_> = rows(&routing["rules"])?
            .iter()
            .filter(|r| is_api(&r["outboundTag"]) || !string(&r["ruleTag"]).starts_with("raydeck:"))
            .cloned()
            .collect();
        let mut sniff = false;
        for r in self.rules.iter().flatten() {
            let tag = string(&r["outboundTag"]);
            ensure!(matches!(tag, "direct" | "block") || custom.contains_key(tag));
            let mut v = rule_fields(r, false)?;
            sniff |= v.get("protocol").is_some();
            let id = format!("raydeck:{}", string(&r["ruleId"]));
            v["type"] = json!("field");
            v["ruleTag"] = json!(id);
            if id == "raydeck:default-block-private"
                && v.get("domain").is_some()
                && v.get("ip").is_some()
            {
                let mut names = v.clone();
                names["ruleTag"] = json!(format!("{id}:domain"));
                names.as_object_mut().unwrap().remove("ip");
                v.as_object_mut().unwrap().remove("domain");
                rules.push(names);
            }
            rules.push(v);
        }
        order_rules(&mut rules, &api);
        routing["rules"] = Value::Array(rules);
        if sniff && let Some(entries) = root.get_mut("inbounds").and_then(Value::as_array_mut) {
            for v in entries {
                ensure!(v.is_object());
                if v.get("sniffing").is_none() && !is_api(&v["tag"]) {
                    v["sniffing"] = json!({"enabled":true,"destOverride":["http","tls","quic"],"routeOnly":true});
                }
            }
        }
        Ok(previous)
    }
}
fn destination(v: &Value) -> (&str, i64) {
    let mut s = &v["settings"];
    for k in ["vnext", "servers", "peers"] {
        if let Some(first) = s[k].get(0) {
            s = first;
            break;
        }
    }
    if let Some(endpoint) = s["endpoint"].as_str() {
        if let Some((host, p)) = endpoint.rsplit_once(':')
            && (!host.contains(':') || host.starts_with('[') && host.ends_with(']'))
        {
            return (host.trim_matches(['[', ']']), p.parse().unwrap_or_default());
        }
        return ("", 0);
    }
    (
        string(&s["address"]),
        s["port"]
            .as_i64()
            .or_else(|| string(&s["port"]).parse().ok())
            .unwrap_or_default(),
    )
}
pub fn has_custom(root: &Value) -> Result<bool> {
    Ok(rows(&root["outbounds"])?.iter().any(|v| {
        !string(&v["tag"]).starts_with("raydeck-exit-out:")
            && !matches!(string(&v["tag"]), "" | "direct" | "block" | "api")
    }))
}

#[derive(Default)]
struct History {
    address: String,
    port: i64,
    results: VecDeque<bool>,
    baseline: Option<(String, i64, i64, i64)>,
}

#[derive(Default)]
pub struct OutboundTelemetry(HashMap<String, History>);

impl OutboundTelemetry {
    fn update(&mut self, probes: &mut [Value], counters: Option<&crate::xray::OutboundCounters>) {
        let mut previous = std::mem::take(&mut self.0);
        for p in probes {
            let tag = string(&p["tag"]).to_owned();
            let address = string(&p["address"]);
            let port = p["port"].as_i64().unwrap_or_default();
            let mut h = previous
                .remove(&tag)
                .filter(|h| h.address == address && h.port == port)
                .unwrap_or_else(|| History {
                    address: address.into(),
                    port,
                    ..Default::default()
                });
            if tcp_target(&tag, string(&p["protocol"]), address, port) {
                if h.results.len() == 20 {
                    h.results.pop_front();
                }
                h.results.push_back(p["reachable"] == true);
                let failures = h.results.iter().filter(|ok| !**ok).count();
                p["samples"] = json!(h.results.len());
                p["loss"] =
                    json!((failures as f64 * 1000.0 / h.results.len() as f64).round() / 10.0);
            } else {
                h.results.clear();
            }
            if let Some(c) = counters
                && let Some(&(up, down)) = c.bytes.get(&tag)
            {
                if let Some((epoch, at, u, d)) = h.baseline
                    && epoch == c.epoch
                    && c.at > at
                    && up >= u
                    && down >= d
                {
                    let rate = |bytes: i64| {
                        (i128::from(bytes) * 1000 / i128::from(c.at - at)).min(i128::from(i64::MAX))
                            as i64
                    };
                    p["txBps"] = json!(rate(up - u));
                    p["rxBps"] = json!(rate(down - d));
                }
                h.baseline = Some((c.epoch.clone(), c.at, up, down));
            } else {
                h.baseline = None;
            }
            self.0.insert(tag, h);
        }
    }
}

fn builtin(tag: &str, protocol: &str) -> bool {
    matches!(tag, "direct" | "block" | "api") || matches!(protocol, "freedom" | "blackhole" | "api")
}

fn tcp_target(tag: &str, protocol: &str, address: &str, port: i64) -> bool {
    !builtin(tag, protocol)
        && protocol != "wireguard"
        && !address.is_empty()
        && (1..=65535).contains(&port)
}

async fn probe(v: &Value) -> Value {
    let tag = string(&v["tag"]);
    let protocol = string(&v["protocol"]);
    let (address, port) = destination(v);
    let mut p = json!({"tag":tag,"protocol":protocol,"checkedAt":crate::now(),"reachable":false,"latencyMs":-1});
    if !address.is_empty() {
        p["address"] = json!(address)
    }
    if port != 0 {
        p["port"] = json!(port)
    }
    if builtin(tag, protocol) {
        p["reachable"] = json!(true);
        p["latencyMs"] = json!(0);
    } else if protocol == "wireguard" {
        p["error"] = json!("UDP only");
    } else if !tcp_target(tag, protocol, address, port) {
        p["error"] = json!("no TCP endpoint");
    } else {
        let start = Instant::now();
        match timeout(
            Duration::from_secs(3),
            TcpStream::connect((address, port as u16)),
        )
        .await
        {
            Ok(Ok(_)) => {
                p["reachable"] = json!(true);
                p["latencyMs"] = json!(start.elapsed().as_millis() as i64);
            }
            Ok(Err(e)) => p["error"] = json!(e.to_string()),
            Err(_) => p["error"] = json!("i/o timeout"),
        }
    }
    p
}
pub async fn inspect(
    root: &Value,
    hash: &str,
    telemetry: Option<&mut OutboundTelemetry>,
    counters: Option<&crate::xray::OutboundCounters>,
) -> Result<Value> {
    let at = crate::now();
    ensure!(root.is_object() && (root["routing"].is_null() || root["routing"].is_object()));
    let mut rules = vec![];
    for (i, r) in rows(&root["routing"]["rules"])?.iter().enumerate() {
        let mut active = rule_fields(r, true)?;
        active["index"] = json!(i + 1);
        rules.push(active);
    }
    let mut out = futures_util::future::join_all(rows(&root["outbounds"])?.iter().map(probe)).await;
    if let Some(telemetry) = telemetry {
        telemetry.update(&mut out, counters);
    }
    Ok(json!({"reportedAt":at,"appliedHash":hash,"outbounds":out,"rules":rules}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_and_periodic_targets() -> Result<()> {
        let mut root = json!({"policy":{"levels":{"0":{"statsUserUplink":true}},"system":{"statsOutboundUplink":false,"statsInboundDownlink":true}},"outbounds":[{"tag":"api"}]});
        Sync::default().patch(&mut root, &[], None, None)?;
        assert_eq!(
            root["policy"],
            json!({"levels":{"0":{"statsUserUplink":true}},"system":{"statsOutboundUplink":true,"statsOutboundDownlink":true,"statsInboundDownlink":true}})
        );
        assert!(!has_custom(&root)?);
        assert!(!has_custom(&json!({}))?);
        assert!(has_custom(
            &json!({"outbounds":[{"tag":"custom","protocol":"wireguard"}]})
        )?);
        for mut invalid in [json!({"policy":1}), json!({"policy":{"system":[]}})] {
            assert!(
                Sync::default()
                    .patch(&mut invalid, &[], None, None)
                    .is_err()
            );
        }
        Ok(())
    }

    #[test]
    fn sliding_loss_follows_target() {
        let mut state = OutboundTelemetry::default();
        let sample = |s: &mut OutboundTelemetry, host: &str, port: i64, ok: bool| {
            let mut p =
                json!({"tag":"a","address":host,"port":port,"protocol":"socks","reachable":ok});
            s.update(std::slice::from_mut(&mut p), None);
            p
        };
        for i in 0..=20 {
            let p = sample(&mut state, "host", 80, i != 0);
            assert_eq!(p["samples"], (i + 1).min(20));
            match i {
                0 => assert_eq!(p["loss"], 100.0),
                2 => assert_eq!(p["loss"], 33.3),
                19 => assert_eq!(p["loss"], 5.0),
                20 => assert_eq!(p["loss"], 0.0),
                _ => (),
            }
        }
        assert_eq!(sample(&mut state, "other", 80, false)["samples"], 1);
        assert_eq!(sample(&mut state, "other", 81, true)["loss"], 0.0);
        state.update(&mut [], None);
        assert_eq!(sample(&mut state, "other", 81, false)["samples"], 1);
        let mut unsupported = [
            json!({"tag":"direct","address":"host","port":80}),
            json!({"tag":"block"}),
            json!({"tag":"api"}),
            json!({"tag":"a","protocol":"wireguard","address":"other","port":81}),
            json!({"tag":"b","protocol":"socks"}),
        ];
        state.update(&mut unsupported, None);
        for p in unsupported {
            assert!(p.get("samples").is_none() && p.get("loss").is_none());
        }
    }

    #[test]
    fn rates_require_consecutive_stable_counters() {
        let mut state = OutboundTelemetry::default();
        let mut sample = |epoch: &str, at, up, down, host: &str| {
            let counters = crate::xray::OutboundCounters {
                epoch: epoch.into(),
                at,
                bytes: HashMap::from([("a".into(), (up, down))]),
            };
            let mut p = json!({"tag":"a","address":host,"port":80});
            state.update(
                std::slice::from_mut(&mut p),
                (!epoch.is_empty()).then_some(&counters),
            );
            (p["txBps"].as_i64(), p["rxBps"].as_i64())
        };
        let missing = (None, None);
        assert_eq!(sample("a", 100, 10, 20, "h"), missing);
        assert_eq!(sample("a", 1600, 26, 50, "h"), (Some(10), Some(20)));
        assert_eq!(sample("a", 2600, 26, 50, "h"), (Some(0), Some(0)));
        assert_eq!(sample("b", 3600, 100, 200, "h"), missing);
        assert_eq!(sample("b", 4600, 99, 201, "h"), missing);
        assert_eq!(sample("b", 5600, 100, 0, "h"), missing);
        assert_eq!(sample("b", 5600, 110, 20, "h"), missing);
        assert_eq!(sample("b", 6600, 111, 22, "h"), (Some(1), Some(2)));
        assert_eq!(sample("b", 7600, 120, 30, "other"), missing);
        assert_eq!(sample("", 8600, 0, 0, "other"), missing);
        assert_eq!(sample("b", 9600, 200, 40, "other"), missing);
    }

    #[test]
    fn legacy() {
        for proto in ["vless", "http", "trojan", "shadowsocks", "socks"] {
            let key = if proto == "vless" { "vnext" } else { "servers" };
            let peer = json!({"address":"127.0.0.1","port":80,"users":[{"id":"fixture"}]});
            let mut v = json!({"protocol":proto,"settings":{(key):[peer]}});
            flatten(&mut v);
            assert_eq!(v["settings"]["id"], "fixture");
            for settings in [
                json!({(key):[peer,peer]}),
                json!({(key):[peer],"extra":true}),
                json!({(key):[{"address":"a","port":1,"users":[{"port":2}]}]}),
            ] {
                let mut v = json!({"protocol":proto,"settings":settings});
                flatten(&mut v);
                assert_eq!(v["settings"], settings);
            }
        }
        for tag in ["api", "block", "direct", "_bad", "a b", "", &"x".repeat(49)] {
            assert!(!custom_tag(tag))
        }
    }
    #[test]
    fn default_outbound_strategy() -> Result<()> {
        let fallback: Sync = serde_json::from_value(
            json!({"rules":[{"ruleId":"default-outbound","outboundTag":"block","network":"tcp,udp"}]}),
        )?;
        for original in ["IPIfNonMatch", "AsIs", ""] {
            let mut root = json!({"routing":{"domainStrategy":original}});
            let prev = fallback.patch(&mut root, &[], None, None)?;
            assert_eq!(prev.as_deref(), Some(original));
            assert_eq!(root["routing"]["domainStrategy"], "IPOnDemand");
            assert_eq!(fallback.patch(&mut root, &[], prev.as_deref(), None)?, prev);
            assert_eq!(
                Sync::default().patch(&mut root, &[], prev.as_deref(), None)?,
                None
            );
            assert_eq!(
                root["routing"]["domainStrategy"],
                if original.is_empty() {
                    "IPIfNonMatch"
                } else {
                    original
                }
            );
        }
        let mut root = json!({});
        let prev = fallback.patch(&mut root, &[], None, None)?;
        root["routing"]["domainStrategy"] = json!("AsIs");
        Sync::default().patch(&mut root, &[], prev.as_deref(), None)?;
        assert_eq!(root["routing"]["domainStrategy"], "AsIs");
        Ok(())
    }

    #[test]
    fn default_outbound_last() -> Result<()> {
        let fallback: Sync = serde_json::from_value(
            json!({"rules":[{"ruleId":"default-outbound","outboundTag":"block","network":"tcp,udp"},{"ruleId":"a","outboundTag":"direct"}]}),
        )?;
        for local in [json!([]), json!([{"outboundTag":"local"}])] {
            let mut root = json!({"routing":{"rules":local}});
            fallback.patch(&mut root, &[], None, None)?;
            let first = root.clone();
            fallback.patch(&mut root, &[], None, None)?;
            assert_eq!(root, first);
            assert_eq!(root["outbounds"][0]["tag"], "direct");
            let rules = rows(&root["routing"]["rules"])?;
            assert_eq!(rules[0]["ruleTag"], "raydeck:a");
            assert_eq!(&rules[1..rules.len() - 1], rows(&local)?);
            assert_eq!(rules.last().unwrap()["ruleTag"], "raydeck:default-outbound");
            Sync::default().patch(&mut root, &[], None, None)?;
            assert_eq!(root["routing"]["rules"], local);
            let direct = root.clone();
            Sync::default().patch(&mut root, &[], None, None)?;
            assert_eq!(root, direct);
        }
        Ok(())
    }

    #[tokio::test]
    async fn ordered_rules() -> Result<()> {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let mut root = json!({"api":{"tag":"rpc"},"inbounds":[{"tag":"rpc"},{"tag":"in"},{"tag":"off","sniffing":{"enabled":false}}],"outbounds":[{"tag":"local","protocol":"freedom"},{"tag":"direct","protocol":"freedom","settings":{"domainStrategy":"UseIP"}}],"routing":{"rules":[{"outboundTag":"local","port":80,"network":["tcp","udp"],"domain":"fixture"},{"ruleTag":"raydeck:old"},{"outboundTag":"local"},{"outboundTag":"rpc"}]}});
        let spec: Sync = serde_json::from_value(
            json!({"outbounds":[{"tag":"proxy","protocol":"socks","raw":{"tag":"proxy","protocol":"socks","settings":{"servers":[{"address":"127.0.0.1","port":l.local_addr()?.port()}]}}}],"rules":[{"ruleId":"default-block-private","outboundTag":"block","ip":["geoip:private"],"domain":["localhost"]},{"ruleId":"a","name":"hidden","outboundTag":"proxy","protocol":["tls"]}]}),
        )?;
        spec.patch(&mut root, &[], None, None)?;
        let first = root.clone();
        spec.patch(&mut root, &[], None, None)?;
        assert_eq!(root, first);
        spec.patch(&mut root, &["proxy".into()], None, None)?;
        assert_eq!(root, first);
        assert_eq!(root["outbounds"][0]["settings"]["domainStrategy"], "UseIP");
        assert!(root["inbounds"][0].get("sniffing").is_none());
        assert_eq!(root["inbounds"][1]["sniffing"]["routeOnly"], true);
        assert_eq!(root["inbounds"][2]["sniffing"]["enabled"], false);
        let cfg = serde_json::from_value(json!({"port":0,"inbounds":[]}))?;
        let counters = crate::xray::Runtime::outbound_counters(&cfg).await.ok();
        assert!(counters.is_none());
        let report = inspect(
            &root,
            "hash",
            Some(&mut OutboundTelemetry::default()),
            counters.as_ref(),
        )
        .await?;
        let legacy = inspect(&root, "hash", None, None).await?;
        assert!(legacy["outbounds"][3].get("samples").is_none());
        assert!(legacy["outbounds"][3].get("loss").is_none());
        assert!(report["outbounds"][3].get("txBps").is_none());
        assert!(report["outbounds"][3].get("rxBps").is_none());
        assert_eq!(report["outbounds"][3]["samples"], 1);
        assert_eq!(report["outbounds"][3]["loss"], 0.0);
        assert!(report["outbounds"][0].get("samples").is_none());
        let r = &report["rules"];
        assert_eq!(r[0]["outboundTag"], "rpc");
        assert_eq!(r[1]["ruleTag"], "raydeck:default-block-private:domain");
        assert!(r[1].get("ip").is_none());
        assert!(r[2].get("domain").is_none());
        assert_eq!(r[3]["ruleTag"], "raydeck:a");
        assert_eq!(r[4]["network"], "tcp,udp");
        assert_eq!(r[4]["port"], "80");
        assert_eq!(r[4]["domain"], json!(["fixture"]));
        assert_eq!(r[5]["outboundTag"], "local");
        assert_eq!(r[5]["index"], 6);
        assert_eq!(report["outbounds"][3]["reachable"], true);
        assert_eq!(report["outbounds"][1]["latencyMs"], 0);
        root["outbounds"][3]["settings"]["port"] = json!(1);
        assert!(spec.patch(&mut root, &[], None, None).is_err());
        Sync::default().patch(&mut root, &["proxy".into()], None, None)?;
        assert_eq!(root["outbounds"].as_array().unwrap().len(), 3);
        assert_eq!(root["routing"]["rules"].as_array().unwrap().len(), 3);
        spec.patch(&mut root, &[], None, None)?;
        assert_eq!(
            root["routing"]["rules"][1]["ruleTag"],
            "raydeck:default-block-private:domain"
        );
        assert_eq!(
            probe(&json!({"protocol":"wireguard"})).await["error"],
            "UDP only"
        );
        assert_eq!(
            probe(&json!({"protocol":"socks"})).await["error"],
            "no TCP endpoint"
        );
        Ok(())
    }
}

#[test]
fn rejects_invalid_routing_and_preserves_local_values() {
    let invalid = [
        json!({"outbounds":[{"tag":"api","protocol":"socks","raw":{"tag":"api","protocol":"socks"}}]}),
        json!({"outbounds":[{"tag":"proxy","protocol":"socks","raw":{"tag":"different","protocol":"socks"}}]}),
        json!({"rules":[{"outboundTag":"unmanaged"}]}),
    ];
    for v in invalid {
        let spec: Sync = serde_json::from_value(v).unwrap();
        assert!(spec.patch(&mut json!({}), &[], None, None).is_err());
    }
    for mut root in [
        json!({"outbounds":[{"tag":"direct","protocol":"blackhole"}]}),
        json!({"routing":{"rules":{}}}),
        json!({"outbounds":[1]}),
        json!(null),
    ] {
        assert!(Sync::default().patch(&mut root, &[], None, None).is_err());
    }
    let mut root: Value = serde_json::from_str(
        r#"{"routing":{"domainStrategy":"AsIs"},"local":12345678901234567890123456789}"#,
    )
    .unwrap();
    Sync::default().patch(&mut root, &[], None, None).unwrap();
    assert_eq!(root["routing"]["domainStrategy"], "AsIs");
    assert_eq!(root["local"].to_string(), "12345678901234567890123456789");
}
