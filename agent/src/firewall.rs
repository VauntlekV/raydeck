use crate::{Agent, now, ports};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, io::ErrorKind, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

const OWNER: &str = "raydeck-managed";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct Port {
    pub port: u16,
    pub protocol: String,
}
impl Port {
    fn spec(&self) -> String {
        format!("{}/{}", self.port, self.protocol)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Takeover {
    #[serde(flatten)]
    port: Port,
    rule: String,
    comment: String,
    request_id: String,
}

#[derive(Serialize)]
struct Conflict {
    #[serde(flatten)]
    port: Port,
    comment: String,
    rule: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Report {
    reported_at: i64,
    state: &'static str,
    error: &'static str,
    managed_ports: BTreeSet<Port>,
    conflicts: Vec<Conflict>,
    handled_takeover_ids: BTreeSet<String>,
}

trait Ufw {
    fn ipv6(&self) -> bool {
        true
    }
    async fn run(&mut self, args: &[&str]) -> Result<String>;
}
struct System<'a>(&'a tokio::sync::watch::Receiver<Option<Vec<Takeover>>>);
impl Ufw for System<'_> {
    fn ipv6(&self) -> bool {
        !std::fs::read_to_string("/etc/default/ufw").is_ok_and(|s| {
            s.lines().rev().find_map(|l| l.trim().strip_prefix("IPV6=")) == Some("no")
        })
    }
    async fn run(&mut self, args: &[&str]) -> Result<String> {
        if self.0.has_changed().unwrap_or(true) {
            return Err("configuration changed");
        }
        let output = timeout(
            Duration::from_secs(10),
            Command::new("ufw")
                .args(args)
                .env("LC_ALL", "C")
                .env("LANG", "C")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "ufw timeout")?
        .map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                "ufw absent"
            } else {
                "ufw unavailable"
            }
        })?;
        if !output.status.success() {
            return Err("ufw command failed");
        }
        String::from_utf8(output.stdout).map_err(|_| "invalid ufw output")
    }
}

fn words(line: &str) -> Option<Vec<String>> {
    let mut tokens = vec![];
    let mut word = String::new();
    let mut quote = None;
    let mut started = false;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if quote.is_none() && c.is_whitespace() {
            if started {
                tokens.push(std::mem::take(&mut word));
                started = false;
            }
            continue;
        }
        started = true;
        if quote == Some(c) {
            quote = None;
        } else if quote.is_none() && matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if c == '\\' && quote != Some('\'') {
            word.push(chars.next()?);
        } else {
            word.push(c);
        }
    }
    if started {
        tokens.push(word);
    }
    quote.is_none().then_some(tokens)
}

#[derive(Debug, PartialEq, Clone)]
struct Rule {
    port: u16,
    protocol: Option<String>,
    comment: String,
    action: String,
    log: String,
}
impl Rule {
    fn parse(line: &str) -> Option<Self> {
        let mut args = words(line)?;
        if args.first()? != "ufw" {
            return None;
        }
        args.remove(0);
        let comment = if args.len() >= 2 && args[args.len() - 2] == "comment" {
            let value = args.pop()?;
            args.pop();
            value
        } else {
            String::new()
        };
        let parts: Vec<_> = args.iter().map(String::as_str).collect();
        let (&action, tail) = parts.split_first()?;
        if !matches!(action, "allow" | "deny" | "reject" | "limit") {
            return None;
        }
        let tail = tail.strip_prefix(&["in"]).unwrap_or(tail);
        let (log, tail) = match tail {
            [log @ ("log" | "log-all"), rest @ ..] => (*log, rest),
            _ => ("", tail),
        };
        let (number, proto) = match tail {
            [spec] => spec
                .split_once('/')
                .map_or((*spec, None), |(n, p)| (n, Some(p))),
            _ => {
                let (tail, proto) = match tail {
                    ["proto", p, rest @ ..] => (rest, Some(*p)),
                    _ => (tail, None),
                };
                let tail = tail.strip_prefix(&["from", "any"]).unwrap_or(tail);
                match tail {
                    ["to", "any", "port", n] => (*n, proto),
                    ["to", "any", "port", n, "proto", p] if proto.is_none() => (*n, Some(*p)),
                    _ => return None,
                }
            }
        };
        let port = number.parse::<u16>().ok()?;
        if port == 0 || port.to_string() != number || !matches!(proto, None | Some("tcp" | "udp")) {
            return None;
        }
        Some(Self {
            port,
            protocol: proto.map(str::to_owned),
            comment,
            action: action.into(),
            log: log.into(),
        })
    }
    fn covers(&self, p: &Port) -> bool {
        self.port == p.port && self.protocol.as_ref().is_none_or(|net| net == &p.protocol)
    }
    fn spec(&self) -> String {
        self.protocol.as_ref().map_or_else(
            || self.port.to_string(),
            |net| format!("{}/{net}", self.port),
        )
    }
    fn summary(&self) -> String {
        if self.log.is_empty() {
            format!("{} {}", self.action, self.spec())
        } else {
            format!("{} {} {}", self.action, self.log, self.spec())
        }
    }
    fn plain_allow(&self) -> bool {
        self.action == "allow" && self.log.is_empty()
    }
    fn managed(&self) -> Option<Port> {
        if self.comment != OWNER || !self.plain_allow() {
            return None;
        }
        Some(Port {
            port: self.port,
            protocol: self.protocol.clone()?,
        })
    }
}

