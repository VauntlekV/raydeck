use super::*;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortPolicy {
    #[serde(flatten)]
    port: Port,
    listen_ip: Option<IpAddr>,
    restricted: bool,
    #[serde(default)]
    sources: Vec<String>,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub struct Work {
    pub takeovers: Vec<Takeover>,
    pub policies: Vec<PortPolicy>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Whitelisted {
    #[serde(flatten)]
    pub port: Port,
    #[serde(skip_serializing_if = "Option::is_none")]
    listen_ip: Option<IpAddr>,
    sources: Vec<String>,
}

#[test]
fn normalized_sources() {
    for (raw, expected) in [
        ("10.1.2.3/32", "10.1.2.3"),
        ("2600::1/128", "2600::1"),
        ("10.1.2.3/16", "10.1.0.0/16"),
        ("2600::1/64", "2600::/64"),
    ] {
        assert_eq!(source(raw).as_deref(), Some(expected));
    }
    for raw in [
        "169.254.1.1",
        "fe80::1",
        "0.1.1.1",
        "240.1.1.1",
        "255.255.255.255",
        "::ffff:1.1.1.1",
        "0.0.0.0/0",
        "::/0",
        "::1",
        "127.0.0.1/8",
        "ff02::1",
        "::",
        "192.0.2.1/033",
    ] {
        assert!(source(raw).is_none(), "{raw}")
    }
}
fn unicast(ip: IpAddr) -> bool {
    !ip.is_multicast()
        && !ip.is_loopback()
        && !ip.is_unspecified()
        && ip.to_canonical() == ip
        && match ip {
            IpAddr::V4(v) => !v.is_link_local() && matches!(v.octets()[0], 1..=223),
            IpAddr::V6(v) => !v.is_unicast_link_local(),
        }
}
fn source(raw: &str) -> Option<String> {
    let (s, bits) = raw
        .split_once('/')
        .map_or((raw, None), |(s, n)| (s, Some(n)));
    let ip = s.parse::<IpAddr>().ok()?;
    if !unicast(ip) {
        return None;
    }
    let Some(n) = bits else {
        return Some(ip.to_string());
    };
    if n.starts_with('0') || !n.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = n.parse::<u32>().ok()?;
    let width = if ip.is_ipv4() { 32 } else { 128 };
    if !(1..=width).contains(&n) {
        return None;
    }
    if n == width {
        return Some(ip.to_string());
    }
    let host = width - n;
    let masked = match ip {
        IpAddr::V4(v) => IpAddr::V4((u32::from(v) >> host << host).into()),
        IpAddr::V6(v) => IpAddr::V6((u128::from(v) >> host << host).into()),
    };
    unicast(masked).then(|| format!("{masked}/{n}"))
}

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Scope {
    pub from: Option<String>,
    pub to: Option<IpAddr>,
}
impl Scope {
    pub fn parse(from: &str, to: &str) -> Option<Self> {
        let to = if to == "any" {
            None
        } else {
            Some(to.parse::<IpAddr>().ok()?)
        };
        let from = if from == "any" {
            None
        } else {
            Some(source(from)?)
        };
        if let (Some(src), Some(dest)) = (&from, to)
            && src.contains(':') != dest.is_ipv6()
        {
            return None;
        }
        Some(Self { from, to })
    }
    pub fn family(&self) -> Option<bool> {
        self.to
            .map(|v| v.is_ipv6())
            .or_else(|| self.from.as_ref().map(|s| s.contains(':')))
    }
    pub fn args(&self, p: &Port) -> Vec<String> {
        if *self == Self::default() {
            return vec![p.spec()];
        }
        vec![
            "proto".into(),
            p.protocol.clone(),
            "from".into(),
            self.from.clone().unwrap_or_else(|| "any".into()),
            "to".into(),
            self.to.map_or_else(|| "any".into(), |v| v.to_string()),
            "port".into(),
            p.port.to_string(),
        ]
    }
    pub fn numbered(&self, spec: &str, v6: bool, dest: &str, src: &str) -> bool {
        let dest = dest.trim_end_matches(" (v6)");
        let src = src.trim_end_matches(" (v6)");
        let to = if dest == spec {
            None
        } else {
            let Some((a, b)) = dest.split_once(' ') else {
                return false;
            };
            let addr = if b == spec {
                a
            } else if a == spec {
                b
            } else {
                return false;
            };
            let Ok(ip) = addr.parse::<IpAddr>() else {
                return false;
            };
            Some(ip)
        };
        let from = if src == "Anywhere" {
            None
        } else {
            let Some(ip) = source(src) else { return false };
            Some(ip)
        };
        self.from == from && self.to == to && self.family().is_none_or(|f| f == v6)
    }
}

#[derive(Default)]
pub(super) struct Desired {
    pub ports: BTreeSet<Port>,
    pub rules: BTreeMap<Port, BTreeSet<Scope>>,
    pub restricted: Vec<Whitelisted>,
    pub requires_ipv6: bool,
    pub wildcard: bool,
}
impl Desired {
    pub fn build(
        endpoints: &BTreeSet<ports::ExternalEndpoint>,
        policies: &[PortPolicy],
        ipv6: bool,
    ) -> Result<Self> {
        let mut d = Self::default();
        for e in endpoints {
            let p = Port {
                port: e.port,
                protocol: e.protocol.clone(),
            };
            d.ports.insert(p.clone());
            let matches = |a: &&PortPolicy| a.port == p;
            let policy = policies
                .iter()
                .filter(matches)
                .find(|a| a.listen_ip == e.listen_ip)
                .or_else(|| {
                    policies
                        .iter()
                        .filter(matches)
                        .find(|a| a.listen_ip.is_none())
                });
            let wanted = d.rules.entry(p.clone()).or_default();
            if !policy.map_or(e.managed_exit, |a| a.restricted) {
                // An unrestricted sibling may share a port with a restricted listener.
                let shared = policies.iter().any(|a| a.port == p && a.restricted)
                    || endpoints.iter().any(|other| {
                        other.managed_exit
                            && other.port == e.port
                            && other.protocol == e.protocol
                            && other.listen_ip != e.listen_ip
                            && !policies.iter().any(|a| {
                                a.port == p && !a.restricted && a.listen_ip == other.listen_ip
                            })
                    });
                if shared && e.listen_ip.is_none() {
                    return Err("ambiguous wildcard listener");
                }
                let to = e.listen_ip.filter(|_| shared);
                if ipv6 || !to.is_some_and(|ip| ip.is_ipv6()) {
                    wanted.insert(Scope { from: None, to });
                }
                continue;
            };
            d.wildcard |= e.listen_ip.is_none();
            d.requires_ipv6 |= e.listen_ip.is_some_and(|ip| ip.is_ipv6())
                || e.listen_ip.is_none()
                    && endpoints
                        .iter()
                        .any(|ep| ep.listen_ip.is_some_and(|ip| ip.is_ipv6()));
            let mut sources = vec![];
            for raw in policy.into_iter().flat_map(|a| &a.sources) {
                let src = source(raw).ok_or("invalid firewall source")?;
                let v6 = src.contains(':');
                d.requires_ipv6 |= v6 && e.listen_ip.is_none();
                if v6 && !ipv6 || e.listen_ip.is_some_and(|ip| ip.is_ipv6() != v6) {
                    continue;
                }
                if wanted.insert(Scope {
                    from: Some(src.clone()),
                    to: e.listen_ip,
                }) {
                    sources.push(src)
                }
            }
            d.restricted.push(Whitelisted {
                port: p,
                listen_ip: e.listen_ip,
                sources,
            });
        }
        Ok(d)
    }
}
