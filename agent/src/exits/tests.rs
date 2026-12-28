use super::*;
use crate::routing;

fn spec(entries: Value) -> Sync {
    serde_json::from_value(json!({"hash":"hash","exits":entries})).unwrap()
}

#[test]
fn multi_ip_and_routing() -> Result<()> {
    let sync = spec(json!([
    {"tag":"ss","protocol":"ss2022","credential":"ss-key","listenIp":"2600::1","listenPort":40001,"ipStrategy":"ipv6_only","outboundIpv6":"2600::1"},
    {"tag":"vl","protocol":"vless","credential":"test-id","listenIp":"2600::2","listenPort":40001,"ipStrategy":"auto","outboundIpv6":"2600::2"},
    {"tag":"so","protocol":"socks","credential":"u:p:w","listenIp":"2600::3","listenPort":40001,"ipStrategy":"ipv6_first","outboundIpv6":"2600::3"},
    {"tag":"dual","protocol":"socks","credential":"u:p","listenPort":40002,"ipStrategy":"ipv6_first","outboundIpv4":"1.1.1.1","outboundIpv6":"2600::4"},
    {"tag":"v4","protocol":"socks","credential":"user:password","listenPort":40003,"ipStrategy":"ipv4_only","outboundIpv4":"8.8.8.8"}
    ]));
    let mut root = json!({"api":{"tag":"rpc"},"inbounds":[{"tag":"rpc"},{"tag":"edge"}],"outbounds":[{"tag":"direct","protocol":"freedom"},{"tag":"block","protocol":"blackhole"}],"routing":{"rules":[{"outboundTag":"rpc"},{"ruleTag":"raydeck:default-block-private","outboundTag":"block"},{"outboundTag":"direct"}]}});
    let (ins, outs, prev) = sync.patch(&mut root, &[], &[], None, None)?;
    assert_eq!(ins.len(), 5);
    assert_eq!(outs.len(), 6);
    assert!(!routing::has_custom(&root)?);
    assert_eq!(root["inbounds"][0]["tag"], "rpc");
    assert_eq!(root["inbounds"][1]["tag"], "edge");
    for i in 2..5 {
        assert_eq!(root["inbounds"][i]["listen"], format!("2600::{}", i - 1));
        assert_eq!(
            root["outbounds"][i]["sendThrough"],
            root["inbounds"][i]["listen"]
        );
        assert_eq!(
            root["outbounds"][i]["settings"]["domainStrategy"],
            "UseIPv6"
        );
    }
    assert_eq!(root["inbounds"][2]["protocol"], "shadowsocks");
    assert_eq!(root["inbounds"][2]["settings"]["network"], "tcp,udp");
    assert_eq!(
        root["inbounds"][3]["settings"]["clients"][0]["id"],
        "test-id"
    );
    assert_eq!(
        root["inbounds"][4]["settings"]["accounts"][0],
        json!({"user":"u","pass":"p:w"})
    );
    assert!(root["inbounds"][5].get("listen").is_none());
    for i in 5..7 {
        assert_eq!(root["inbounds"][i]["settings"]["auth"], "password");
        assert!(root["inbounds"][i]["settings"].get("accounts").is_some())
    }
    assert_eq!(root["outbounds"][5]["sendThrough"], "1.1.1.1");
    assert_eq!(root["outbounds"][6]["sendThrough"], "2600::4");
    assert_eq!(root["outbounds"][7]["sendThrough"], "8.8.8.8");
    assert_eq!(root["routing"]["domainStrategy"], "IPOnDemand");
    let rules = &root["routing"]["rules"];
    assert_eq!(rules[0]["outboundTag"], "rpc");
    assert_eq!(rules[1]["ruleTag"], "raydeck:default-block-private");
    assert_eq!(rules[5]["ip"], json!(["::/0"]));
    assert_eq!(rules[6]["ip"], json!(["0.0.0.0/0"]));
    assert_eq!(rules[7]["outboundTag"], "raydeck-exit-out:dual:v6");
    assert_eq!(rules[9]["outboundTag"], "direct");
    let first = root.clone();
    assert_eq!(prev.as_deref(), Some(""));
    assert_eq!(
        sync.patch(&mut root, &ins, &outs, prev.as_deref(), None)?.2,
        prev
    );
    assert_eq!(root, first);
    let route: routing::Sync = serde_json::from_value(
        json!({"rules":[{"ruleId":"new","outboundTag":"block","port":"25"}]}),
    )?;
    route.patch(&mut root, &outs, None, prev.as_deref())?;
    assert_eq!(root["outbounds"], first["outbounds"]);
    assert_eq!(root["routing"]["rules"][8]["ruleTag"], "raydeck:new");
    assert_eq!(root["routing"]["rules"][1]["ruleTag"], "raydeck-exit:ss");
    assert_eq!(root["routing"]["rules"][9]["outboundTag"], "direct");
    spec(json!([])).patch(&mut root, &ins, &outs, prev.as_deref(), None)?;
    assert_eq!(root["routing"]["domainStrategy"], "IPIfNonMatch");
    for manual in [false, true] {
        let mut config = json!({"routing":{"domainStrategy":"AsIs"}});
        let (ins, outs, prev) = sync.patch(&mut config, &[], &[], None, None)?;
        assert_eq!(prev.as_deref(), Some("AsIs"));
        if manual {
            config["routing"]["domainStrategy"] = json!("IPIfNonMatch");
        }
        assert!(
            spec(json!([]))
                .patch(&mut config, &ins, &outs, prev.as_deref(), None)?
                .2
                .is_none()
        );
        assert_eq!(
            config["routing"]["domainStrategy"],
            if manual { "IPIfNonMatch" } else { "AsIs" }
        );
    }
    assert_eq!(root["inbounds"].as_array().unwrap().len(), 2);
    assert_eq!(root["outbounds"].as_array().unwrap().len(), 2);
    assert_eq!(root["routing"]["rules"].as_array().unwrap().len(), 3);
    Ok(())
}