// show added merges identical IPv4/IPv6 commands. Check both live chains independently.
struct Snapshot {
    rules: Vec<Rule>,
    unknown: Vec<String>,
    numbered: Vec<(usize, bool, String, String)>,
    ipv6: bool,
}

fn touches(line: &str, p: &Port) -> bool {
    let body = line.split(" comment ").next().unwrap_or(line);
    if body.starts_with("ufw route ")
        || body
            .split_whitespace()
            .any(|w| matches!(w, "out" | "OUT" | "FWD"))
    {
        return false;
    }
    body.split_whitespace().any(|token| {
        if token == "(v6)" {
            return false;
        }
        let (spec, net) = token.split_once('/').unwrap_or((token, ""));
        if matches!(net, "tcp" | "udp") && net != p.protocol {
            return false;
        }
        spec.split(',').any(|n| {
            if let Some((a, b)) = n.split_once(':')
                && let (Ok(lo), Ok(hi)) = (a.parse::<u16>(), b.parse::<u16>())
            {
                return (lo..=hi).contains(&p.port);
            }
            n.split(|c: char| !c.is_ascii_digit())
                .any(|s| s.parse::<u16>() == Ok(p.port))
        })
    }) || body.starts_with("Anywhere")
}

impl Snapshot {
    fn parse(added: &str, numbered: &str, ipv6: bool) -> Result<Self> {
        let mut snapshot = Self {
            rules: vec![],
            unknown: vec![],
            numbered: vec![],
            ipv6,
        };
        for line in added
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("ufw "))
        {
            if let Some(rule) = Rule::parse(line) {
                snapshot.rules.push(rule)
            } else {
                snapshot.unknown.push(line.to_owned())
            }
        }
        if numbered.lines().next().map(str::trim) != Some("Status: active") {
            return Err("invalid numbered status");
        }
        for line in numbered.lines().skip(1).map(str::trim_start) {
            if line.is_empty() || line.starts_with("To ") || line.starts_with("--") {
                continue;
            }
            let (id, raw) = line
                .strip_prefix('[')
                .and_then(|s| s.split_once(']'))
                .ok_or("invalid numbered rule")?;
            let id = id
                .trim()
                .parse::<usize>()
                .map_err(|_| "invalid rule number")?;
            if id != snapshot.numbered.len() + 1 {
                return Err("unexpected rule order");
            }
            let (body, comment) = raw.split_once(" # ").unwrap_or((raw, ""));
            let v6 = body.contains("(v6)");
            let body = body.split_whitespace().collect::<Vec<_>>().join(" ");
            snapshot.numbered.push((id, v6, body, comment.into()));
        }
        Ok(snapshot)
    }

    fn rows(&self, p: &Port) -> Result<Vec<&Rule>> {
        if self.unknown.iter().any(|s| touches(s, p)) {
            return Err("unsupported UFW rule");
        }
        let rules: Vec<_> = self.rules.iter().filter(|r| r.covers(p)).collect();
        for v6 in [false, true] {
            let actual: Vec<_> = self
                .numbered
                .iter()
                .filter(|(_, family, body, _)| *family == v6 && touches(body, p))
                .collect();
            if v6 && !self.ipv6 && actual.is_empty() {
                continue;
            }
            if actual.len() != rules.len()
                || actual.iter().zip(&rules).any(|((_, _, body, comment), r)| {
                    let suffix = if v6 { " (v6)" } else { "" };
                    let log = if r.log.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", r.log)
                    };
                    *body
                        != format!(
                            "{}{} {} IN Anywhere{}{}",
                            r.spec(),
                            suffix,
                            r.action.to_uppercase(),
                            suffix,
                            log
                        )
                        || *comment != r.comment
                })
            {
                return Err("inconsistent UFW rules or address families");
            }
        }
        Ok(rules)
    }
}

