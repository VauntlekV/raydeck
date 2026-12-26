use serde::Deserialize;
use serde_json::Value;
use std::net::{IpAddr, SocketAddr};
use tokio::process::Command;

pub fn valid(reason: &str) -> bool {
    if matches!(reason, "invalid" | "unavailable") {
        return true;
    }
    let mut parts = reason.split('/');
    matches!(parts.next(), Some("tcp" | "udp"))
        && parts.next().is_some_and(|p| {
            (1..=5).contains(&p.len())
                && !p.starts_with('0')
                && p.bytes().all(|b| b.is_ascii_digit())
        })
        && matches!(parts.next(), Some("duplicate" | "other" | "xui"))
        && parts.next().is_none()
}
#[derive(Debug)]
struct Socket {
    managed_exit: bool,
    net: String,
    ip: IpAddr,
    port: u16,
    dual: bool,
}
impl Socket {
    fn overlaps(&self, b: &Self) -> bool {
        self.net == b.net
            && self.port == b.port
            && if self.ip.is_ipv4() != b.ip.is_ipv4() {
                self.dual || b.dual
            } else {
                self.ip == b.ip || self.ip.is_unspecified() || b.ip.is_unspecified()
            }
    }
    fn conflict(&self, owner: &str) -> String {
        format!("{}/{}/{owner}", self.net, self.port)
    }
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Candidate {
    api: Option<Api>,
    inbounds: Option<Vec<Listener>>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Api {
    tag: String,
    listen: String,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Listener {
    tag: String,
    listen: String,
    protocol: String,
    port: Value,
    settings: Settings,
    stream_settings: Stream,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Settings {
    network: String,
    udp: bool,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Stream {
    network: String,
    sockopt: Options,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Options {
    v6only: bool,
}
fn candidates(body: &[u8]) -> Result<Vec<Socket>, String> {
    let cfg: Candidate = serde_json::from_slice(body).map_err(|_| "invalid")?;
    sockets(cfg)
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ExternalEndpoint {
    pub managed_exit: bool,
    pub port: u16,
    pub protocol: String,
    pub listen_ip: Option<IpAddr>,
}
#[cfg(test)]
pub fn external(body: &[u8]) -> Result<std::collections::BTreeSet<crate::firewall::Port>, String> {
    Ok(external_endpoints(body)?
        .into_iter()
        .map(|e| crate::firewall::Port {
            port: e.port,
            protocol: e.protocol,
        })
        .collect())
}
pub fn external_endpoints(
    body: &[u8],
) -> Result<std::collections::BTreeSet<ExternalEndpoint>, String> {
    let mut cfg: Candidate = serde_json::from_slice(body).map_err(|_| "invalid")?;
    let api = cfg.api.take().unwrap_or_default();
    if let Some(list) = &mut cfg.inbounds {
        list.retain(|i| i.tag != "api" && (api.tag.is_empty() || i.tag != api.tag));
    }
    Ok(sockets(cfg)?
        .into_iter()
        .filter(|s| !s.ip.is_loopback())
        .map(|s| ExternalEndpoint {
            managed_exit: s.managed_exit,
            listen_ip: (!s.ip.is_unspecified()).then_some(s.ip),
            port: s.port,
            protocol: s.net,
        })
        .collect())
}

fn sockets(cfg: Candidate) -> Result<Vec<Socket>, String> {
    let mut list = vec![];
    if let Some(api) = cfg.api.filter(|a| !a.listen.is_empty()) {
        let addr: SocketAddr = api.listen.parse().map_err(|_| "invalid")?;
        list.push(Socket {
            managed_exit: false,
            net: "tcp".into(),
            ip: addr.ip().to_canonical(),
            port: addr.port(),
            dual: addr.is_ipv6() && addr.ip().is_unspecified(),
        });
    }
    for i in cfg.inbounds.unwrap_or_default() {
        if i.listen.starts_with(['@', '/']) {
            continue;
        }
        let ip = if i.listen.is_empty() {
            IpAddr::from([0; 4])
        } else {
            i.listen
                .parse::<IpAddr>()
                .map_err(|_| "invalid")?
                .to_canonical()
        };
        let p = match i.port {
            Value::String(s) => s,
            Value::Number(n) => n.to_string(),
            _ => return Err("invalid".into()),
        };
        let port = p
            .parse::<u16>()
            .ok()
            .filter(|v| *v > 0 && v.to_string() == p)
            .ok_or("invalid")?;
        let networks = match i.stream_settings.network.to_ascii_lowercase().as_str() {
            "kcp" | "mkcp" | "quic" | "hysteria" | "hysteria2" => "udp",
            _ => match i.protocol.to_ascii_lowercase().as_str() {
                "dokodemo-door" | "tunnel" | "shadowsocks" => {
                    if i.settings.network.is_empty() {
                        "tcp,udp"
                    } else {
                        &i.settings.network
                    }
                }
                "socks" | "mixed" if i.settings.udp => "tcp,udp",
                "wireguard" | "hysteria" | "hysteria2" => "udp",
                _ => "tcp",
            },
        };
        for n in networks.split(',') {
            let net = n.trim().to_ascii_lowercase();
            if !matches!(net.as_str(), "tcp" | "udp") {
                return Err("invalid".into());
            }
            let sock = Socket {
                managed_exit: i.tag.starts_with("raydeck-exit-in:"),
                net,
                ip,
                port,
                dual: ip.is_unspecified() && !i.stream_settings.sockopt.v6only,
            };
            if list.iter().any(|v| sock.overlaps(v)) {
                return Err(sock.conflict("duplicate"));
            }
            list.push(sock);
        }
    }
    Ok(list)
}
fn listeners(want: &[Socket], listing: &str) -> Result<(), String> {
    for line in listing.lines() {
        let f: Vec<_> = line.split_whitespace().collect();
        if f.is_empty() {
            continue;
        }
        if f.len() < 6 {
            return Err("unavailable".into());
        }
        let (host, p) = f[4].rsplit_once(':').ok_or("unavailable")?;
        let host = host.split('%').next().unwrap();
        let host = if let Some(bracketed) = host.strip_prefix('[') {
            if !host.ends_with(']') && !f[4].contains('%') {
                return Err("unavailable".into());
            }
            bracketed.trim_end_matches(']')
        } else {
            if host.contains(':') {
                return Err("unavailable".into());
            }
            host
        };
        if !p.bytes().all(|b| b.is_ascii_digit()) {
            return Err("unavailable".into());
        }
        let addr = if host == "*" {
            IpAddr::from([0u16; 8])
        } else {
            host.parse().map_err(|_| "unavailable")?
        };
        let mut actual = Socket {
            managed_exit: false,
            net: f[0].into(),
            ip: addr.to_canonical(),
            port: p.parse().map_err(|_| "unavailable")?,
            dual: addr.is_ipv6() && addr.is_unspecified(),
        };
        let mut owner = "other";
        for field in &f[6..] {
            match *field {
                "cgroup:/system.slice/raydeck-xray.service" => owner = "self",
                "cgroup:/system.slice/x-ui.service" | "cgroup:/system.slice/3x-ui.service" => {
                    owner = "xui"
                }
                "v6only:1" => actual.dual = false,
                _ => (),
            }
        }
        if owner != "self" && want.iter().any(|s| actual.overlaps(s)) {
            return Err(actual.conflict(owner));
        }
    }
    Ok(())
}
pub async fn check(body: &[u8]) -> Result<(), String> {
    let want = candidates(body)?;
    let out = Command::new("ss")
        .args(["-H", "-lntue"])
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|_| "unavailable")?;
    if !out.status.success() {
        return Err("unavailable".into());
    }
    listeners(&want, &String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ownership() {
        let want = candidates(br#"{"inbounds":[{"port":443,"listen":"127.0.0.1"}]}"#).unwrap();
        for (addr, extra, reason) in [
            (
                "0.0.0.0:443",
                "cgroup:/system.slice/x-ui.service",
                "tcp/443/xui",
            ),
            (
                "127.0.0.1:443",
                "cgroup:/system.slice/raydeck-xray.service",
                "",
            ),
            ("127.0.0.2:443", "", ""),
            ("*:443", "v6only:0", "tcp/443/other"),
            ("[::]:443", "v6only:1", ""),
            ("127.0.0.1%lo:443", "", "tcp/443/other"),
            ("[fe80::1%eth0]:443", "", ""),
            ("[fd7a::1]%tailscale0:443", "", ""),
            (
                "127.0.0.1:443",
                "cgroup:/system.slice/3x-ui.service",
                "tcp/443/xui",
            ),
        ] {
            assert_eq!(
                listeners(&want, &format!("tcp LISTEN 0 1 {addr} *:* {extra}"))
                    .err()
                    .unwrap_or_default(),
                reason
            );
        }
        assert!(listeners(&want, "udp UNCONN 0 1 127.0.0.1:443 *:*").is_ok());
        assert_eq!(listeners(&want, "bad").unwrap_err(), "unavailable");
    }
    #[test]
    fn overlap() {
        for (body, reason) in [
            (
                r#"{"inbounds":[{"port":443,"protocol":"shadowsocks","settings":{"network":"tcp,udp"}},{"port":443,"protocol":"hysteria","streamSettings":{"network":"hysteria"}}]}"#,
                "udp/443/duplicate",
            ),
            (
                r#"{"inbounds":[{"port":443,"protocol":"shadowsocks","settings":{"network":"tcp,udp"}},{"port":443,"protocol":"trojan"}]}"#,
                "tcp/443/duplicate",
            ),
            (
                r#"{"api":{"listen":"127.0.0.1:19085"},"inbounds":[{"port":"19085"}]}"#,
                "tcp/19085/duplicate",
            ),
            (
                r#"{"inbounds":[{"port":80,"protocol":"mixed","settings":{"udp":true}},{"port":80,"streamSettings":{"network":"quic"}}]}"#,
                "udp/80/duplicate",
            ),
            (
                r#"{"inbounds":[{"port":443,"listen":"::"},{"port":443,"listen":"127.0.0.1"}]}"#,
                "tcp/443/duplicate",
            ),
            (r#"{"inbounds":[{"port":0}]}"#, "invalid"),
            (
                r#"{"inbounds":[{"port":80,"protocol":"tunnel","settings":{"network":"icmp"}}]}"#,
                "invalid",
            ),
        ] {
            assert_eq!(candidates(body.as_bytes()).unwrap_err(), reason);
            assert!(valid(reason));
        }
        assert_eq!(candidates(br#"{"inbounds":[{"listen":"@sock"},{"listen":"/tmp/test"},{"port":443,"listen":"::","streamSettings":{"sockopt":{"v6only":true}}},{"port":443,"listen":"127.0.0.1"}]}"#).unwrap().len(),2);
        for s in [
            "tcp/0/other",
            "udp/01/xui",
            "udp/1/self",
            "tcp/1/other\n",
            "invalid\n",
            "udp/100000/other",
        ] {
            assert!(!valid(s))
        }
    }
    #[tokio::test]
    async fn real_listeners() {
        for host in ["127.0.0.1", "::1"] {
            let tcp = std::net::TcpListener::bind((host, 0)).unwrap();
            let udp = std::net::UdpSocket::bind((host, 0)).unwrap();
            for (net, port) in [
                ("tcp", tcp.local_addr().unwrap().port()),
                ("udp", udp.local_addr().unwrap().port()),
            ] {
                let body = serde_json::json!({"inbounds":[{"protocol":"dokodemo-door","listen":host,"port":port,"settings":{"network":net}}]});
                assert_eq!(
                    check(body.to_string().as_bytes()).await.unwrap_err(),
                    format!("{net}/{port}/other")
                );
            }
        }
    }
}