#[test]
fn invalid_credentials() {
    for credential in [
        "",
        "user",
        ":pass",
        "user:",
        "u:p w",
        "u:p\n",
        "u:\u{2003}",
        "a\0:b",
    ] {
        let x = spec(
            json!([{"tag":"a","protocol":"socks","credential":credential,"listenPort":1080,"ipStrategy":"auto"}]),
        );
        assert!(x.patch(&mut json!({}), &[], &[], None, None).is_err());
    }
}

#[test]
fn both_roles_rule_order() -> Result<()> {
    let routing: routing::Sync = serde_json::from_value(
        json!({"rules":[{"ruleId":"default-outbound","outboundTag":"block","network":"tcp,udp"},{"ruleId":"catchall","outboundTag":"direct","network":"tcp,udp"},{"ruleId":"default-block-bt","outboundTag":"block"}]}),
    )?;
    let exits = spec(
        json!([{"tag":"a","protocol":"vless","credential":"id","listenPort":443,"ipStrategy":"auto","outboundIpv4":"8.8.8.8","outboundIpv6":"2600::1"}]),
    );
    for (first, local) in [(true, true), (false, true), (true, false), (false, false)] {
        let mut root = json!({"routing":{"domainStrategy":"AsIs","rules":[{"outboundTag":"api"}]}});
        if local {
            root["routing"]["rules"] =
                json!([{"outboundTag":"local-a"},{"outboundTag":"api"},{"outboundTag":"local-b"}]);
        }
        let mut route_prev = None;
        if first {
            route_prev = routing.patch(&mut root, &[], None, None)?;
        }
        let (ins, outs, mut exit_prev) =
            exits.patch(&mut root, &[], &[], None, route_prev.as_deref())?;
        if !first {
            route_prev = routing.patch(&mut root, &[], None, exit_prev.as_deref())?;
        }
        assert_eq!(route_prev.as_deref(), Some("AsIs"));
        assert_eq!(exit_prev, route_prev);
        assert_eq!(root["routing"]["domainStrategy"], "IPOnDemand");
        let rules = &root["routing"]["rules"];
        assert_eq!(rules[0]["outboundTag"], "api");
        assert_eq!(rules[1]["ruleTag"], "raydeck:default-block-bt");
        assert_eq!(rules[2]["ip"], json!(["0.0.0.0/0"]));
        assert_eq!(rules[3]["ip"], json!(["::/0"]));
        assert_eq!(rules[4]["ruleTag"], "raydeck-exit:a:fallback");
        assert_eq!(rules[5]["ruleTag"], "raydeck:catchall");
        if local {
            assert_eq!(rules[6]["outboundTag"], "local-a");
            assert_eq!(rules[7]["outboundTag"], "local-b");
        }
        let rules = routing::rows(rules)?;
        assert_eq!(rules.len(), if local { 9 } else { 7 });
        assert_eq!(rules.last().unwrap()["ruleTag"], "raydeck:default-outbound");
        assert_eq!(root["outbounds"][0]["tag"], "direct");
        let applied = root.clone();
        assert_eq!(
            routing.patch(&mut root, &[], route_prev.as_deref(), exit_prev.as_deref())?,
            route_prev
        );
        assert_eq!(root, applied);
        let off = spec(json!([]));
        if !first {
            exit_prev = off
                .patch(
                    &mut root,
                    &ins,
                    &outs,
                    exit_prev.as_deref(),
                    route_prev.as_deref(),
                )?
                .2;
            assert_eq!(exit_prev, None);
            assert_eq!(root["routing"]["domainStrategy"], "IPOnDemand");
        }
        assert_eq!(
            routing::Sync::default().patch(
                &mut root,
                &[],
                route_prev.as_deref(),
                exit_prev.as_deref()
            )?,
            None
        );
        if !first {
            assert_eq!(root["routing"]["domainStrategy"], "AsIs");
            continue;
        }
        assert_eq!(root["routing"]["domainStrategy"], "IPOnDemand");
        let rules = routing::rows(&root["routing"]["rules"])?;
        assert_eq!(rules.len(), if local { 6 } else { 4 });
        assert_eq!(rules[3]["ruleTag"], "raydeck-exit:a:fallback");
        if local {
            assert_eq!(rules[5]["outboundTag"], "local-b");
        }
        let direct = root.clone();
        routing::Sync::default().patch(&mut root, &[], None, exit_prev.as_deref())?;
        assert_eq!(root, direct);
        assert_eq!(
            off.patch(&mut root, &ins, &outs, exit_prev.as_deref(), None)?
                .2,
            None
        );
        assert_eq!(root["routing"]["domainStrategy"], "AsIs");
    }
    Ok(())
}
#[test]
fn strategies() -> Result<()> {
    for (strategy, expected) in [
        ("auto", "AsIs"),
        ("ipv4_first", "UseIPv4v6"),
        ("ipv6_first", "UseIPv6v4"),
        ("ipv4_only", "UseIPv4"),
        ("ipv6_only", "UseIPv6"),
        ("warp", ""),
    ] {
        let mut x = json!({"tag":"a","protocol":"vless","credential":"id","listenPort":80,"ipStrategy":strategy});
        let mut root = json!({"outbounds":[{"tag":"warp"}]});
        spec(json!([x])).patch(&mut root, &[], &[], None, None)?;
        if strategy == "warp" {
            assert_eq!(root["outbounds"].as_array().unwrap().len(), 1);
            assert_eq!(root["routing"]["rules"][0]["outboundTag"], "warp");
            continue;
        }
        assert_eq!(root["outbounds"][1]["settings"]["domainStrategy"], expected);
        x["outboundIpv4"] = json!("1.2.3.4");
        let single = spec(json!([x])).patch(&mut root, &[], &[], None, None);
        assert_eq!(single.is_err(), strategy == "ipv6_only");
        if single.is_ok() {
            assert_eq!(
                root["outbounds"][1]["settings"]["domainStrategy"],
                "UseIPv4"
            );
        }
        x["outboundIpv6"] = json!("2600::1");
        let both = spec(json!([x])).patch(&mut root, &[], &[], None, None);
        assert_eq!(both.is_err(), strategy.ends_with("_only"));
        if both.is_ok() {
            let family = if strategy == "ipv6_first" { "v6" } else { "v4" };
            assert_eq!(
                root["routing"]["rules"][2]["outboundTag"],
                format!("raydeck-exit-out:a:{family}")
            )
        }
    }
    Ok(())
}