async fn scan(ufw: &mut impl Ufw) -> Result<Snapshot> {
    let added = ufw.run(&["show", "added"]).await?;
    let numbered = ufw.run(&["status", "numbered"]).await?;
    let mut snapshot = Snapshot::parse(&added, &numbered, ufw.ipv6())?;
    // Numbered output hides ports behind application profile names.
    if snapshot
        .unknown
        .iter()
        .any(|line| !line.starts_with("ufw route ") && !line.contains(" out "))
    {
        let verbose = ufw.run(&["status", "verbose"]).await?;
        if !verbose.starts_with("Status: active") {
            return Err("invalid verbose status");
        }
        for line in verbose.lines() {
            let body = line.split_once(" # ").map_or(line, |(body, _)| body);
            if body.contains(" IN ") && body.contains(" (") {
                let normalized = body.split_whitespace().collect::<Vec<_>>().join(" ");
                if !snapshot
                    .numbered
                    .iter()
                    .any(|(_, _, s, _)| s == &normalized)
                {
                    snapshot.unknown.push(normalized);
                }
            }
        }
    }
    Ok(snapshot)
}

async fn allow(ufw: &mut impl Ufw, p: &Port, comment: &str) -> Result<()> {
    let spec = p.spec();
    let mut args = vec!["allow", &spec];
    if !comment.is_empty() {
        args.extend(["comment", comment]);
    }
    ufw.run(&args).await?;
    Ok(())
}

fn approved<'a>(requests: &'a [Takeover], p: &Port, r: &Rule) -> Option<&'a Takeover> {
    requests.iter().find(|a| {
        a.port == *p && a.rule == r.summary() && a.comment == r.comment && !a.request_id.is_empty()
    })
}

fn safe_text(s: &str) -> bool {
    s.chars().count() <= 128 && !s.chars().any(char::is_control)
}

async fn split(
    ufw: &mut impl Ufw,
    old: &Rule,
    desired: &BTreeSet<Port>,
    requests: &[Takeover],
) -> Result<()> {
    if !old.plain_allow() || old.comment == OWNER {
        return Err("unsafe dual-protocol rule");
    }
    let pair = ["tcp", "udp"].map(|net| Port {
        port: old.port,
        protocol: net.into(),
    });
    let check = |s: &Snapshot, p: &Port| -> Result<Option<Rule>> {
        let rows = s.rows(p)?;
        if !rows.contains(&old) || rows.len() > 2 || rows.iter().any(|r| !r.plain_allow()) {
            return Err("unsafe dual-protocol rule order");
        }
        Ok(rows.into_iter().find(|r| r.protocol.is_some()).cloned())
    };
    let initial = scan(ufw).await?;
    let mut replacements = vec![];
    for p in &pair {
        let current = check(&initial, p)?;
        let manage = desired.contains(p) && approved(requests, p, old).is_some();
        if manage && current.as_ref().is_some_and(|r| r.managed().is_none()) {
            return Err("additional external rule");
        }
        let comment = if manage {
            OWNER
        } else if let Some(r) = &current
            && (r.managed().is_none() || desired.contains(p))
        {
            &r.comment
        } else {
            &old.comment
        };
        replacements.push((p, current.clone(), comment.to_owned()));
    }
    for (p, previous, comment) in &replacements {
        if previous.as_ref().is_some_and(|r| r.comment == *comment) {
            continue;
        }
        let live = scan(ufw).await?;
        if check(&live, p)? != *previous {
            return Err("rule changed during takeover");
        }
        allow(ufw, p, comment).await?;
    }
    let live = scan(ufw).await?;
    for (p, _, comment) in &replacements {
        if !check(&live, p)?.is_some_and(|r| r.comment == *comment) {
            return Err("replacement rule missing");
        }
    }
    if old.comment.is_empty() {
        // An empty comment in a rule-based delete is a wildcard in UFW 0.36.
        let spec = old.spec();
        let ids: Vec<_> = live
            .numbered
            .iter()
            .filter(|(_, _, body, c)| {
                c.is_empty()
                    && body.split_whitespace().next() == Some(&spec)
                    && body.contains(" ALLOW IN Anywhere")
            })
            .map(|r| r.0)
            .collect();
        if ids.len() != if live.ipv6 { 2 } else { 1 } {
            return Err("ambiguous rule numbers");
        }
        for id in ids.into_iter().rev() {
            ufw.run(&["--force", "delete", &id.to_string()]).await?;
        }
    } else {
        ufw.run(&[
            "--force",
            "delete",
            "allow",
            &old.spec(),
            "comment",
            &old.comment,
        ])
        .await?;
    }
    Ok(())
}

