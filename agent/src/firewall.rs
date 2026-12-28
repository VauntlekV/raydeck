use crate::{Agent, now, ports};
use std::net::IpAddr;
mod policy;
use policy::{Desired, Scope, Whitelisted};
pub use policy::{PortPolicy, Work};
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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    whitelisted_ports: Vec<Whitelisted>,
    conflicts: Vec<Conflict>,
    handled_takeover_ids: BTreeSet<String>,
}

trait Ufw {
    fn host_ipv6(&self) -> bool {
        false
    }
    fn ipv6(&self) -> bool {
        true
    }
    async fn run(&mut self, args: &[&str]) -> Result<String>;
}
fn ipv6_enabled(config: &str) -> bool {
    config
        .lines()
        .rev()
        .find_map(|line| {
            let (name, value) = line.split('#').next()?.split_once('=')?;
            (name.trim() == "IPV6").then(|| {
                value
                    .trim()
                    .trim_matches(['\'', '"'])
                    .eq_ignore_ascii_case("yes")
            })
        })
        .unwrap_or(false)
}
struct System<'a>(&'a tokio::sync::watch::Receiver<Option<Work>>);
impl Ufw for System<'_> {
    fn host_ipv6(&self) -> bool {
        match std::fs::read_to_string("/proc/net/if_inet6") {
            Ok(data) => data
                .lines()
                .any(|l| l.split_whitespace().last() != Some("lo")),
            Err(e) => e.kind() != ErrorKind::NotFound,
        }
    }
    fn ipv6(&self) -> bool {
        std::fs::read_to_string("/etc/default/ufw").is_ok_and(|s| ipv6_enabled(&s))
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
    scope: Scope,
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
        let mut scope = Scope::default();
        let (number, proto) = match tail {
            [spec] => spec
                .split_once('/')
                .map_or((*spec, None), |(n, p)| (n, Some(p))),
            _ => {
                let (tail, proto) = match tail {
                    ["proto", p, rest @ ..] => (rest, Some(*p)),
                    _ => (tail, None),
                };
                let (from, tail) = match tail {
                    ["from", src, rest @ ..] => (*src, rest),
                    _ => ("any", tail),
                };
                let (dest, num, proto) = match tail {
                    ["to", dst, "port", n] => (*dst, *n, proto),
                    ["to", dst, "port", n, "proto", p] if proto.is_none() => (*dst, *n, Some(*p)),
                    _ => return None,
                };
                scope = Scope::parse(from, dest)?;
                if scope != Scope::default() && proto.is_none() {
                    return None;
                }
                (num, proto)
            }
        };
        let port = number.parse::<u16>().ok()?;
        if port == 0 || port.to_string() != number || !matches!(proto, None | Some("tcp" | "udp")) {
            return None;
        }
        Some(Self {
            port,
            scope,
            protocol: proto.map(str::to_owned),
            comment,
            action: action.into(),
            log: log.into(),
        })
    }
    fn matches_numbered(&self, v6: bool, body: &str, comment: &str) -> bool {
        let action = format!(" {} IN ", self.action.to_uppercase());
        let log = if self.log.is_empty() {
            String::new()
        } else {
            format!(" ({})", self.log)
        };
        comment == self.comment
            && body
                .strip_suffix(&log)
                .and_then(|s| s.split_once(&action))
                .is_some_and(|(a, b)| self.scope.numbered(&self.spec(), v6, a, b))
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
        if self.scope != Scope::default() {
            return format!(
                "{}{} {}",
                self.action,
                if self.log.is_empty() {
                    String::new()
                } else {
                    format!(" {}", self.log)
                },
                self.scope
                    .args(&Port {
                        port: self.port,
                        protocol: self.protocol.clone().unwrap_or_default()
                    })
                    .join(" ")
            );
        }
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

fn ip_or_cidr(value: &str) -> bool {
    let Some((addr, bits)) = value.split_once('/') else {
        return value.parse::<IpAddr>().is_ok();
    };
    matches!(
        (addr.parse::<IpAddr>(), bits.parse::<u8>()),
        (Ok(IpAddr::V4(_)), Ok(0..=32)) | (Ok(IpAddr::V6(_)), Ok(0..=128))
    )
}

fn touches(line: &str, p: &Port, restricted: bool) -> bool {
    let body = line.split(" comment ").next().unwrap_or(line);
    let words: Vec<_> = body.split_whitespace().collect();
    let (target, permit, interface_only) = if body.starts_with("ufw ") {
        if matches!(
            words.as_slice(),
            ["ufw", "route", ..] | ["ufw", "allow" | "limit" | "deny" | "reject", "out", ..]
        ) {
            return false;
        }
        let permit = matches!(words.get(1), Some(&"allow" | &"limit"));
        let interface_only = match words.as_slice() {
            ["ufw", "allow" | "limit", "in", "on", _, tail @ ..] => match tail {
                [] | ["to", "any"] => true,
                ["from", addr] | ["from", addr, "to", "any"] => {
                    *addr == "any" || addr.parse::<IpAddr>().is_ok()
                }
                _ => false,
            },
            _ => false,
        };
        if permit && words.contains(&"app") {
            return true;
        }
        // A source port does not constrain the destination.
        let target = if let Some(i) = words.iter().position(|w| *w == "to") {
            &words[i + 1..]
        } else {
            &words[..words
                .iter()
                .position(|w| *w == "from")
                .unwrap_or(words.len())]
        };
        (target, permit, interface_only)
    } else {
        let mut actions = words.windows(2).enumerate().filter(|(_, pair)| {
            matches!(
                pair,
                ["ALLOW" | "DENY" | "REJECT" | "LIMIT", "IN" | "OUT" | "FWD"]
            )
        });
        if let Some((i, _)) = actions.next() {
            if actions.next().is_some() {
                return true;
            }
            if words[i + 1] != "IN" {
                return false;
            }
            let target = &words[..i];
            let permit = matches!(words[i], "ALLOW" | "LIMIT");
            let interface_only = matches!(
                target,
                ["Anywhere", "on", _] | ["Anywhere", "(v6)", "on", _]
            );
            // Unknown application names may contain numbers unrelated to their ports.
            if permit && let [prefix @ .., "on", _] = target {
                match prefix.strip_suffix(&["(v6)"]).unwrap_or(prefix) {
                    [_] => {}
                    [addr, _] if ip_or_cidr(addr) => {}
                    _ => return true,
                }
            }
            (target, permit, interface_only)
        } else if restricted {
            return true;
        } else {
            (words.as_slice(), false, false)
        }
    };
    let mut explicit = false;
    let mut tokens = target.iter().copied();
    while let Some(token) = tokens.next() {
        if token == "on" {
            tokens.next();
            continue;
        }
        let (spec, net) = token.split_once('/').unwrap_or((token, ""));
        if spec.parse::<IpAddr>().is_ok() {
            continue;
        }
        for n in spec.split(',') {
            let (a, b) = n.split_once(':').unwrap_or((n, n));
            if let (Ok(lo), Ok(hi)) = (a.parse::<u16>(), b.parse::<u16>()) {
                explicit = true;
                if (lo..=hi).contains(&p.port)
                    && (!matches!(net, "tcp" | "udp") || net == p.protocol)
                {
                    return true;
                }
            }
        }
    }
    // An interface-wide permit can bypass a whitelist, but doesn't own a public port.
    permit && !explicit && (restricted || !interface_only)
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
            let v6 = body.contains("(v6)")
                || body.split_whitespace().any(|s| {
                    s.split('/')
                        .next()
                        .is_some_and(|a| a.parse::<std::net::Ipv6Addr>().is_ok())
                });
            let body = body.split_whitespace().collect::<Vec<_>>().join(" ");
            snapshot.numbered.push((id, v6, body, comment.into()));
        }
        Ok(snapshot)
    }

    fn rows(&self, p: &Port, desired: &Desired) -> Result<Vec<&Rule>> {
        let restricted = desired.restricted.iter().any(|w| w.port == *p);
        if self.unknown.iter().any(|s| touches(s, p, restricted)) {
            return Err("unsupported UFW rule");
        }
        let rules: Vec<_> = self.rules.iter().filter(|r| r.covers(p)).collect();
        for v6 in [false, true] {
            let mut expected: Vec<_> = rules
                .iter()
                .filter(|r| r.scope.family().is_none_or(|f| f == v6))
                .collect();
            let actual: Vec<_> = self
                .numbered
                .iter()
                .filter(|(_, family, body, _)| *family == v6 && touches(body, p, restricted))
                .collect();
            if v6 && !self.ipv6 && actual.is_empty() {
                continue;
            }
            if actual.len() != expected.len() {
                return Err("inconsistent UFW rules or address families");
            }
            // show added merges dual-chain commands and may reorder scoped IPv6 rows.
            let scoped = expected.iter().any(|r| r.scope != Scope::default());
            for (_, _, body, comment) in actual {
                let i = expected
                    .iter()
                    .position(|r| r.matches_numbered(v6, body, comment))
                    .ok_or("inconsistent UFW rules or address families")?;
                if !scoped && i != 0 {
                    return Err("inconsistent UFW rule order");
                }
                expected.remove(i);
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

async fn delete_numbered(ufw: &mut impl Ufw, expected: &Snapshot, ids: Vec<usize>) -> Result<()> {
    for id in ids.into_iter().rev() {
        let live = scan(ufw).await?;
        let row = expected.numbered.get(id - 1).ok_or("rule number missing")?;
        if live.numbered.get(id - 1) != Some(row) {
            return Err("rule changed during takeover");
        }
        ufw.run(&["--force", "delete", &id.to_string()]).await?;
    }
    Ok(())
}

async fn split(
    ufw: &mut impl Ufw,
    old: &Rule,
    desired: &Desired,
    requests: &[Takeover],
) -> Result<()> {
    if !old.plain_allow() || old.comment == OWNER || old.scope != Scope::default() {
        return Err("unsafe dual-protocol rule");
    }
    let pair = ["tcp", "udp"].map(|net| Port {
        port: old.port,
        protocol: net.into(),
    });
    let managed = |p: &Port| desired.ports.contains(p) && approved(requests, p, old).is_some();
    let check = |s: &Snapshot, p: &Port| -> Result<Vec<Rule>> {
        let mut rows = s.rows(p, desired)?;
        if !rows.contains(&old) || rows.iter().any(|r| !r.plain_allow()) {
            return Err("unsafe dual-protocol rule order");
        }
        rows.retain(|r| *r != old);
        if managed(p) {
            if rows.iter().any(|r| r.managed().is_none()) {
                return Err("additional external rule");
            }
        } else if rows.len() > 1 || rows.iter().any(|r| r.scope != Scope::default()) {
            return Err("unsafe dual-protocol rule order");
        }
        Ok(rows.into_iter().cloned().collect())
    };
    let initial = scan(ufw).await?;
    let mut replacements = vec![];
    for p in &pair {
        let current = check(&initial, p)?;
        let expected = if managed(p) {
            desired.rules[p]
                .iter()
                .cloned()
                .map(|scope| (scope, OWNER.to_owned()))
                .collect::<Vec<_>>()
        } else {
            let comment = current
                .first()
                .filter(|r| r.managed().is_none() || desired.ports.contains(p))
                .unwrap_or(old)
                .comment
                .clone();
            vec![(Scope::default(), comment)]
        };
        replacements.push((p, current, expected));
    }
    let present = |rows: &[Rule], (scope, comment): &(Scope, String)| {
        rows.iter()
            .any(|r| r.scope == *scope && r.comment == *comment)
    };
    for (p, previous, expected) in &replacements {
        if expected.iter().all(|item| present(previous, item)) {
            continue;
        }
        if check(&scan(ufw).await?, p)? != *previous {
            return Err("rule changed during takeover");
        }
        for (scope, comment) in expected.iter().filter(|item| !present(previous, item)) {
            if scope == &Scope::default() {
                allow(ufw, p, comment).await?
            } else {
                scoped_allow(ufw, p, scope).await?
            }
        }
    }
    let live = scan(ufw).await?;
    for (p, _, expected) in &replacements {
        let rows = check(&live, p)?;
        if !expected.iter().all(|item| present(&rows, item)) {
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
        delete_numbered(ufw, &live, ids).await?;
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

async fn scoped_allow(ufw: &mut impl Ufw, p: &Port, scope: &Scope) -> Result<()> {
    let spec = scope.args(p);
    let mut args = vec!["allow"];
    args.extend(spec.iter().map(String::as_str));
    args.extend(["comment", OWNER]);
    ufw.run(&args).await?;
    Ok(())
}

async fn remove_rule(ufw: &mut impl Ufw, live: &Snapshot, p: &Port, rule: &Rule) -> Result<()> {
    if rule.managed().is_some() {
        let spec = rule.scope.args(p);
        let mut args = vec!["--force", "delete", "allow"];
        args.extend(spec.iter().map(String::as_str));
        args.extend(["comment", OWNER]);
        ufw.run(&args).await?;
    } else {
        // Delete only the freshly verified, explicitly approved external rows.
        let mut ids = vec![];
        for v6 in [false, true] {
            if rule.scope.family().is_some_and(|f| f != v6) || v6 && !live.ipv6 {
                continue;
            }
            let id = live
                .numbered
                .iter()
                .find(|(_, family, body, comment)| {
                    *family == v6 && rule.matches_numbered(v6, body, comment)
                })
                .ok_or("rule number missing")?
                .0;
            ids.push(id);
        }
        ids.sort_unstable();
        delete_numbered(ufw, live, ids).await?;
    }
    Ok(())
}

async fn apply(
    ufw: &mut impl Ufw,
    initial: &Snapshot,
    desired: &Desired,
    requests: &[Takeover],
) -> Result<()> {
    let mut cleanup = vec![];
    let mut split_ports = BTreeSet::new();
    for (p, wanted) in &desired.rules {
        let Ok(before) = initial.rows(p, desired) else {
            continue;
        };
        let external: Vec<_> = before
            .iter()
            .copied()
            .filter(|r| r.managed().is_none())
            .collect();
        let takeover = match external.as_slice() {
            [] => None,
            [r] if approved(requests, p, r).is_some() && safe_text(&r.comment) => Some(*r),
            _ => continue,
        };
        if let Some(old) = takeover
            && old.protocol.is_none()
        {
            if !split_ports.insert(p.port) {
                continue;
            }
            if scan(ufw).await?.rows(p, desired)? != before {
                return Err("rule changed during takeover");
            }
            split(ufw, old, desired, requests).await?;
            continue;
        }
        let missing: Vec<_> = wanted
            .iter()
            .filter(|scope| {
                !before
                    .iter()
                    .any(|r| r.managed().is_some() && r.scope == **scope)
            })
            .collect();
        if !missing.is_empty() {
            let live = scan(ufw).await?;
            if live.rows(p, desired)? != before {
                return Err("rule changed during reconciliation");
            }
            for scope in missing {
                scoped_allow(ufw, p, scope).await?;
            }
        }
        if let Some(old) = takeover
            && !wanted.contains(&old.scope)
        {
            cleanup.push((p.clone(), old))
        }
    }
    for old in &initial.rules {
        if let Some(p) = old.managed()
            && !desired
                .rules
                .get(&p)
                .is_some_and(|w| w.contains(&old.scope))
        {
            cleanup.push((p, old));
        }
    }
    for (p, old) in cleanup {
        let live = scan(ufw).await?;
        let rows = live.rows(&p, desired)?;
        if rows.iter().filter(|r| ***r == *old).count() != 1
            || rows.iter().any(|r| r.managed().is_none() && **r != *old)
        {
            return Err("ownership changed or ambiguous during cleanup");
        }
        if let Some(wanted) = desired.rules.get(&p)
            && !wanted.iter().all(|scope| {
                rows.iter()
                    .any(|r| r.managed().is_some() && r.scope == *scope)
            })
        {
            return Err("replacement rule missing");
        }
        remove_rule(ufw, &live, &p, old).await?;
    }
    Ok(())
}

fn describe(snapshot: &Snapshot, desired: Desired, report: &mut Report) -> Result<()> {
    let mut failure = None;
    let mut inspect = desired.ports.clone();
    inspect.extend(snapshot.rules.iter().filter_map(Rule::managed));
    for p in inspect {
        let rows = match snapshot.rows(&p, &desired) {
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
            let known = external.len() == 1 && safe_text(&r.comment) && safe_text(&r.summary());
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
        } else if !desired.rules.get(&p).is_some_and(|wanted| {
            rows.len() == wanted.len()
                && wanted
                    .iter()
                    .all(|scope| rows.iter().any(|r| r.scope == *scope))
        }) {
            failure = Some("unexpected managed rule state")
        } else {
            report.managed_ports.insert(p);
        }
    }
    if failure.is_none() {
        report.whitelisted_ports = desired
            .restricted
            .into_iter()
            .filter(|w| !report.conflicts.iter().any(|c| c.port == w.port))
            .collect();
    }
    failure.map_or(Ok(()), Err)
}

async fn coverage(ufw: &mut impl Ufw, desired: &Desired) -> Result<()> {
    if desired.restricted.is_empty() {
        return Ok(());
    }
    let verbose = ufw.run(&["status", "verbose"]).await?;
    let incoming = verbose
        .lines()
        .find_map(|line| line.trim().strip_prefix("Default:"))
        .and_then(|s| s.split(',').next())
        .map(str::trim);
    if !matches!(incoming, Some("deny (incoming)" | "reject (incoming)")) {
        return Err("ufw default incoming policy must be deny or reject");
    }
    if !ufw.ipv6() && (desired.requires_ipv6 || desired.wildcard && ufw.host_ipv6()) {
        return Err("ufw ipv6 disabled for restricted listener");
    }
    Ok(())
}
async fn reconcile(
    ufw: &mut impl Ufw,
    desired: Desired,
    requests: &[Takeover],
    report: &mut Report,
) -> Result<()> {
    for a in requests {
        if !desired.ports.contains(&a.port) {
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
        if !initial.rows(&a.port, &desired).is_ok_and(|rows| {
            rows.iter().any(|r| {
                r.managed().is_none() && approved(std::slice::from_ref(a), &a.port, r).is_some()
            })
        }) {
            report.handled_takeover_ids.insert(a.request_id.clone());
        }
    }
    if let Err(e) = coverage(ufw, &desired).await {
        report.whitelisted_ports.clear();
        report.state = "error";
        report.error = e;
        return Err(e);
    }
    let result = apply(ufw, &initial, &desired, requests).await;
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

pub struct Trigger(watch::Sender<Option<Work>>);
impl Default for Trigger {
    fn default() -> Self {
        Self(watch::channel(None).0)
    }
}
impl Trigger {
    pub fn pause(&self) -> Option<Work> {
        self.0.send_replace(None)
    }

    pub fn set(&self, requests: Option<Work>) {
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

fn cache_ttl(state: &str) -> Duration {
    Duration::from_secs(if state == "active" { 300 } else { 60 })
}
type LastSync = (
    BTreeSet<ports::ExternalEndpoint>,
    Work,
    tokio::time::Instant,
);
fn unchanged(
    last: &Option<LastSync>,
    endpoints: &Option<BTreeSet<ports::ExternalEndpoint>>,
    work: &Work,
) -> bool {
    let (Some((old, prior, expires)), Some(next)) = (last, endpoints) else {
        return false;
    };
    tokio::time::Instant::now() < *expires
        && old == next
        && prior.policies == work.policies
        && (work.takeovers.is_empty() || work.takeovers == prior.takeovers)
}

impl Agent {
    pub async fn firewall_loop(&self) {
        let mut rx = self.firewall.0.subscribe();
        let path = std::path::Path::new("local/firewall.json");
        let mut journal = None;
        let mut last = None;
        loop {
            let work = rx.borrow_and_update().clone();
            let Some(work) = work else {
                last = None;
                if rx.changed().await.is_err() {
                    return;
                }
                continue;
            };
            if journal.is_none() {
                journal = Journal::load(path).ok();
            }
            let success = if let Some(journal) = &mut journal {
                self.firewall_round(&rx, work, journal, path, &mut last)
                    .await
            } else {
                false
            };
            if success && let Some((_, _, expires)) = &last {
                if matches!(
                    tokio::time::timeout_at(*expires, rx.changed()).await,
                    Ok(Err(_))
                ) {
                    return;
                }
            } else {
                let _ = timeout(Duration::from_secs(15), rx.changed()).await;
            }
        }
    }

    async fn firewall_round(
        &self,
        rx: &watch::Receiver<Option<Work>>,
        work: Work,
        journal: &mut Journal,
        path: &std::path::Path,
        last: &mut Option<LastSync>,
    ) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let requests = &work.takeovers;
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
            .and_then(|b| ports::external_endpoints(&b).ok());
        if unchanged(last, &desired, &work) {
            return true;
        }
        *last = None;
        let result = match desired
            .as_ref()
            .ok_or("invalid inbound configuration")
            .and_then(|e| Desired::build(e, &work.policies, System(rx).ipv6()))
        {
            Ok(ports) => timeout(
                Duration::from_secs(25),
                reconcile(&mut System(rx), ports, &pending, &mut report),
            )
            .await
            .unwrap_or(Err("ufw reconciliation timeout")),
            Err(e) => Err(e),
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
            || report.whitelisted_ports.len() > 128
            || data.len() > 4 << 20
        {
            report.conflicts.clear();
            report.managed_ports.clear();
            report.whitelisted_ports.clear();
            report.state = "error";
            report.error = "firewall report too large";
            data = serde_json::to_vec(&report).unwrap();
        }
        let success = matches!(
            tokio::time::timeout_at(deadline, self.client.post("firewall-status", data, 204)).await,
            Ok(Ok(_))
        ) && result.is_ok()
            && report.state != "error";
        if success {
            *last = desired.map(|d| {
                (
                    d,
                    work,
                    tokio::time::Instant::now() + cache_ttl(report.state),
                )
            });
        }
        success
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ordinary(want: bool) -> Desired {
        let endpoints = if want {
            BTreeSet::from([ports::ExternalEndpoint {
                port: 443,
                protocol: "tcp".into(),
                listen_ip: None,
                managed_exit: false,
            }])
        } else {
            BTreeSet::new()
        };
        Desired::build(&endpoints, &[], true).unwrap()
    }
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
            {"port":90,"streamSettings":{"network":"quic"}},
 {"port":100,"protocol":"shadowsocks","settings":{"network":"tcp,udp"}},
 {"port":101,"protocol":"hysteria","streamSettings":{"network":"hysteria"}},
 {"port":101,"protocol":"trojan"},{"port":102,"protocol":"vmess"},{"port":103,"protocol":"vless"}
        ]}"#,
        )
        .unwrap();
        assert_eq!(
            ports.iter().map(Port::spec).collect::<Vec<_>>(),
            [
                "53/tcp", "53/udp", "90/udp", "100/tcp", "100/udp", "101/tcp", "101/udp",
                "102/tcp", "103/tcp", "443/tcp"
            ]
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
            assert!(snapshot.rows(&tcp(), &ordinary(true)).is_err(), "{line}");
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
        verbose: &'static str,
        host_v6: bool,
        status: Result<&'static str>,
        chains: [Vec<Rule>; 2],
        writes: Vec<String>,
        scans: usize,
        change: Option<(usize, usize, Rule)>,
        fail_udp: bool,
        ipv6: bool,
    }
    impl Fake {
        fn new(lines: &str) -> Self {
            let rules: Vec<_> = lines
                .lines()
                .map(|s| Rule::parse(&format!("ufw {s}")).unwrap())
                .collect();
            Self {
                verbose: "Status: active\nDefault: deny (incoming), allow (outgoing)",
                host_v6: false,
                status: Ok("Status: active"),
                chains: [rules.clone(), rules],
                writes: vec![],
                scans: 0,
                change: None,
                fail_udp: false,
                ipv6: true,
            }
        }
        async fn sync(&mut self, want: bool, requests: &[Takeover]) -> (Result<()>, Report) {
            let desired = ordinary(want);
            let mut report = Report::default();
            let result = reconcile(self, desired, requests, &mut report).await;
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
                        "[{:2}] {}{}{v}    {} IN      {}{v}{log}{comment}",
                        lines.len() - 2,
                        r.scope.to.map(|ip| format!("{ip} ")).unwrap_or_default(),
                        r.spec(),
                        r.action.to_uppercase(),
                        r.scope.from.as_deref().unwrap_or("Anywhere")
                    ));
                }
            }
            lines.join("\n")
        }
    }
    impl Ufw for Fake {
        fn host_ipv6(&self) -> bool {
            self.host_v6
        }
        fn ipv6(&self) -> bool {
            self.ipv6
        }
        async fn run(&mut self, args: &[&str]) -> Result<String> {
            match args {
                ["status"] => return self.status.map(str::to_owned),
                ["status", "verbose"] => return Ok(self.verbose.into()),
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
                ["allow", spec, ..] => {
                    if self.fail_udp && *spec == "443/udp" {
                        return Err("ufw command failed");
                    }
                    let mut args = args;
                    let mut comment = "";
                    if let [head @ .., "comment", c] = args {
                        args = head;
                        comment = c;
                    }
                    let mut rule = Rule::parse(&format!("ufw {}", args.join(" "))).unwrap();
                    rule.comment = comment.to_string();
                    for (i, chain) in self.chains.iter_mut().enumerate() {
                        if i == 1 && !self.ipv6
                            || rule.scope.family().is_some_and(|v| v != (i == 1))
                        {
                            continue;
                        }
                        if let Some(old) = chain
                            .iter_mut()
                            .find(|r| r.spec() == rule.spec() && r.scope == rule.scope)
                        {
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
                ["--force", "delete", "allow", "proto", ..] => {
                    let rule = Rule::parse(&format!("ufw {}", args[2..].join(" "))).unwrap();
                    for chain in &mut self.chains {
                        chain.retain(|r| r != &rule);
                    }
                }
                ["--force", "delete", "allow", spec, rest @ ..] => {
                    for chain in &mut self.chains {
                        chain.retain(|r| {
                            !(r.spec() == *spec
                                && r.scope == Scope::default()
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

    fn restricted(listen: &str, sources: &[&str], ipv6: bool) -> Desired {
        let endpoints = BTreeSet::from([ports::ExternalEndpoint {
            port: 443,
            protocol: "tcp".into(),
            listen_ip: listen.parse().ok(),
            managed_exit: true,
        }]);
        let p: PortPolicy = serde_json::from_value(
            serde_json::json!({"port":443,"protocol":"tcp","restricted":true,"sources":sources}),
        )
        .unwrap();
        Desired::build(&endpoints, &[p], ipv6).unwrap()
    }
    #[test]
    fn exact_listener_and_cached_work() {
        let endpoints = ports::external_endpoints(
            br#"{"inbounds":[{"port":443,"listen":"1.1.1.1"},{"port":443,"listen":"1.1.1.2"}]}"#,
        )
        .unwrap();
        let policies = serde_json::from_value(serde_json::json!([
        {"port":443,"protocol":"tcp","restricted":true,"sources":["2.2.2.2","2600::2"]},
        {"port":443,"protocol":"tcp","restricted":true,"listenIp":"1.1.1.1","sources":["3.3.3.3"]}
        ]))
        .unwrap();
        let mut work = Work {
            policies,
            takeovers: vec![],
        };
        let d = Desired::build(&endpoints, &work.policies, true).unwrap();
        let rules = &d.rules[&tcp()];
        assert_eq!(rules.len(), 2);
        assert!(rules.contains(&Scope::parse("3.3.3.3", "1.1.1.1").unwrap()));
        assert!(rules.contains(&Scope::parse("2.2.2.2", "1.1.1.2").unwrap()));
        let now = tokio::time::Instant::now();
        for (state, ttl) in [("active", 300), ("absent", 60), ("inactive", 60)] {
            assert_eq!(cache_ttl(state).as_secs(), ttl)
        }
        let expired = Some((endpoints.clone(), work.clone(), now));
        assert!(!unchanged(&expired, &Some(endpoints.clone()), &work));
        let last = Some((endpoints.clone(), work.clone(), now + cache_ttl("active")));
        let next = Some(endpoints);
        assert!(unchanged(&last, &next, &work));
        assert!(!unchanged(&None, &next, &work));
        assert!(!unchanged(&last, &Some(BTreeSet::new()), &work));
        work.takeovers.push(request("allow 443", "external"));
        assert!(!unchanged(&last, &next, &work));
        work.takeovers.clear();
        work.policies.clear();
        assert!(!unchanged(&last, &next, &work));
    }
    #[test]
    fn parse_families() {
        let s=Snapshot::parse("ufw allow proto tcp from 2001:db8::1 to 2600::1 port 443 comment 'raydeck-managed'\nufw allow from 10.0.2.7/24 to any port 443 proto tcp comment 'raydeck-managed'",
 "Status: active\n[ 1] 443/tcp ALLOW IN 10.0.2.0/24 # raydeck-managed\n[ 2] 2600::1 443/tcp ALLOW IN 2001:0db8::1 # raydeck-managed",true).unwrap();
        assert_eq!(s.rows(&tcp(), &ordinary(true)).unwrap().len(), 2);
        for bad in ["::/0", "0.0.0.0/0", "::1", "fe80::1%eth0"] {
            assert!(Scope::parse(bad, "any").is_none())
        }
    }
    #[tokio::test]
    async fn whitelist_changes() {
        let mut f = Fake::new("allow 443/tcp comment 'raydeck-managed'");
        for sources in [
            vec!["1.2.3.4", "2600::1"],
            vec!["5.6.7.8", "2600::2"],
            vec![],
        ] {
            f.writes.clear();
            let mut report = Report::default();
            reconcile(&mut f, restricted("", &sources, true), &[], &mut report)
                .await
                .unwrap();
            assert_eq!(report.whitelisted_ports.len(), 1);
            assert_eq!(
                serde_json::to_value(&report).unwrap()["whitelistedPorts"][0]["sources"],
                serde_json::json!(sources)
            );
            assert!(report.managed_ports.contains(&tcp()));
            assert_eq!(f.chains[0].len() + f.chains[1].len(), sources.len());
            assert!(
                f.writes[..sources.len()]
                    .iter()
                    .all(|s| s.starts_with("allow proto"))
            );
            assert!(
                f.writes[sources.len()..]
                    .iter()
                    .all(|s| s.starts_with("--force delete"))
            );
        }
        assert!(f.chains.iter().all(Vec::is_empty));
        reconcile(
            &mut f,
            restricted("2600::8", &["1.1.1.1", "2600::1"], true),
            &[],
            &mut Report::default(),
        )
        .await
        .unwrap();
        assert!(f.chains[0].is_empty());
        assert_eq!(f.chains[1][0].scope.to, Some("2600::8".parse().unwrap()));
        f.writes.clear();
        f.sync(true, &[]).await.0.unwrap();
        assert_eq!(f.writes[0], "allow 443/tcp comment raydeck-managed");
        assert!(f.writes[1].starts_with("--force delete"));
        assert!(
            f.chains
                .iter()
                .all(|c| c.len() == 1 && c[0].scope == Scope::default())
        );
    }
    #[tokio::test]
    async fn split_whitelist_takeover() {
        let mut f = Fake::new("allow 443 comment 'shared'");
        let mut report = Report::default();
        reconcile(
            &mut f,
            restricted("", &["8.8.8.8", "2600::1"], true),
            &[request("allow 443", "shared")],
            &mut report,
        )
        .await
        .unwrap();
        assert_eq!(report.whitelisted_ports.len(), 1);
        assert!(f.chains.iter().all(|chain| {
            chain.len() == 2
                && chain
                    .iter()
                    .any(|r| r.spec() == "443/udp" && r.comment == "shared")
                && chain
                    .iter()
                    .any(|r| r.managed() == Some(tcp()) && r.scope.from.is_some())
        }));
        assert!(f.writes.last().unwrap().contains("delete"));
    }
    #[tokio::test]
    async fn whitelist_takeover() {
        let mut f = Fake::new("allow 443/tcp comment 'other'");
        let mut report = Report::default();
        reconcile(&mut f, restricted("", &["1.1.1.1"], true), &[], &mut report)
            .await
            .unwrap();
        assert!(
            f.writes.is_empty()
                && report.whitelisted_ports.is_empty()
                && report.conflicts.len() == 1
        );
        reconcile(
            &mut f,
            restricted("", &["1.1.1.1"], true),
            &[request("allow 443/tcp", "other")],
            &mut Report::default(),
        )
        .await
        .unwrap();
        assert!(f.writes[0].starts_with("allow proto tcp from 1.1.1.1"));
        assert_eq!(f.chains[0].len(), 1);
        assert!(f.chains[1].is_empty());
        f.ipv6 = false;
        let mut report = Report::default();
        let result = reconcile(
            &mut f,
            restricted("", &["2600::1", "1.1.1.1"], false),
            &[],
            &mut report,
        )
        .await;
        assert_eq!(result, Err("ufw ipv6 disabled for restricted listener"));
        assert!(report.whitelisted_ports.is_empty());
        assert_eq!(report.state, "error");
    }
    #[tokio::test]
    async fn drift_between_numbered_deletes() {
        for replacement in [
            "ufw allow 22/tcp comment ssh",
            "ufw allow 443/tcp comment changed",
        ] {
            let mut f = Fake::new("allow 443/tcp comment old");
            let snapshot = scan(&mut f).await.unwrap();
            f.change = Some((3, 0, Rule::parse(replacement).unwrap()));
            assert_eq!(
                delete_numbered(&mut f, &snapshot, vec![1, 2]).await,
                Err("rule changed during takeover")
            );
            assert_eq!(f.writes, ["--force delete 2"]);
            assert_eq!(f.chains[0][0], Rule::parse(replacement).unwrap());
        }
    }
    #[test]
    fn interface_permits_only_block_whitelists_or_explicit_ports() {
        let added = "ufw allow in on wg-mesh from 10.77.68.1 comment 'wg-mesh peer'";
        let numbered =
            "Status: active\n[ 1] Anywhere on wg-mesh   ALLOW IN   10.77.68.1 # wg-mesh peer";
        for (commands, status) in [(added, numbered), (added, "Status: active"), ("", numbered)] {
            let snapshot = Snapshot::parse(commands, status, true).unwrap();
            assert!(snapshot.rows(&tcp(), &ordinary(true)).unwrap().is_empty());
            let mut report = Report::default();
            assert!(describe(&snapshot, restricted("", &[], true), &mut report).is_err());
            assert!(report.whitelisted_ports.is_empty());
        }
        for line in [
            "ufw allow from any",
            "ufw allow from 1.2.3.4",
            "Anywhere ALLOW IN Anywhere",
            "Anywhere ALLOW IN 1.2.3.4",
            "ufw allow in on wg-mesh to any port 443",
            "443/tcp on wg-mesh ALLOW IN Anywhere",
        ] {
            for restricted in [false, true] {
                assert!(touches(line, &tcp(), restricted), "{line}");
            }
        }
    }

    #[test]
    fn interface_names_are_not_directions() {
        for iface in ["OUT", "FWD", "out"] {
            let added = format!("ufw allow in on {iface} from 10.77.68.1");
            let numbered = format!("Anywhere on {iface} ALLOW IN 10.77.68.1");
            for line in [&added, &numbered] {
                assert!(touches(line, &tcp(), true));
                assert!(!touches(line, &tcp(), false));
            }
            let snapshot =
                Snapshot::parse(&added, &format!("Status: active\n[ 1] {numbered}"), true).unwrap();
            let mut report = Report::default();
            assert!(describe(&snapshot, restricted("", &[], true), &mut report).is_err());
            assert!(report.whitelisted_ports.is_empty());
        }
        for action in ["ALLOW", "LIMIT", "DENY", "REJECT"] {
            assert!(!touches(
                &format!("ufw {} out on eth0 to any port 443", action.to_lowercase()),
                &tcp(),
                true
            ));
            for direction in ["OUT", "FWD"] {
                assert!(!touches(
                    &format!("443/tcp {action} {direction} Anywhere"),
                    &tcp(),
                    true
                ));
            }
        }
    }

    #[test]
    fn interface_targets_match_only_their_ports() {
        let ssh = Port { port: 22, ..tcp() };
        for (addr, ports, suffix) in [
            ("10.77.68.2", "22", ""),
            ("2001:db8::2", "22", ""),
            ("10.77.68.0/24", "20:25", ""),
            ("2001:db8::/64", "20:25", " (v6)"),
        ] {
            let added = format!("ufw allow in on wg-mesh to {addr} port {ports} proto tcp");
            let numbered = format!(
                "Status: active\n[ 1] {addr} {ports}/tcp{suffix} on wg-mesh ALLOW IN Anywhere"
            );
            let snapshot = Snapshot::parse(&added, &numbered, true).unwrap();
            assert!(snapshot.rows(&tcp(), &ordinary(true)).unwrap().is_empty());
            assert!(
                snapshot
                    .rows(&tcp(), &restricted("", &[], true))
                    .unwrap()
                    .is_empty()
            );
            assert!(snapshot.rows(&ssh, &ordinary(true)).is_err());
            assert!(touches(&snapshot.numbered[0].2, &ssh, false));
        }
        let snapshot = Snapshot::parse(
            "ufw allow in on wg-mesh to any app 'Nginx HTTPS'",
            "Status: active\n[ 1] Nginx HTTPS on wg-mesh ALLOW IN Anywhere",
            true,
        )
        .unwrap();
        assert!(snapshot.rows(&tcp(), &ordinary(true)).is_err());
    }

    #[test]
    fn restricted_rejects_ambiguous_numbered_directions() {
        for line in [
            "Anywhere on wg-mesh ALLOW IN ALLOW OUT",
            "Anywhere on wg-mesh ALLOW",
        ] {
            let snapshot =
                Snapshot::parse("", &format!("Status: active\n[ 1] {line}"), true).unwrap();
            assert!(
                snapshot.rows(&tcp(), &restricted("", &[], true)).is_err(),
                "{line}"
            );
        }
    }

    #[test]
    fn only_known_interface_wide_permits_are_exempt() {
        for line in [
            "ufw allow in on wg-mesh to any app 'Nginx HTTPS'",
            "Nginx HTTPS on wg-mesh ALLOW IN Anywhere",
            "Web 80 on wg-mesh ALLOW IN Anywhere",
            "ufw allow in on wg-mesh to any app 80",
            "ufw allow in on wg-mesh to any port https",
            "ufw allow in on wg-mesh from bogus",
            "ufw allow in on wg-mesh to any port 443",
            "443/tcp on wg-mesh ALLOW IN Anywhere",
        ] {
            assert!(touches(line, &tcp(), false), "{line}");
        }
        for line in [
            "Anywhere (v6) on wg-mesh ALLOW IN Anywhere (v6)",
            "ufw limit in on wg-mesh from 2001:db8::1 to any",
            "ufw allow in on wg-mesh to any",
        ] {
            assert!(!touches(line, &tcp(), false), "{line}");
            assert!(touches(line, &tcp(), true), "{line}");
        }
    }

    #[test]
    fn broad_inbound_permits_conflict() {
        for line in [
            "ufw allow from 0.0.0.0/0",
            "ufw allow from 10.0.0.0/8 to any",
            "ufw allow in on eth0",
            "ufw allow in on 22",
            "ufw allow to 10.0.0.1",
            "ufw limit from 2001:db8::/64",
            "ufw allow from any port 22 to any",
            "10.0.0.1 ALLOW IN Anywhere",
            "2001:db8::1 ALLOW IN Anywhere (v6)",
            "Anywhere on eth0 ALLOW IN Anywhere",
            "Anywhere (v6) LIMIT IN Anywhere (v6)",
        ] {
            let numbered = if line.starts_with("ufw ") {
                String::new()
            } else {
                format!("\n[1] {line}")
            };
            let snapshot =
                Snapshot::parse(line, &format!("Status: active{numbered}"), true).unwrap();
            let mut report = Report::default();
            assert!(
                describe(&snapshot, restricted("", &[], true), &mut report).is_err(),
                "{line}"
            );
            assert!(!report.conflicts.is_empty() && report.whitelisted_ports.is_empty());
        }
        for line in [
            "22/tcp ALLOW IN Anywhere",
            "10.0.0.1 22/tcp ALLOW IN Anywhere",
            "22:80/tcp LIMIT IN Anywhere",
            "ufw allow in on eth0 to any port 22",
            "ufw allow out on eth0",
            "ufw route allow from any",
            "ufw deny from any",
        ] {
            assert!(!touches(line, &tcp(), true), "{line}");
        }
    }

    #[tokio::test]
    async fn restricted_coverage() {
        assert!(ipv6_enabled("IPV6=no\nIPV6=\"yes\" # enabled"));
        assert!(!ipv6_enabled("IPV6=yes\nIPV6='no'"));
        assert!(!ipv6_enabled(""));
        let mut f = Fake::new("");
        for verbose in [
            "Status: active",
            "Default: allow (incoming), deny (outgoing)",
            "Default: deny (outgoing)",
        ] {
            f.verbose = verbose;
            let mut report = Report::default();
            let err = reconcile(&mut f, restricted("", &["1.1.1.1"], true), &[], &mut report)
                .await
                .unwrap_err();
            assert!(f.writes.is_empty());
            assert_eq!(err, "ufw default incoming policy must be deny or reject");
            assert_eq!(report.state, "error");
            assert!(report.whitelisted_ports.is_empty());
        }
        f.verbose = "Status: active\nDefault: reject (incoming), allow (outgoing)";
        f.ipv6 = false;
        for (host, listen, fail) in [
            (false, "2600::1", true),
            (true, "", true),
            (false, "", false),
            (true, "1.1.1.1", false),
        ] {
            f.host_v6 = host;
            let mut report = Report::default();
            let result = reconcile(&mut f, restricted(listen, &[], false), &[], &mut report).await;
            assert_eq!(result.is_err(), fail);
            assert_eq!(report.whitelisted_ports.is_empty(), fail);
            if fail {
                assert_eq!(report.error, "ufw ipv6 disabled for restricted listener")
            }
        }
    }
    #[tokio::test]
    async fn orphan_exit_never_opens() {
        let endpoints = ports::external_endpoints(
            br#"{"inbounds":[{"tag":"raydeck-exit-in:old","port":443},{"tag":"edge","port":80}]}"#,
        )
        .unwrap();
        let mut f = Fake::new("allow 443/tcp comment raydeck-managed");
        for policies in [
            serde_json::json!([]),
            serde_json::json!([{"port":444,"protocol":"tcp","restricted":false}]),
            serde_json::json!([{"port":443,"protocol":"tcp","listenIp":"1.2.3.4","restricted":false}]),
            serde_json::json!([{"port":443,"protocol":"tcp","restricted":false}]),
        ] {
            let rules: Vec<PortPolicy> = serde_json::from_value(policies.clone()).unwrap();
            let mut report = Report::default();
            reconcile(
                &mut f,
                Desired::build(&endpoints, &rules, true).unwrap(),
                &[],
                &mut report,
            )
            .await
            .unwrap();
            let open = policies[0]["port"] == 443 && policies[0]["listenIp"].is_null();
            assert_eq!(report.whitelisted_ports.is_empty(), open);
            assert!(
                f.chains
                    .iter()
                    .all(|c| c.iter().any(|r| r.port == 80)
                        && c.iter().any(|r| r.port == 443) == open)
            );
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
                ordinary(true),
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
        t.set(Some(Work::default()));
        t.set(Some(Work {
            takeovers: vec![request("allow 443", "")],
            policies: vec![],
        }));
        assert_eq!(rx.borrow_and_update().as_ref().unwrap().takeovers.len(), 1);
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
