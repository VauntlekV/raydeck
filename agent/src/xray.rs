use crate::{
    ledger::{self, Binding, Config, Policy, Sample},
    now,
    wire::*,
};
use anyhow::{Context, Result, ensure};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request, body::Bytes, client::conn::http2};
use hyper_util::rt::{TokioExecutor, TokioIo};
use prost::Message;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    time::Duration,
};
use tokio::{net::TcpStream, time::timeout};
const STATS: &str = "/xray.app.stats.command.StatsService/";
const HANDLER: &str = "/xray.app.proxyman.command.HandlerService/";
const ACCOUNT: &str = "xray.proxy.vless.Account";
fn generation(port: u16) -> Result<String> {
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let addr = format!("0100007F:{port:04X}");
    let tcp = fs::read_to_string("/proc/net/tcp")?;
    let mut inode = None;
    for line in tcp.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() >= 10 && fields[1] == addr && fields[3] == "0A" {
            ensure!(inode.is_none() && fields[9] != "0");
            inode = Some(fields[9]);
        }
    }
    ensure!(!boot.trim().is_empty());
    Ok(format!(
        "{}:{}",
        boot.trim(),
        inode.context("no loopback listener")?
    ))
}
enum CallError {
    Grpc { status: String, message: String },
    Transport(anyhow::Error),
}
fn is_missing_inbound(status: &str, message: &str) -> bool {
    // Xray 26.12.22 reports Unknown (2) for a missing handler.
    matches!(status, "2" | "5")
        && message
            .replace("%20", " ")
            .rsplit(" > ")
            .next()
            .is_some_and(|cause| cause.starts_with("app/proxyman/inbound: handler not found: "))
}
struct Rpc {
    port: u16,
    failed: bool,
    tx: http2::SendRequest<Full<Bytes>>,
}
impl Rpc {
    async fn open(port: u16) -> Result<Self> {
        timeout(Duration::from_secs(3), async {
            let s = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
            s.set_nodelay(true)?;
            let (tx, conn) = http2::handshake(TokioExecutor::new(), TokioIo::new(s)).await?;
            tokio::spawn(conn);
            Ok(Self {
                port,
                tx,
                failed: false,
            })
        })
        .await?
    }
    async fn call_raw<R: Message + Default>(
        &mut self,
        service: &str,
        name: &str,
        msg: impl Message,
    ) -> std::result::Result<R, CallError> {
        let result = timeout(Duration::from_secs(3), async {
            let mut data = vec![0];
            data.extend_from_slice(&u32::try_from(msg.encoded_len())?.to_be_bytes());
            msg.encode(&mut data)?;
            let req = Request::post(format!("http://127.0.0.1:{}{service}{name}", self.port))
                .version(hyper::Version::HTTP_2)
                .header("content-type", "application/grpc")
                .header("te", "trailers")
                .body(Full::new(Bytes::from(data)))?;
            let resp = self.tx.send_request(req).await?;
            ensure!(
                resp.status() == 200
                    && resp
                        .headers()
                        .get("content-type")
                        .is_some_and(|t| t.as_bytes().starts_with(b"application/grpc"))
            );
            let header_status = resp
                .headers()
                .get("grpc-status")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let header_message = resp
                .headers()
                .get("grpc-message")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let body = Limited::new(resp.into_body(), 4 * 1024 * 1024 + 5)
                .collect()
                .await
                .map_err(|_| anyhow::anyhow!("invalid RPC body"))?;
            let status = body
                .trailers()
                .and_then(|h| h.get("grpc-status"))
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
                .or(header_status);
            let message = body
                .trailers()
                .and_then(|h| h.get("grpc-message"))
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
                .or(header_message)
                .unwrap_or_default();
            match status.as_deref() {
                Some("0") => {
                    let b = body.to_bytes();
                    ensure!(
                        b.len() >= 5
                            && b[0] == 0
                            && u32::from_be_bytes(b[1..5].try_into()?) as usize == b.len() - 5
                    );
                    Ok(Ok(R::decode(&b[5..])?))
                }
                Some(code) => Ok(Err((code.to_owned(), message))),
                None => anyhow::bail!("Xray {name} missing grpc-status"),
            }
        })
        .await
        .map_err(anyhow::Error::from)
        .flatten();
        match result {
            Ok(Ok(v)) => Ok(v),
            Ok(Err((status, message))) => Err(CallError::Grpc { status, message }),
            Err(e) => {
                self.failed = true;
                Err(CallError::Transport(e))
            }
        }
    }
    async fn call<R: Message + Default>(
        &mut self,
        service: &str,
        name: &str,
        msg: impl Message,
    ) -> Result<R> {
        match self.call_raw(service, name, msg).await {
            Ok(v) => Ok(v),
            Err(CallError::Grpc { .. }) => {
                self.failed = true;
                anyhow::bail!("Xray {name} failed")
            }
            Err(CallError::Transport(e)) => Err(e),
        }
    }
    async fn check_inbound(&mut self, tag: &str) -> Result<Option<Vec<User>>> {
        match self
            .call_raw::<Users>(
                HANDLER,
                "GetInboundUsers",
                Lookup {
                    tag: tag.into(),
                    email: String::new(),
                },
            )
            .await
        {
            Ok(v) => Ok(Some(v.users)),
            Err(CallError::Grpc { status, message }) if is_missing_inbound(&status, &message) => {
                Ok(None)
            }
            Err(CallError::Grpc { status, message }) => {
                self.failed = true;
                anyhow::bail!("Xray GetInboundUsers failed ({status}): {message}")
            }
            Err(CallError::Transport(e)) => Err(e),
        }
    }
    async fn list(&mut self, tag: &str) -> Result<InboundIndex> {
        Ok(InboundIndex::new(
            self.check_inbound(tag).await?.context("missing inbound")?,
        ))
    }
    async fn snapshot(&mut self, c: &Config, epoch: String) -> Result<Snapshot> {
        let counters = self
            .call(
                STATS,
                "QueryStats",
                Query {
                    pattern: "user>>>".into(),
                    reset: false,
                },
            )
            .await?;
        let at = now();
        let online = self.call(STATS, "GetUsersStats", ()).await?;
        let mut users = HashMap::new();
        let mut missing = HashSet::new();
        for i in &c.inbounds {
            match self.check_inbound(&i.tag).await {
                Ok(Some(list)) => {
                    users.insert(i.tag.clone(), InboundIndex::new(list));
                }
                Ok(None) => {
                    missing.insert(i.tag.clone());
                }
                Err(_) => continue,
            }
        }
        ensure!(generation(c.port)? == epoch, "listener changed");
        Ok(Snapshot {
            at,
            epoch,
            traffic: Traffic::index(counters, online),
            users,
            missing,
        })
    }
    async fn set(
        &mut self,
        b: &Binding,
        on: bool,
        users: &mut HashMap<String, InboundIndex>,
    ) -> Result<bool> {
        let tag = &b.inbound.tag;
        if !users.contains_key(tag) {
            users.insert(tag.clone(), self.list(tag).await?);
        }
        if users[tag].present(b)? == on {
            return Ok(false);
        }
        let email = email(b);
        let op = if on {
            let account = Some(account(b)?);
            typed(
                "xray.app.proxyman.command.AddUserOperation",
                Add {
                    user: Some(User {
                        email,
                        level: b.inbound.level,
                        account,
                    }),
                },
            )
        } else {
            typed(
                "xray.app.proxyman.command.RemoveUserOperation",
                Remove { email },
            )
        };
        users.remove(tag);
        self.call::<()>(
            HANDLER,
            "AlterInbound",
            Alter {
                tag: tag.clone(),
                operation: op,
            },
        )
        .await?;
        let list = self.list(tag).await?;
        ensure!(list.present(b)? == on, "Xray verification failed");
        users.insert(tag.clone(), list);
        Ok(true)
    }
}
fn typed(name: &str, m: impl Message) -> Option<Typed> {
    Some(Typed {
        r#type: name.into(),
        value: m.encode_to_vec(),
    })
}
fn email(b: &Binding) -> String {
    format!("raydeck-{}@local.invalid", b.policy.assignment)
}
fn ss_key(uuid: &str, size: usize) -> String {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let hash = ring::digest::digest(
        &ring::digest::SHA256,
        format!("raydeck-ss2022:{uuid}").as_bytes(),
    );
    STANDARD.encode(&hash.as_ref()[..size])
}
const VMESS: &str = "xray.proxy.vmess.Account";
const TROJAN: &str = "xray.proxy.trojan.Account";
const HYSTERIA: &str = "xray.proxy.hysteria.account.Account";
const SS: &str = "xray.proxy.shadowsocks.Account";
const SS2022: &str = "xray.proxy.shadowsocks_2022.Account";