async fn apply(
    ufw: &mut impl Ufw,
    initial: &Snapshot,
    desired: &BTreeSet<Port>,
    requests: &[Takeover],
) -> Result<()> {
    let mut failure = None;
    for p in desired {
        let Ok(before) = initial.rows(p) else {
            continue;
        };
        if !before.is_empty()
            && !before
                .iter()
                .any(|r| r.managed().is_none() && approved(requests, p, r).is_some())
        {
            continue;
        }
        let live = scan(ufw).await?;
        let Ok(rows) = live.rows(p) else { continue };
        if rows != before {
            continue;
        }
        let external: Vec<_> = rows
            .iter()
            .filter(|r| r.managed().is_none())
            .copied()
            .collect();
        match external.as_slice() {
            [] if rows.is_empty() => allow(ufw, p, OWNER).await?,
            [r] if approved(requests, p, r).is_some() && safe_text(&r.comment) => {
                if r.protocol.is_none() {
                    if let Err(e) = split(ufw, r, desired, requests).await {
                        failure = Some(e);
                    }
                } else if rows.len() == 1 {
                    allow(ufw, p, OWNER).await?;
                }
            }
            _ => {}
        }
    }
    for p in initial
        .rules
        .iter()
        .filter_map(Rule::managed)
        .filter(|p| !desired.contains(p))
    {
        let live = scan(ufw).await?;
        match live.rows(&p) {
            Ok(rows) if matches!(rows.as_slice(),[r] if r.managed().is_some()) => {
                ufw.run(&["--force", "delete", "allow", &p.spec(), "comment", OWNER])
                    .await?;
            }
            _ => failure = Some("ownership changed or ambiguous during cleanup"),
        }
    }
    failure.map_or(Ok(()), Err)
}

fn describe(snapshot: &Snapshot, desired: &BTreeSet<Port>, report: &mut Report) -> Result<()> {
    let mut failure = None;
    let mut inspect = desired.clone();
    inspect.extend(snapshot.rules.iter().filter_map(Rule::managed));
    for p in inspect {
        let rows = match snapshot.rows(&p) {
            Ok(rows) => rows,
            Err(e) => {
                failure = Some(e);
                report.conflicts.push(Conflict {
                    rule: format!("unknown {}", p.spec()),
                    comment: String::new(),
                    port: p,
                });
                continue;
            }
        };
        if rows.iter().any(|r| r.managed().is_some()) {
            report.managed_ports.insert(p.clone());
        }
        let external: Vec<_> = rows.iter().filter(|r| r.managed().is_none()).collect();
        if let Some(r) = external.first() {
            let known = external.len() == 1 && safe_text(&r.comment);
            if !known {
                failure = Some("ambiguous or unrepresentable UFW rules")
            }
            report.conflicts.push(Conflict {
                rule: if known {
                    r.summary()
                } else {
                    format!("unknown {}", p.spec())
                },
                comment: if known {
                    r.comment.clone()
                } else {
                    String::new()
                },
                port: p,
            });
        } else if rows.is_empty() || !desired.contains(&p) {
            failure = Some("unexpected managed rule state")
        }
    }
    failure.map_or(Ok(()), Err)
}

async fn reconcile(
    ufw: &mut impl Ufw,
    desired: &BTreeSet<Port>,
    requests: &[Takeover],
    report: &mut Report,
) -> Result<()> {
    for a in requests {
        if !desired.contains(&a.port) {
            report.handled_takeover_ids.insert(a.request_id.clone());
        }
    }
    let status = match ufw.run(&["status"]).await {
        Err("ufw absent") => {
            report.state = "absent";
            return Ok(());
        }
        result => result?,
    };
    match status.lines().next().map(str::trim) {
        Some("Status: inactive") => {
            report.state = "inactive";
            return Ok(());
        }
        Some("Status: active") => report.state = "active",
        _ => return Err("invalid ufw status"),
    }
    let initial = scan(ufw).await?;
    for a in requests {
        if !initial.rows(&a.port).is_ok_and(|rows| {
            rows.iter().any(|r| {
                r.managed().is_none() && approved(std::slice::from_ref(a), &a.port, r).is_some()
            })
        }) {
            report.handled_takeover_ids.insert(a.request_id.clone());
        }
    }
    let result = apply(ufw, &initial, desired, requests).await;
    let live = scan(ufw).await?;
    let verified = describe(&live, desired, report);
    for a in requests {
        if !report
            .conflicts
            .iter()
            .any(|c| c.port == a.port && c.rule == a.rule && c.comment == a.comment)
        {
            report.handled_takeover_ids.insert(a.request_id.clone());
        }
    }
    result.and(verified)
}

