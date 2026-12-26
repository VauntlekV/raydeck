use crate::routing::{custom_tag, rows, string};
#[cfg(test)]
mod tests;
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Deserialize)]
pub struct Sync {
    pub hash: String,
    exits: Vec<Exit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Exit {
    tag: String,
    protocol: String,
    listen_port: u16,
    listen_ip: Option<IpAddr>,
    credential: String,
    ip_strategy: String,
    outbound_ipv4: Option<Ipv4Addr>,
    outbound_ipv6: Option<Ipv6Addr>,
}

impl Exit {
    fn inbound(&self, tag: &str) -> Result<Value> {
        ensure!(
            !self.credential.is_empty()
                && !self
                    .credential
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control()),
            "invalid exit credential"
        );
        let (proto, settings) = match self.protocol.as_str() {
            "ss2022" => (
                "shadowsocks",
                json!({"method":"2022-blake3-aes-256-gcm","password":self.credential,"network":"tcp,udp"}),
            ),
            "vless" => (
                "vless",
                json!({"clients":[{"id":self.credential}],"decryption":"none"}),
            ),
            "socks" => (
                "socks",
                match self.credential.split_once(':') {
                    Some((user, pass)) if !user.is_empty() && !pass.is_empty() => {
                        json!({"auth":"password","accounts":[{"user":user,"pass":pass}],"udp":true})
                    }
                    _ => bail!("invalid SOCKS credential"),
                },
            ),
            _ => bail!("invalid exit protocol"),
        };
        let mut v = json!({"tag":tag,"port":self.listen_port,"protocol":proto,"settings":settings});
        if let Some(ip) = self.listen_ip {
            v["listen"] = json!(ip)
        }
        Ok(v)
    }
}

impl Sync {
    pub fn patch(
        &self,
        root: &mut Value,
        prev_inbounds: &[String],
        prev_outbounds: &[String],
        prev_domain_strategy: Option<&str>,
    ) -> Result<(Vec<String>, Vec<String>, Option<String>)> {
        ensure!(root.is_object() && (root["routing"].is_null() || root["routing"].is_object()));
        let mut ins = rows(&root["inbounds"])?.to_vec();
        let mut outs = rows(&root["outbounds"])?.to_vec();
        for (items, prefix, previous) in [
            (&mut ins, "raydeck-exit-in:", prev_inbounds),
            (&mut outs, "raydeck-exit-out:", prev_outbounds),
        ] {
            items.retain(|v| {
                let tag = string(&v["tag"]);
                !tag.starts_with(prefix)
                    || (!previous.iter().any(|t| t == tag)
                        && !self.exits.iter().any(|x| {
                            tag.strip_prefix(prefix).and_then(|s| s.split(':').next())
                                == Some(&x.tag)
                        }))
            });
        }
        let mut rules: Vec<_> = rows(&root["routing"]["rules"])?
            .iter()
            .filter(|r| !string(&r["ruleTag"]).starts_with("raydeck-exit:"))
            .cloned()
            .collect();
        let (mut itags, mut otags) = (vec![], vec![]);
        let mut dual = false;
        for x in &self.exits {
            let tag = &x.tag;
            let input = format!("raydeck-exit-in:{tag}");
            ensure!(custom_tag(tag) && x.listen_port > 0 && !itags.contains(&input));
            ins.push(x.inbound(&input)?);
            itags.push(input.clone());
            let mut rule = |suffix: &str, target: &str, ip: Option<&str>| {
                let mut r = json!({"type":"field","ruleTag":format!("raydeck-exit:{tag}{suffix}"),"inboundTag":[input],"outboundTag":target});
                if let Some(ip) = ip {
                    r["ip"] = json!([ip])
                }
                rules.push(r);
            };
            let mut freedom = |suffix: &str, strategy: &str, source: Option<IpAddr>| {
                let out = format!("raydeck-exit-out:{tag}{suffix}");
                let mut v =
                    json!({"tag":out,"protocol":"freedom","settings":{"domainStrategy":strategy}});
                if let Some(ip) = source {
                    v["sendThrough"] = json!(ip)
                }
                outs.push(v);
                otags.push(out.clone());
                out
            };
            let v4 = x.outbound_ipv4.map(IpAddr::V4);
            let v6 = x.outbound_ipv6.map(IpAddr::V6);
            let strategy = match x.ip_strategy.as_str() {
                "warp" => {
                    ensure!(outs.iter().any(|o| o["tag"] == "warp"));
                    rule("", "warp", None);
                    continue;
                }
                "ipv4_only" => {
                    ensure!(v6.is_none());
                    "UseIPv4"
                }
                "ipv6_only" => {
                    ensure!(v4.is_none());
                    "UseIPv6"
                }
                "auto" => "AsIs",
                "ipv4_first" => "UseIPv4v6",
                "ipv6_first" => "UseIPv6v4",
                _ => bail!("invalid exit strategy"),
            };
            if v4.is_some() && v6.is_some() {
                dual = true;
                let a = freedom(":v4", "UseIPv4", v4);
                let b = freedom(":v6", "UseIPv6", v6);
                let mut routes = [(":v4", &a, "0.0.0.0/0"), (":v6", &b, "::/0")];
                if x.ip_strategy == "ipv6_first" {
                    routes.reverse()
                }
                for (suffix, out, ip) in routes {
                    rule(suffix, out, Some(ip))
                }
                rule(":fallback", routes[0].1, None);
            } else {
                let strategy = if v4.is_some() {
                    "UseIPv4"
                } else if v6.is_some() {
                    "UseIPv6"
                } else {
                    strategy
                };
                let out = freedom("", strategy, v4.or(v6));
                rule("", &out, None);
            }
        }
        root["inbounds"] = Value::Array(ins);
        root["outbounds"] = Value::Array(outs);
        let current = string(&root["routing"]["domainStrategy"]);
        let previous = if dual {
            let original = prev_domain_strategy.unwrap_or(current).to_owned();
            root["routing"]["domainStrategy"] = json!("IPOnDemand");
            Some(original)
        } else {
            if let Some(original) = prev_domain_strategy {
                if current == "IPOnDemand" {
                    root["routing"]["domainStrategy"] = json!(if original.is_empty() {
                        "IPIfNonMatch"
                    } else {
                        original
                    });
                }
            } else if current.is_empty() {
                root["routing"]["domainStrategy"] = json!("IPIfNonMatch");
            }
            None
        };
        crate::routing::order_rules(&mut rules, string(&root["api"]["tag"]));
        root["routing"]["rules"] = Value::Array(rules);
        Ok((itags, otags, previous))
    }
}