fn expected(b: &Binding) -> Result<(&'static str, String)> {
    let kind = match b.inbound.protocol.as_str() {
        "" | "vless" => ACCOUNT,
        "vmess" => VMESS,
        "trojan" => TROJAN,
        "hysteria" => HYSTERIA,
        "shadowsocks" => {
            if let Some(n) = crate::inbound::key_size(&b.inbound.method) {
                return Ok((SS2022, ss_key(&b.uuid, n)));
            }
            SS
        }
        _ => anyhow::bail!("unsupported protocol"),
    };
    Ok((kind, b.uuid.clone()))
}

fn shadowsocks(b: &Binding) -> Result<ShadowsocksAccount> {
    Ok(ShadowsocksAccount {
        password: b.uuid.clone(),
        cipher_type: crate::inbound::cipher(&b.inbound.method).context("invalid cipher")?,
        iv_check: false,
    })
}

fn account(b: &Binding) -> Result<Typed> {
    let (kind, id) = expected(b)?;
    let value = match kind {
        ACCOUNT => Account {
            id,
            flow: b.inbound.flow.clone(),
            encryption: String::new(),
        }
        .encode_to_vec(),
        VMESS => SingleCredential { credential: id }.encode_to_vec(),
        TROJAN => TrojanAccount { password: id }.encode_to_vec(),
        HYSTERIA => HysteriaAccount { auth: id }.encode_to_vec(),
        SS2022 => Ss2022Account { key: id }.encode_to_vec(),
        SS => shadowsocks(b)?.encode_to_vec(),
        _ => unreachable!(),
    };
    Ok(Typed {
        r#type: kind.into(),
        value,
    })
}