use tokio::sync::watch;

pub struct Trigger(watch::Sender<Option<Vec<Takeover>>>);
impl Default for Trigger {
    fn default() -> Self {
        Self(watch::channel(None).0)
    }
}
impl Trigger {
    pub fn set(&self, requests: Option<Vec<Takeover>>) {
        self.0.send_replace(requests);
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Journal {
    last: i64,
    handled: BTreeSet<String>,
}
impl Journal {
    fn load(path: &std::path::Path) -> Result<Self> {
        match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "invalid firewall journal"),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err("cannot read firewall journal"),
        }
    }
    fn save(&mut self, path: &std::path::Path, report: &mut Report, clock: i64) -> Result<()> {
        self.last = clock.max(self.last.checked_add(1).ok_or("invalid firewall clock")?);
        report.reported_at = self.last;
        self.handled
            .extend(report.handled_takeover_ids.iter().cloned());
        crate::transport::atomic(path, &serde_json::to_vec(self).unwrap())
            .map_err(|_| "cannot persist firewall journal")
    }
}

impl Agent {
    pub async fn firewall_loop(&self) {
        let mut rx = self.firewall.0.subscribe();
        let path = std::path::Path::new("local/firewall.json");
        let mut journal = None;
        loop {
            let work = rx.borrow_and_update().clone();
            let Some(requests) = work else {
                if rx.changed().await.is_err() {
                    return;
                }
                continue;
            };
            if journal.is_none() {
                journal = Journal::load(path).ok();
            }
            let success = if let Some(journal) = &mut journal {
                self.firewall_round(&rx, &requests, journal, path).await
            } else {
                false
            };
            if success {
                if rx.changed().await.is_err() {
                    return;
                }
            } else {
                let _ = timeout(Duration::from_secs(15), rx.changed()).await;
            }
        }
    }

    async fn firewall_round(
        &self,
        rx: &watch::Receiver<Option<Vec<Takeover>>>,
        requests: &[Takeover],
        journal: &mut Journal,
        path: &std::path::Path,
    ) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut report = Report::default();
        if !requests.is_empty() {
            journal
                .handled
                .retain(|id| requests.iter().any(|a| a.request_id == *id));
            report.handled_takeover_ids = journal.handled.clone();
        }
        let pending: Vec<_> = requests
            .iter()
            .filter(|a| !journal.handled.contains(&a.request_id))
            .cloned()
            .collect();
        let desired = std::fs::read(self.dir.join("config.json"))
            .ok()
            .and_then(|b| ports::external(&b).ok());
        let result = match desired {
            Some(ports) => timeout(
                Duration::from_secs(25),
                reconcile(&mut System(rx), &ports, &pending, &mut report),
            )
            .await
            .unwrap_or(Err("ufw reconciliation timeout")),
            None => Err("invalid inbound configuration"),
        };
        if let Err(e) = result {
            report.state = "error";
            report.error = e;
        }
        if journal.save(path, &mut report, now()).is_err() {
            return false;
        }
        if rx.has_changed().unwrap_or(true) {
            return false;
        }
        let mut data = serde_json::to_vec(&report).unwrap();
        if report.conflicts.len() > 128
            || report.managed_ports.len() > 128
            || data.len() > 64 * 1024
        {
            report.conflicts.clear();
            report.managed_ports.clear();
            report.state = "error";
            report.error = "firewall report too large";
            data = serde_json::to_vec(&report).unwrap();
        }
        matches!(
            tokio::time::timeout_at(deadline, self.client.post("firewall-status", data, 204)).await,
            Ok(Ok(_))
        ) && result.is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tcp() -> Port {
        Port {
            port: 443,
            protocol: "tcp".into(),
        }
    }

