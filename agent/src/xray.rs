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
    async fn list(&mut self, tag: &str) -> Result<Vec<User>> {
        self.check_inbound(tag).await?.context("missing inbound")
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
                    users.insert(i.tag.clone(), list);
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
            counters,
            online,
            users,
            missing,
        })
    }
    async fn set(
        &mut self,
        b: &Binding,
        on: bool,
        users: &mut HashMap<String, Vec<User>>,
    ) -> Result<bool> {
        let tag = &b.inbound.tag;
        if !users.contains_key(tag) {
            users.insert(tag.clone(), self.list(tag).await?);
        }
        if present(&users[tag], b)? == on {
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
        ensure!(present(&list, b)? == on, "Xray verification failed");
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
fn account(b: &Binding) -> Result<Typed> {
    let id = b.uuid.clone();
    let i = &b.inbound;
    let value = match i.protocol.as_str() {
        "" | "vless" => typed(
            ACCOUNT,
            Account {
                id,
                flow: i.flow.clone(),
                encryption: String::new(),
            },
        ),
        "vmess" => typed(
            "xray.proxy.vmess.Account",
            SingleCredential { credential: id },
        ),
        "trojan" => typed("xray.proxy.trojan.Account", TrojanAccount { password: id }),
        "hysteria" => typed(
            "xray.proxy.hysteria.account.Account",
            HysteriaAccount { auth: id },
        ),
        "shadowsocks" => {
            if let Some(n) = crate::inbound::key_size(&i.method) {
                typed(
                    "xray.proxy.shadowsocks_2022.Account",
                    Ss2022Account {
                        key: ss_key(&id, n),
                    },
                )
            } else {
                typed(
                    "xray.proxy.shadowsocks.Account",
                    ShadowsocksAccount {
                        password: id,
                        cipher_type: crate::inbound::cipher(&i.method).context("invalid cipher")?,
                        iv_check: false,
                    },
                )
            }
        }
        _ => anyhow::bail!("unsupported protocol"),
    };
    value.context("missing account")
}

fn present(users: &[User], b: &Binding) -> Result<bool> {
    let mut found = false;
    let address = email(b);
    let expected = account(b)?;
    for user in users {
        if expected.r#type == "xray.proxy.shadowsocks_2022.Account"
            && user.email == crate::inbound::PLACEHOLDER
        {
            continue;
        }
        let same = address.eq_ignore_ascii_case(&user.email);
        let Some(a) = user
            .account
            .as_ref()
            .filter(|a| a.r#type == expected.r#type)
        else {
            ensure!(!same);
            continue;
        };
        let data = &a.value[..];
        let valid = match a.r#type.as_str() {
            ACCOUNT => {
                let acct = Account::decode(data)?;
                if !same && !acct.id.eq_ignore_ascii_case(&b.uuid) {
                    continue;
                }
                acct.id == b.uuid
                    && acct.flow == b.inbound.flow
                    && matches!(acct.encryption.as_str(), "" | "none")
                    && acct.encoded_len() == data.len()
            }
            "xray.proxy.shadowsocks.Account" => {
                let acct = ShadowsocksAccount::decode(data)?;
                if !same && acct.password != b.uuid {
                    continue;
                }
                acct == ShadowsocksAccount::decode(&expected.value[..])?
            }
            _ => {
                // VMess, Trojan, Hysteria and SS-2022 all use a single string in field 1.
                let credential = SingleCredential::decode(data)?.credential;
                let wanted = SingleCredential::decode(&expected.value[..])?.credential;
                if !same
                    && credential != wanted
                    && !(b.inbound.protocol == "vmess" && credential.eq_ignore_ascii_case(&wanted))
                {
                    continue;
                }
                credential == wanted
            }
        };
        ensure!(
            !found && user.email == address && valid && user.level == b.inbound.level,
            "account conflict"
        );
        found = true;
    }
    Ok(found)
}

#[test]
fn protocol_accounts() -> Result<()> {
    let mut b = Binding {
        policy: Policy {
            assignment: "seat".into(),
            ..Default::default()
        },
        inbound: Default::default(),
        uuid: "00000000-0000-4000-8000-000000000001".into(),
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
        assert!(present(std::slice::from_ref(&user), &b)?);
        user.email = "wrong".into();
        assert!(present(std::slice::from_ref(&user), &b).is_err());
        if method.starts_with("2022-") {
            user.email = crate::inbound::PLACEHOLDER.into();
            assert!(!present(std::slice::from_ref(&user), &b)?);
        }
        user.email = email(&b);
        user.account.as_mut().unwrap().value.clear();
        assert!(present(&[user], &b).is_err());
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
struct Snapshot {
    at: i64,
    epoch: String,
    counters: Counters,
    online: OnlineList,
    users: HashMap<String, Vec<User>>,
    missing: HashSet<String>,
}
impl Snapshot {
    fn sample(&self, b: &Binding) -> Result<Sample> {
        present(
            self.users.get(&b.inbound.tag).context("missing inbound")?,
            b,
        )?;
        let address = email(b);
        let prefix = format!("user>>>{address}>>>traffic>>>");
        let (mut up, mut down) = (None, None);
        for c in &self.counters.stat {
            let field = match c.name.strip_prefix(&prefix) {
                Some("uplink") => &mut up,
                Some("downlink") => &mut down,
                _ => continue,
            };
            ensure!(field.replace(c.value).is_none() && c.value >= 0);
        }
        let mut ips = vec![];
        for u in &self.online.users {
            if u.email == address {
                for src in &u.ips {
                    ips.push(src.ip.parse()?);
                }
            }
        }
        ensure!(up.is_some() == down.is_some() && (up.is_some() || ips.is_empty()));
        Ok(Sample {
            at: self.at,
            generation: self.epoch.clone(),
            counts: up.zip(down),
            ips,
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
    assert!(present(std::slice::from_ref(&user), &b)?);
    assert!(present(&[user.clone(), user.clone()], &b).is_err());
    let mut snapshot = Snapshot {
        at: 1000,
        epoch: "boot:1".into(),
        missing: HashSet::new(),
        users: HashMap::from([(b.inbound.tag.clone(), vec![user])]),
        counters: Default::default(),
        online: Default::default(),
    };
    assert!(snapshot.sample(&b)?.counts.is_none());
    snapshot.online.users.push(Online {
        email: email(&b),
        ips: vec![Source {
            ip: "127.0.0.1".into(),
        }],
    });
    assert!(snapshot.sample(&b).is_err());
    let counter = |direction: &str, value| Counter {
        name: format!("user>>>{}>>>traffic>>>{direction}", email(&b)),
        value,
    };
    snapshot.counters.stat.push(counter("uplink", 10));
    assert!(snapshot.sample(&b).is_err());
    snapshot.counters.stat.push(counter("downlink", 20));
    assert_eq!(snapshot.sample(&b)?.counts, Some((10, 20)));
    snapshot.online.users.clear();
    assert_eq!(snapshot.sample(&b)?.counts, Some((10, 20)));
    snapshot.counters.stat.push(counter("uplink", 30));
    assert!(snapshot.sample(&b).is_err());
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
    pub async fn tick(&mut self, db: &Connection, c: &Config) -> Result<bool> {
        let bindings = ledger::bindings(db, c)?;
        let count = bindings.len();
        let mut done = HashMap::new();
        let (skipped, disabled) = self.reconcile(db, c, bindings, &mut done).await?;
        ensure!(count == done.len() + skipped, "incomplete reconciliation");
        Ok(disabled)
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