enum Decoded {
    Vless(Account, usize),
    Shadowsocks(ShadowsocksAccount),
    Single(String),
}
impl Decoded {
    fn decode(a: &Typed) -> Result<Self> {
        let data = a.value.as_slice();
        Ok(match a.r#type.as_str() {
            ACCOUNT => Self::Vless(Account::decode(data)?, data.len()),
            SS => Self::Shadowsocks(ShadowsocksAccount::decode(data)?),
            _ => Self::Single(SingleCredential::decode(data)?.credential),
        })
    }
    fn credential(&self) -> &str {
        match self {
            Self::Vless(a, _) => &a.id,
            Self::Shadowsocks(a) => &a.password,
            Self::Single(id) => id,
        }
    }
}

fn credential_key(kind: &str, id: &str) -> String {
    if matches!(kind, ACCOUNT | VMESS) {
        id.to_ascii_lowercase()
    } else {
        id.to_owned()
    }
}

struct IndexedUser {
    email: String,
    level: u32,
    kind: String,
    account: Decoded,
}
#[derive(Default)]
struct InboundIndex {
    // None reserves an email with a missing, invalid or duplicate account.
    emails: HashMap<String, Option<IndexedUser>>,
    credentials: HashMap<String, HashMap<String, usize>>,
    damaged: HashSet<String>,
}
impl InboundIndex {
    fn new(users: Vec<User>) -> Self {
        let mut index = Self::default();
        for user in users {
            let entry = index.emails.entry(user.email.to_ascii_lowercase());
            let record = user.account.and_then(|a| {
                let kind = a.r#type.as_str();
                if kind == SS2022 && user.email == crate::inbound::PLACEHOLDER {
                    return None;
                }
                let Ok(account) = Decoded::decode(&a) else {
                    // An undecodable credential could conflict with any user of this protocol.
                    index.damaged.insert(a.r#type);
                    return None;
                };
                let key = credential_key(kind, account.credential());
                *index
                    .credentials
                    .entry(kind.to_owned())
                    .or_default()
                    .entry(key)
                    .or_default() += 1;
                Some(IndexedUser {
                    email: user.email,
                    level: user.level,
                    kind: a.r#type,
                    account,
                })
            });
            entry
                .and_modify(|existing| *existing = None)
                .or_insert(record);
        }
        index
    }

    fn present(&self, b: &Binding) -> Result<bool> {
        let address = email(b);
        let (kind, wanted) = expected(b)?;
        let ss = if kind == SS {
            Some(shadowsocks(b)?)
        } else {
            None
        };
        ensure!(!self.damaged.contains(kind), "account conflict");
        let count = self
            .credentials
            .get(kind)
            .and_then(|ids| ids.get(&credential_key(kind, &wanted)))
            .copied()
            .unwrap_or(0);
        let Some(record) = self.emails.get(&address.to_ascii_lowercase()) else {
            ensure!(count == 0, "account conflict");
            return Ok(false);
        };
        let user = record.as_ref().context("account conflict")?;
        ensure!(
            count == 1
                && user.email == address
                && user.level == b.inbound.level
                && user.kind == kind,
            "account conflict"
        );
        let valid = match &user.account {
            Decoded::Vless(a, len) => {
                a.id == wanted
                    && a.flow == b.inbound.flow
                    && matches!(a.encryption.as_str(), "" | "none")
                    && a.encoded_len() == *len
            }
            Decoded::Shadowsocks(a) => Some(a) == ss.as_ref(),
            Decoded::Single(id) => id == &wanted,
        };
        ensure!(valid, "account conflict");
        Ok(true)
    }
}

#[test]
fn protocol_accounts() -> Result<()> {
    let mut b = Binding {
        policy: Policy {
            assignment: "seat".into(),
            ..Default::default()
        },
        inbound: Default::default(),
        uuid: "abcdef00-0000-4000-8000-000000000001".into(),
    };
    for (proto, method, kind) in [
        ("", "", ACCOUNT),
        ("vmess", "", "xray.proxy.vmess.Account"),
        ("trojan", "", "xray.proxy.trojan.Account"),
        ("hysteria", "", "xray.proxy.hysteria.account.Account"),
        (
            "shadowsocks",
            "aes-256-gcm",
            "xray.proxy.shadowsocks.Account",
        ),
        (
            "shadowsocks",
            "2022-blake3-aes-128-gcm",
            "xray.proxy.shadowsocks_2022.Account",
        ),
    ] {
        b.inbound.protocol = proto.into();
        b.inbound.method = method.into();
        let acct = account(&b)?;
        assert_eq!(acct.r#type, kind);
        if method == "aes-256-gcm" {
            assert_eq!(ShadowsocksAccount::decode(&acct.value[..])?.cipher_type, 6)
        }
        let mut user = User {
            email: email(&b),
            level: 0,
            account: Some(acct),
        };
        assert!(InboundIndex::new(vec![user.clone()]).present(&b)?);
        let mut other = user.clone();
        other.level += 1;
        assert!(InboundIndex::new(vec![other]).present(&b).is_err());
        let mut other = user.clone();
        other.email.make_ascii_uppercase();
        assert!(InboundIndex::new(vec![other.clone()]).present(&b).is_err());
        other.account = None;
        assert!(
            InboundIndex::new(vec![user.clone(), other.clone()])
                .present(&b)
                .is_err()
        );
        other.account = typed("wrong", ());
        assert!(
            InboundIndex::new(vec![User {
                email: email(&b),
                ..other.clone()
            }])
            .present(&b)
            .is_err()
        );
        other.email = "other".into();
        other.account = Some(Typed {
            r#type: kind.into(),
            value: vec![0xff],
        });
        assert!(
            InboundIndex::new(vec![user.clone(), other.clone()])
                .present(&b)
                .is_err()
        );
        other.account.as_mut().unwrap().r#type = "unrelated".into();
        assert!(InboundIndex::new(vec![user.clone(), other.clone()]).present(&b)?);
        if matches!(kind, ACCOUNT | VMESS) {
            other.account = typed(
                kind,
                SingleCredential {
                    credential: b.uuid.to_ascii_uppercase(),
                },
            );
            assert_eq!(
                InboundIndex::new(vec![user.clone(), other])
                    .present(&b)
                    .unwrap_err()
                    .to_string(),
                "account conflict"
            );
        }
        if kind == ACCOUNT {
            let mut extra = user.clone();
            extra.account.as_mut().unwrap().value.extend([0x78, 1]);
            assert!(InboundIndex::new(vec![extra]).present(&b).is_err());
        }
        if kind == SS {
            let mut changed = user.clone();
            changed.account = typed(
                SS,
                ShadowsocksAccount {
                    iv_check: true,
                    ..shadowsocks(&b)?
                },
            );
            assert!(InboundIndex::new(vec![changed]).present(&b).is_err());
        }
        user.email = "wrong".into();
        assert!(InboundIndex::new(vec![user.clone()]).present(&b).is_err());
        if method.starts_with("2022-") {
            user.email = crate::inbound::PLACEHOLDER.into();
            assert!(!InboundIndex::new(vec![user.clone()]).present(&b)?);
        }
        user.email = email(&b);
        user.account.as_mut().unwrap().value.clear();
        assert!(InboundIndex::new(vec![user]).present(&b).is_err());
    }
    Ok(())
}

#[test]
fn ss_vectors() {
    let uuid = "00000000-0000-4000-8000-000000000001";
    assert_eq!(ss_key(uuid, 16), "fOTSjlGUhR8ZPdGf+cngxw==");
    assert_eq!(
        ss_key(uuid, 32),
        "fOTSjlGUhR8ZPdGf+cngx7epXZDHiJ+jgxSMjUYJIDY="
    );
}
#[derive(Default)]
struct Traffic {
    up: Option<i64>,
    down: Option<i64>,
    ips: Vec<std::net::IpAddr>,
    invalid: bool,
}
impl Traffic {
    fn index(counters: Counters, online: OnlineList) -> HashMap<String, Self> {
        let mut traffic = HashMap::<String, Self>::new();
        for c in counters.stat {
            let Some((address, direction)) = c
                .name
                .strip_prefix("user>>>")
                .and_then(|s| s.rsplit_once(">>>traffic>>>"))
            else {
                continue;
            };
            let t = traffic.entry(address.to_owned()).or_default();
            let field = match direction {
                "uplink" => &mut t.up,
                "downlink" => &mut t.down,
                _ => continue,
            };
            t.invalid |= field.replace(c.value).is_some() || c.value < 0;
        }
        for u in online.users {
            let t = traffic.entry(u.email).or_default();
            for src in u.ips {
                match src.ip.parse() {
                    Ok(ip) => t.ips.push(ip),
                    Err(_) => t.invalid = true,
                }
            }
        }
        traffic
    }
}
struct Snapshot {
    at: i64,
    epoch: String,
    traffic: HashMap<String, Traffic>,
    users: HashMap<String, InboundIndex>,
    missing: HashSet<String>,
}
impl Snapshot {
    fn sample(&self, b: &Binding) -> Result<Sample> {
        self.users
            .get(&b.inbound.tag)
            .context("missing inbound")?
            .present(b)?;
        let empty = Traffic::default();
        let t = self.traffic.get(&email(b)).unwrap_or(&empty);
        ensure!(
            !t.invalid
                && t.up.is_some() == t.down.is_some()
                && (t.up.is_some() || t.ips.is_empty())
        );
        Ok(Sample {
            at: self.at,
            generation: self.epoch.clone(),
            counts: t.up.zip(t.down),
            ips: t.ips.clone(),
        })
    }
}
#[test]
fn sample_requires_complete_nonconflicting_counters() -> Result<()> {
    let b = Binding {
        policy: Policy {
            assignment: "a".into(),
            ..Default::default()
        },
        inbound: ledger::Inbound {
            tag: "demo-in".into(),
            exit: "direct".into(),
            flow: String::new(),
            level: 0,
            ..Default::default()
        },
        uuid: uuid::Uuid::new_v4().to_string(),
    };
    let user = User {
        email: email(&b),
        account: typed(
            ACCOUNT,
            Account {
                id: b.uuid.clone(),
                ..Default::default()
            },
        ),
        level: 0,
    };
    assert!(InboundIndex::new(vec![user.clone()]).present(&b)?);
    assert!(
        InboundIndex::new(vec![user.clone(), user.clone()])
            .present(&b)
            .is_err()
    );
    let mut snapshot = Snapshot {
        at: 1000,
        epoch: "boot:1".into(),
        missing: HashSet::new(),
        users: HashMap::from([(b.inbound.tag.clone(), InboundIndex::new(vec![user]))]),
        traffic: HashMap::new(),
    };
    assert!(snapshot.sample(&b)?.counts.is_none());
    let counter = |direction: &str, value| Counter {
        name: format!("user>>>{}>>>traffic>>>{direction}", email(&b)),
        value,
    };
    let mut sample = |stat, ip: Option<&str>| {
        let users = ip
            .map(|ip| Online {
                email: email(&b),
                ips: vec![Source { ip: ip.into() }],
            })
            .into_iter()
            .collect();
        snapshot.traffic = Traffic::index(Counters { stat }, OnlineList { users });
        snapshot.sample(&b)
    };
    let up = counter("uplink", 10);
    let down = counter("downlink", 20);
    let both = vec![up.clone(), down.clone()];
    let ip = Some("127.0.0.1");
    assert!(sample(vec![], ip).is_err());
    assert!(sample(both.clone(), Some("invalid")).is_err());
    assert_eq!(sample(both.clone(), ip)?.counts, Some((10, 20)));
    assert_eq!(sample(both.clone(), None)?.counts, Some((10, 20)));
    for c in both.clone() {
        assert!(sample(vec![c.clone()], None).is_err());
        let mut duplicate = both.clone();
        duplicate.push(c);
        assert!(sample(duplicate, None).is_err());
    }
    assert!(sample(vec![counter("uplink", -1), down], None).is_err());
    assert!(sample(vec![up, counter("downlink", -1)], None).is_err());
    Ok(())
}

#[test]
fn indexed_snapshot_keeps_samples_separate() -> Result<()> {
    let mut counters = Counters::default();
    let mut online = OnlineList::default();
    let mut users = vec![];
    let mut bindings = vec![];
    for i in 1..=128 {
        let b = Binding {
            policy: Policy {
                assignment: i.to_string(),
                ..Default::default()
            },
            inbound: ledger::Inbound {
                tag: "shared".into(),
                ..Default::default()
            },
            uuid: uuid::Uuid::from_u128(i as u128).to_string(),
        };
        users.push(User {
            email: email(&b),
            account: Some(account(&b)?),
            level: 0,
        });
        for (direction, value) in [("uplink", i), ("downlink", i * 2)] {
            counters.stat.push(Counter {
                name: format!("user>>>{}>>>traffic>>>{direction}", email(&b)),
                value,
            });
        }
        online.users.push(Online {
            email: email(&b),
            ips: vec![Source {
                ip: format!("192.0.2.{i}"),
            }],
        });
        bindings.push(b);
    }
    counters.stat.push(counters.stat[0].clone());
    let snapshot = Snapshot {
        at: 1000,
        epoch: "boot:1".into(),
        users: HashMap::from([("shared".into(), InboundIndex::new(users))]),
        traffic: Traffic::index(counters, online),
        missing: HashSet::new(),
    };
    assert!(snapshot.sample(&bindings[0]).is_err());
    for (idx, b) in bindings.iter().enumerate().skip(1) {
        let i = idx as i64 + 1;
        assert!(snapshot.users["shared"].present(b)?);
        let sample = snapshot.sample(b)?;
        assert_eq!(sample.counts, Some((i, i * 2)));
        assert_eq!(sample.ips, [std::net::IpAddr::from([192, 0, 2, i as u8])]);
    }
    Ok(())
}

#[test]
fn only_missing_handlers_confirm_absence() {
    let msg = "app/proxyman/command: failed to get handler: test > app/proxyman/inbound: handler not found: test";
    assert!(is_missing_inbound("2", msg));
    assert!(is_missing_inbound("5", &msg.replace(' ', "%20")));
    assert!(!is_missing_inbound("14", msg));
    assert!(!is_missing_inbound("2", "user not found: test"));
    assert!(!is_missing_inbound("2", "internal error"));
}

// Keep the approval list intact for historical bindings and late revocations.
// The disk list gates new grants, but revocations also check removed listeners.
fn live_config(c: &Config) -> Result<Config> {
    let mut live = c.clone();
    if !c.config_dir.as_os_str().is_empty() {
        let root: Value = serde_json::from_slice(&fs::read(c.config_dir.join("config.json"))?)?;
        let entries = root["inbounds"].as_array().context("missing inbounds")?;
        live.inbounds
            .retain(|i| entries.iter().any(|entry| entry["tag"] == i.tag));
    }
    Ok(live)
}

pub async fn probe(c: &Config) -> Result<()> {
    let c = &live_config(c)?;
    let g = generation(c.port)?;
    let s = Rpc::open(c.port).await?.snapshot(c, g).await?;
    ensure!(s.users.len() == c.inbounds.len());
    Ok(())
}
pub struct OutboundCounters {
    pub epoch: String,
    pub at: i64,
    pub bytes: HashMap<String, (i64, i64)>,
}

fn outbound_bytes(stats: Counters) -> HashMap<String, (i64, i64)> {
    let mut pairs = HashMap::new();
    for counter in stats.stat {
        let Some((tag, direction)) = counter
            .name
            .strip_prefix("outbound>>>")
            .and_then(|s| s.split_once(">>>traffic>>>"))
        else {
            continue;
        };
        let tag = tag.strip_suffix('>').unwrap_or(tag);
        if tag.is_empty() || counter.value < 0 {
            continue;
        }
        let pair = pairs.entry(tag.to_owned()).or_insert((None, None));
        match direction {
            "uplink" => pair.0 = Some(counter.value),
            "downlink" => pair.1 = Some(counter.value),
            _ => (),
        }
    }
    pairs
        .into_iter()
        .filter_map(|(tag, (up, down))| Some((tag, (up?, down?))))
        .collect()
}

#[test]
fn outbound_stats_require_both_directions() {
    let stat = [
        ("outbound>>>a>>>traffic>>>uplink", 10),
        ("outbound>>>b>>>>traffic>>>downlink", 0),
        ("outbound>>>a>>>traffic>>>downlink", 20),
        ("outbound>>>b>>>>traffic>>>uplink", 5),
        ("outbound>>>partial>>>traffic>>>uplink", 3),
        ("outbound>>>partial>>>traffic>>>downlink", -1),
        ("user>>>partial>>>traffic>>>downlink", 4),
    ]
    .into_iter()
    .map(|(name, value)| Counter {
        name: name.into(),
        value,
    })
    .collect();
    assert_eq!(
        outbound_bytes(Counters { stat }),
        HashMap::from([("a".into(), (10, 20)), ("b".into(), (5, 0))])
    );
}

#[derive(Default)]
pub struct Runtime {
    rpc: Option<(String, Rpc)>,
    idle: HashMap<String, i64>,
}
impl Runtime {
    pub async fn outbound_counters(c: &Config) -> Result<OutboundCounters> {
        let epoch = generation(c.port)?;
        let stats = Rpc::open(c.port)
            .await?
            .call(
                STATS,
                "QueryStats",
                Query {
                    pattern: "outbound>>>".into(),
                    reset: false,
                },
            )
            .await?;
        let at = now();
        ensure!(generation(c.port)? == epoch, "listener changed");
        Ok(OutboundCounters {
            epoch,
            at,
            bytes: outbound_bytes(stats),
        })
    }
    async fn reconcile(
        &mut self,
        db: &Connection,
        c: &Config,
        bindings: Vec<Binding>,
        done: &mut HashMap<String, Binding>,
    ) -> Result<(usize, bool)> {
        if bindings.is_empty() {
            return Ok((0, false));
        }
        let live = live_config(c)?;
        let cached = self.rpc.take();
        let g = generation(c.port)?;
        let mut rpc = match cached {
            Some((epoch, rpc)) if epoch == g && rpc.port == c.port && rpc.tx.is_ready() => rpc,
            _ => Rpc::open(c.port).await?,
        };
        let snapshot = rpc.snapshot(c, g.clone()).await;
        let mut skipped = 0;
        let mut disabled = false;
        let stable = snapshot.is_ok();
        let mut users = HashMap::new();
        let mut missing = HashSet::new();
        let mut reads = vec![];
        for b in &bindings {
            reads.push(snapshot.as_ref().ok().and_then(|s| s.sample(b).ok()));
        }
        if let Ok(s) = snapshot {
            users = s.users;
            missing = s.missing;
        }
        for (b, s) in bindings.into_iter().zip(reads) {
            let p = &b.policy;
            let on_disk = live.inbound(p).is_ok();
            if !on_disk && missing.contains(&b.inbound.tag) {
                if p.revoked {
                    done.insert(p.assignment.clone(), b);
                } else {
                    skipped += 1;
                }
                continue;
            }
            let valid = s
                .as_ref()
                .is_some_and(|s| p.record(db, s, &mut self.idle).is_ok());
            let Ok(on) = p.enabled(db, now(), s.as_ref().map_or(&[], |s| s.ips.as_slice())) else {
                eprintln!("本机限制判定失败");
                continue;
            };
            if on && !on_disk {
                // Disk removed this inbound while Xray still serves it; never ACK a new grant.
                if valid {
                    skipped += 1;
                }
                continue;
            }
            if (!on || valid)
                && let Ok(changed) = rpc.set(&b, on, &mut users).await
                && valid
            {
                disabled |= changed && !on && !p.paused && !p.revoked;
                done.insert(p.assignment.clone(), b);
            } else {
                eprintln!("Xray 样本或授权核对失败");
            }
        }
        if stable && !rpc.failed {
            self.rpc = Some((g, rpc));
        }
        Ok((skipped, disabled))
    }
    pub async fn inbound_present(c: &Config, tag: &str) -> Result<bool> {
        let g = generation(c.port)?;
        let mut rpc = Rpc::open(c.port).await?;
        let live = rpc.check_inbound(tag).await?.is_some();
        ensure!(generation(c.port)? == g, "listener changed");
        Ok(live)
    }
    pub async fn tick(&mut self, db: &Connection, c: &Config) -> (bool, Result<()>) {
        let mut disabled = false;
        let result = async {
            let bindings = ledger::bindings(db, c)?;
            let count = bindings.len();
            let mut done = HashMap::new();
            let skipped;
            (skipped, disabled) = self.reconcile(db, c, bindings, &mut done).await?;
            ensure!(count == done.len() + skipped, "incomplete reconciliation");
            Ok(())
        }
        .await;
        (disabled, result)
    }
    pub async fn stop_old(db: &Connection, c: &Config, tag: &str) -> Result<()> {
        let mut rpc = Rpc::open(c.port).await?;
        let mut users = rpc
            .snapshot(&live_config(c)?, generation(c.port)?)
            .await?
            .users;
        for b in ledger::bindings(db, c)? {
            if b.inbound.tag == tag {
                rpc.set(&b, false, &mut users).await?;
            }
        }
        Ok(())
    }
    pub async fn apply(
        &mut self,
        db: &Connection,
        c: &Config,
        list: &[Policy],
        minor: i64,
    ) -> Result<Vec<Value>> {
        let installed: Vec<_> = list.iter().map(|p| p.install(db, c).is_ok()).collect();
        let bindings = ledger::bindings(db, c)?;
        let mut done = HashMap::new();
        if self.reconcile(db, c, bindings, &mut done).await.is_err() {
            eprintln!("本机 Xray 不可用");
        }
        let mut results = vec![];
        for (p, ok) in list.iter().zip(installed) {
            let b = done.get(&p.assignment);
            let canceled=p.revoked && db.query_row(
 "SELECT EXISTS(SELECT 1 FROM canceled_policies WHERE assignment=? AND version=?)",
 (&p.assignment,p.version),|r|r.get::<_,bool>(0))?;
            let applied = ok && (b.is_some_and(|b| b.policy == *p) || canceled);
            let mut result =
                json!({"assignment":p.assignment,"version":p.version,"applied":applied});
            if applied
                && !p.revoked
                && minor >= 3
                && let Some(b) = b
            {
                result["uuid"] = json!(b.uuid);
                result["flow"] = json!(b.inbound.flow);
            }
            results.push(result);
        }
        Ok(results)
    }
}