    #[test]
    fn external_inbounds() {
        let ports = ports::external(
            br#"{"api":{"tag":"rpc","listen":"0.0.0.0:1000"},"inbounds":[
            {"tag":"api","port":1001},{"tag":"rpc","port":1002},
            {"listen":"127.99.0.1","port":123},{"listen":"::1","port":124},
            {"listen":"@socket"},{"listen":"/socket"},{"port":443},
            {"port":"53","protocol":"dokodemo-door"},
            {"port":90,"streamSettings":{"network":"quic"}}
        ]}"#,
        )
        .unwrap();
        assert_eq!(
            ports.iter().map(Port::spec).collect::<Vec<_>>(),
            ["53/tcp", "53/udp", "90/udp", "443/tcp"]
        );
        assert!(ports::external(br#"{"inbounds":[{"port":"80:90"}]}"#).is_err());
    }

    #[test]
    fn fingerprints() {
        for line in [
            "allow 443/tcp",
            "allow in proto tcp from any to any port 443",
            "allow to any port 443 proto tcp",
        ] {
            let r = Rule::parse(&format!("ufw {line} comment 'vkit xray 443'")).unwrap();
            assert_eq!(r.comment, "vkit xray 443");
            assert_eq!(r.summary(), "allow 443/tcp");
        }
        assert_eq!(
            Rule::parse(r#"ufw allow 443 comment "x \"y\"""#)
                .unwrap()
                .comment,
            "x \"y\""
        );
        assert_eq!(
            Rule::parse(r"ufw allow 443 comment 'a'\''b'")
                .unwrap()
                .comment,
            "a'b"
        );
        for line in [
            "allow from 10.0.0.0/8 to any port 443",
            "allow in on eth0 to any port 443",
            "allow 80:443/tcp",
            "allow 80,443/tcp",
            "allow 443/sctp",
            "allow 443 comment 'broken",
            "custom 443/tcp",
        ] {
            let snapshot = Snapshot::parse(&format!("ufw {line}"), "Status: active", true).unwrap();
            assert!(snapshot.rows(&tcp()).is_err(), "{line}");
        }
    }

    fn request(rule: &str, comment: &str) -> Takeover {
        Takeover {
            port: tcp(),
            rule: rule.into(),
            comment: comment.into(),
            request_id: "request-1".into(),
        }
    }

    struct Fake {
        status: Result<&'static str>,
        chains: [Vec<Rule>; 2],
        writes: Vec<String>,
        scans: usize,
        change: Option<(usize, usize, Rule)>,
        fail_udp: bool,
    }
    impl Fake {
        fn new(lines: &str) -> Self {
            let rules: Vec<_> = lines
                .lines()
                .map(|s| Rule::parse(&format!("ufw {s}")).unwrap())
                .collect();
            Self {
                status: Ok("Status: active"),
                chains: [rules.clone(), rules],
                writes: vec![],
                scans: 0,
                change: None,
                fail_udp: false,
            }
        }
        async fn sync(&mut self, want: bool, requests: &[Takeover]) -> (Result<()>, Report) {
            let desired = if want {
                BTreeSet::from([tcp()])
            } else {
                BTreeSet::new()
            };
            let mut report = Report::default();
            let result = reconcile(self, &desired, requests, &mut report).await;
            (result, report)
        }
        fn numbered(&self) -> String {
            let mut lines = vec![
                "Status: active".to_owned(),
                "     To                         Action      From".into(),
                "     --                         ------      ----".into(),
            ];
            for (i, chain) in self.chains.iter().enumerate() {
                let v = if i == 0 { "" } else { " (v6)" };
                for r in chain {
                    let log = if r.log.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", r.log)
                    };
                    let comment = if r.comment.is_empty() {
                        String::new()
                    } else {
                        format!(" # {}", r.comment)
                    };
                    lines.push(format!(
                        "[{:2}] {}{v}    {} IN      Anywhere{v}{log}{comment}",
                        lines.len() - 2,
                        r.spec(),
                        r.action.to_uppercase()
                    ));
                }
            }
            lines.join("\n")
        }
    }
    impl Ufw for Fake {
        async fn run(&mut self, args: &[&str]) -> Result<String> {
            match args {
                ["status"] => return self.status.map(str::to_owned),
                ["status", "numbered"] => return Ok(self.numbered()),
                ["show", "added"] => {
                    self.scans += 1;
                    if let Some((n, chain, r)) = &self.change
                        && self.scans == *n
                    {
                        self.chains[*chain][0] = r.clone();
                    }
                    let mut lines = vec![];
                    for r in self.chains.iter().flatten() {
                        let line = format!("ufw {} comment '{}'", r.summary(), r.comment);
                        if !lines.contains(&line) {
                            lines.push(line)
                        }
                    }
                    return Ok(lines.join("\n"));
                }
                _ => self.writes.push(args.join(" ")),
            }
            match args {
                ["allow", spec, rest @ ..] => {
                    if self.fail_udp && *spec == "443/udp" {
                        return Err("ufw command failed");
                    }
                    let mut rule = Rule::parse(&format!("ufw allow {spec}")).unwrap();
                    if let ["comment", c] = rest {
                        rule.comment = (*c).into()
                    }
                    for chain in &mut self.chains {
                        if let Some(old) = chain.iter_mut().find(|r| r.spec() == *spec) {
                            *old = rule.clone()
                        } else {
                            chain.push(rule.clone())
                        }
                    }
                }
                ["--force", "delete", id] => {
                    let i = id.parse::<usize>().unwrap() - 1;
                    let n = self.chains[0].len();
                    if i < n {
                        self.chains[0].remove(i);
                    } else {
                        self.chains[1].remove(i - n);
                    }
                }
                ["--force", "delete", "allow", spec, rest @ ..] => {
                    for chain in &mut self.chains {
                        chain.retain(|r| {
                            !(r.spec() == *spec
                                && r.plain_allow()
                                && (rest.is_empty() || rest == ["comment", &r.comment]))
                        });
                    }
                }
                _ => panic!("{args:?}"),
            }
            Ok(String::new())
        }
    }

    #[tokio::test]
    async fn unavailable_and_inactive() {
        let mut f = Fake::new("");
        for (status, state) in [
            (Err("ufw absent"), "absent"),
            (Ok("Status: inactive"), "inactive"),
        ] {
            f.status = status;
            let (result, r) = f.sync(true, &[]).await;
            result.unwrap();
            assert_eq!(r.state, state);
        }
        f.status = Err("ufw timeout");
        assert!(f.sync(true, &[]).await.0.is_err());
        assert!(f.writes.is_empty());
    }

    #[tokio::test]
    async fn actions_and_logging_require_exact_consent() {
        for rule in [
            "allow 443/tcp",
            "deny 443/tcp",
            "reject 443/tcp",
            "limit 443/tcp",
            "allow log 443/tcp",
            "deny log-all 443/tcp",
        ] {
            let mut f = Fake::new(&format!("{rule} comment 'vkit xray 443'"));
            let (ok, r) = f.sync(true, &[]).await;
            ok.unwrap();
            assert_eq!(r.conflicts[0].rule, rule);
            let (_, r) = f.sync(true, &[request(rule, "old")]).await;
            assert!(r.handled_takeover_ids.contains("request-1"));
            assert!(f.writes.is_empty());
            let (result, r) = f.sync(true, &[request(rule, "vkit xray 443")]).await;
            result.unwrap();
            assert!(r.handled_takeover_ids.contains("request-1") && r.conflicts.is_empty());
            assert!(r.managed_ports.contains(&tcp()));
            assert_eq!(f.writes, ["allow 443/tcp comment raydeck-managed"]);
        }
    }

    #[tokio::test]
    async fn stale_action_removed_port_and_replaced_comment() {
        let mut f = Fake::new("deny 443/tcp comment 'xray'");
        for want in [true, false] {
            let (_, r) = f.sync(want, &[request("allow 443/tcp", "xray")]).await;
            assert!(r.handled_takeover_ids.contains("request-1"));
        }
        let mut changed = Fake::new("allow 443/tcp comment 'xray'");
        changed.change = Some((2, 1, Rule::parse("ufw reject 443/tcp").unwrap()));
        let (result, r) = changed
            .sync(true, &[request("allow 443/tcp", "xray")])
            .await;
        assert!(result.is_err() && !r.conflicts.is_empty());
        assert!(changed.writes.is_empty() && f.writes.is_empty());
    }

    #[tokio::test]
    async fn cleanup_checks_both_families_and_comment() {
        for scan in [1, 2] {
            let mut f = Fake::new("allow 443/tcp comment 'raydeck-managed'");
            f.change = Some((
                scan,
                1,
                Rule::parse("ufw allow 443/tcp comment 'owner'").unwrap(),
            ));
            let (result, r) = f.sync(false, &[]).await;
            assert!(result.is_err() && !r.conflicts.is_empty());
            assert!(f.writes.is_empty());
        }
        let mut f = Fake::new("allow 22/tcp");
        f.sync(true, &[]).await.0.unwrap();
        f.sync(false, &[]).await.0.unwrap();
        assert_eq!(
            f.writes,
            [
                "allow 443/tcp comment raydeck-managed",
                "--force delete allow 443/tcp comment raydeck-managed"
            ]
        );
        assert!(f.chains.iter().all(|c| c.len() == 1 && c[0].port == 22));
        f.run(&["--force", "delete", "allow", "22/tcp"])
            .await
            .unwrap();
        assert!(f.chains.iter().all(Vec::is_empty));
    }

    #[tokio::test]
    async fn dual_protocol_split_and_retry() {
        for comment in ["", "vkit xray 443"] {
            let mut f = Fake::new(&format!("allow 443 comment '{comment}'"));
            let requests = [request("allow 443", comment)];
            f.fail_udp = true;
            let (result, r) = f.sync(true, &requests).await;
            assert!(result.is_err() && r.handled_takeover_ids.is_empty());
            assert!(f.chains.iter().all(|c| c[0].protocol.is_none()));
            f.fail_udp = false;
            let (result, r) = f.sync(true, &requests).await;
            result.unwrap();
            assert!(r.handled_takeover_ids.contains("request-1"));
            for chain in f.chains {
                assert_eq!(chain.len(), 2);
                assert_eq!(chain[0].managed(), Some(tcp()));
                assert_eq!(chain[1].spec(), "443/udp");
                assert_eq!(chain[1].comment, comment);
            }
        }
    }

    #[tokio::test]
    async fn complex_order_or_missing_family_blocks_split() {
        for other in ["deny", "reject", "limit", "allow log"] {
            let mut f = Fake::new(&format!("{other} 443/udp\nallow 443"));
            let (result, r) = f.sync(true, &[request("allow 443", "")]).await;
            assert!(result.is_err() && !r.conflicts.is_empty());
            assert!(f.writes.is_empty());
        }
        let mut f = Fake::new("allow 443\nallow 443/udp");
        f.chains[1].pop();
        assert!(f.sync(true, &[request("allow 443", "")]).await.0.is_err());
        assert!(f.writes.is_empty());
    }

    #[tokio::test]
    async fn no_delete_if_replacement_lost_at_final_scan() {
        let mut f =
            Fake::new("allow 443/tcp comment 'raydeck-managed'\nallow 443 comment 'shared'");
        f.change = Some((5, 1, Rule::parse("ufw deny 443/tcp").unwrap()));
        let (result, report) = f.sync(true, &[request("allow 443", "shared")]).await;
        assert!(result.is_err() && !report.conflicts.is_empty());
        assert!(f.writes.iter().all(|cmd| !cmd.contains("delete")));
        assert!(f.chains.iter().all(|chain| {
            chain
                .iter()
                .any(|r| r.comment == "shared" && r.protocol.is_none())
        }));
    }

    #[tokio::test]
    async fn dual_protocol_approval_preserves_other_external_rule() {
        let mut f = Fake::new("allow 443 comment 'shared'\nallow 443/udp comment 'other'");
        let (result, r) = f.sync(true, &[request("allow 443", "shared")]).await;
        result.unwrap();
        assert!(r.managed_ports.contains(&tcp()));
        assert!(f.chains.iter().all(|chain| {
            chain
                .iter()
                .any(|r| r.comment == "other" && r.spec() == "443/udp")
        }));
        assert_eq!(
            f.writes,
            [
                "allow 443/tcp comment raydeck-managed",
                "--force delete allow 443 comment shared"
            ]
        );
    }

    #[tokio::test]
    async fn unknown_profile_blocks_automatic_allow() {
        struct Profile;
        impl Ufw for Profile {
            async fn run(&mut self, args: &[&str]) -> Result<String> {
                Ok(match args {
                    ["status"] => "Status: active",
                    ["show", "added"] => "ufw deny 'Web TLS'",
                    ["status", "numbered"] => "Status: active\n[ 1] Web TLS DENY IN Anywhere",
                    ["status", "verbose"] => "Status: active\n443/tcp (Web TLS) DENY IN Anywhere",
                    _ => panic!("unexpected mutation {args:?}"),
                }
                .into())
            }
        }
        let mut report = Report::default();
        assert!(
            reconcile(
                &mut Profile,
                &BTreeSet::from([tcp()]),
                &[request("unknown 443/tcp", "")],
                &mut report
            )
            .await
            .is_err()
        );
        assert_eq!(report.conflicts[0].rule, "unknown 443/tcp");
        assert!(report.handled_takeover_ids.contains("request-1"));
    }

    #[tokio::test]
    async fn latest_trigger_and_persistent_clock() {
        let t = Trigger::default();
        let mut rx = t.0.subscribe();
        t.set(Some(vec![]));
        t.set(Some(vec![request("allow 443", "")]));
        assert_eq!(rx.borrow_and_update().as_ref().unwrap().len(), 1);
        t.set(None);
        assert!(rx.has_changed().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("journal");
        let mut j = Journal::load(&path).unwrap();
        let mut r = Report::default();
        r.handled_takeover_ids.insert("req".into());
        j.save(&path, &mut r, 100).unwrap();
        let mut j = Journal::load(&path).unwrap();
        j.save(&path, &mut r, 50).unwrap();
        assert!(j.handled.contains("req"));
        assert_eq!(r.reported_at, 101);
    }
}
