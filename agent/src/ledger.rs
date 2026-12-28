use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Datelike, Months, TimeDelta};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    net::IpAddr,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
};
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub assignment: String,
    pub tag: String,
    pub exit: String,
    pub version: i64,
    pub opened: i64,
    pub expires: i64,
    pub quota: i64,
    pub override_start: i64,
    pub override_bytes: i64,
    pub ip_limit: i64,
    pub paused: bool,
    pub revoked: bool,
}
#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Inbound {
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub method: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub listen: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub post_auth: bool,
    pub tag: String,
    pub exit: String,
    #[serde(default)]
    pub flow: String,
    #[serde(default)]
    pub level: u32,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub port: u16,
    pub inbounds: Vec<Inbound>,
    #[serde(skip)]
    pub config_dir: std::path::PathBuf,
    #[serde(default)]
    clients: Vec<()>,
    #[serde(default)]
    grants: Vec<()>,
}
impl Config {
    pub fn load(path: &str) -> Result<Self> {
        let meta = fs::metadata(path)?;
        ensure!(
            meta.is_file() && meta.permissions().mode() & 0o077 == 0 && meta.len() <= 1 << 20,
            "expected private managed config"
        );
        let mut c: Self = serde_json::from_slice(&fs::read(path)?)?;
        c.config_dir = std::env::var_os("RAYDECK_CONFIG_DIR")
            .unwrap_or_default()
            .into();
        ensure!(
            c.port != 0 && !c.inbounds.is_empty() && c.clients.is_empty() && c.grants.is_empty()
        );
        for (n, i) in c.inbounds.iter().enumerate() {
            ensure!(
                i.listen.is_empty()
                    && !i.post_auth
                    && !i.tag.trim().is_empty()
                    && !i.exit.trim().is_empty()
                    && matches!(i.flow.as_str(), "" | "xtls-rprx-vision")
                    && !c.inbounds[..n].iter().any(|j| j.tag == i.tag),
                "invalid inbound"
            );
        }
        Ok(c)
    }
    pub fn inbound(&self, p: &Policy) -> Result<&Inbound> {
        self.inbounds
            .iter()
            .find(|i| i.tag == p.tag && i.exit == p.exit)
            .context("unapproved inbound")
    }
}
pub struct Binding {
    pub policy: Policy,
    pub inbound: Inbound,
    pub uuid: String,
}
pub struct Sample {
    pub at: i64,
    pub generation: String,
    pub counts: Option<(i64, i64)>,
    pub ips: Vec<IpAddr>,
}
const SQL: [&str; 9] = [
    include_str!("../../migrations/agent/001.sql"),
    include_str!("../../migrations/agent/002.sql"),
    include_str!("../../migrations/agent/003.sql"),
    include_str!("../../migrations/agent/004.sql"),
    include_str!("../../migrations/agent/005.sql"),
    include_str!("../../migrations/agent/006.sql"),
    include_str!("../../migrations/agent/007.sql"),
    include_str!("../../migrations/agent/008.sql"),
    include_str!("../../migrations/agent/009.sql"),
];
#[test]
fn upgrade_v7() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("v7.db");
    let db = Connection::open(&path)?;
    for sql in &SQL[..7] {
        db.execute_batch(sql)?;
    }
    db.execute_batch(
        "PRAGMA user_version=7;
        INSERT INTO grants VALUES('a',2,10,1000,200,10,110,1,0,400);
        INSERT INTO counters VALUES('a',11,'g',10,20);
        INSERT INTO totals VALUES('a',10,10,20,11,0,1,0);
        INSERT INTO sources VALUES('a','127.0.0.1',11);
        INSERT INTO managed_clients VALUES('a','u',1,'in','{}');",
    )?;
    drop(db);
    let db = open(path.to_str().unwrap())?;
    assert!(db.query_row("SELECT foreign_keys=1 AND user_version=9 AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
        FROM pragma_foreign_keys,pragma_user_version", [], |r| r.get::<_,bool>(0))?);
    assert!(db.query_row("SELECT blocked_until=400 AND override_bytes=110 AND counters.upload=10 AND totals.download=20 AND seen=11 AND uuid='u'
        FROM grants JOIN counters USING(assignment) JOIN totals USING(assignment) JOIN sources USING(assignment) JOIN managed_clients USING(assignment)", [], |r| r.get::<_, bool>(0))?);
    Ok(())
}

#[test]
fn upgrade_v8() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("v8.db");
    let db = Connection::open(&path)?;
    for sql in &SQL[..8] {
        db.execute_batch(sql)?;
    }
    db.execute_batch("PRAGMA user_version=8; INSERT INTO managed_routing VALUES(1,'[]','hash');")?;
    drop(db);
    let db = open(path.to_str().unwrap())?;
    assert!(db.query_row("SELECT applied_hash='hash' AND prev_domain_strategy IS NULL FROM managed_routing WHERE id=1", [], |r| r.get::<_,bool>(0))?);
    Ok(())
}

pub fn open(path: &str) -> Result<Connection> {
    fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(path)?
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    let db = Connection::open(path)?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")?;
    ensure!(db.query_row(
        "SELECT journal_mode='wal' AND synchronous=2 AND foreign_keys=1
  FROM pragma_journal_mode,pragma_synchronous,pragma_foreign_keys",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    db.pragma_update(None, "foreign_keys", false)?;
    let tx = db.unchecked_transaction()?;
    let v: usize = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    ensure!(v <= SQL.len(), "unsupported ledger");
    for sql in &SQL[v..] {
        tx.execute_batch(sql)?;
    }
    if v != SQL.len() {
        ensure!(
            !tx.prepare("SELECT 1 FROM pragma_foreign_key_check")?
                .exists([])?,
            "foreign key violation after migration"
        );
        tx.pragma_update(None, "user_version", SQL.len())?;
    }
    tx.commit()?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}
impl Policy {
    fn period(&self, at: i64) -> Result<i64> {
        let at = if self.expires > 0 {
            at.min(self.expires - 1)
        } else {
            at
        };
        ensure!(at >= self.opened, "before term");
        let offset = TimeDelta::hours(8);
        let local = |t| {
            DateTime::from_timestamp_millis(t)
                .and_then(|d| d.checked_add_signed(offset))
                .context("date out of range")
        };
        let day = local(self.opened)?.day();
        let now = local(at)?;
        let first = now.date_naive().with_day(1).context("invalid month")?;
        let boundary = |m: chrono::NaiveDate| -> Result<_> {
            let last = m
                .checked_add_months(Months::new(1))
                .and_then(|d| d.pred_opt())
                .context("month overflow")?;
            Ok(m.with_day(day.min(last.day()))
                .context("invalid day")?
                .and_time(chrono::NaiveTime::MIN)
                .and_utc()
                - offset)
        };
        let mut start = boundary(first)?;
        if start.timestamp_millis() > at {
            start = boundary(
                first
                    .checked_sub_months(Months::new(1))
                    .context("month underflow")?,
            )?;
        }
        Ok(start.timestamp_millis().max(self.opened))
    }
    pub fn install(&self, db: &Connection, c: &Config) -> Result<()> {
        let p = self;
        let id = &p.assignment;
        ensure!(
            p.version > 0
                && !id.is_empty()
                && id.len() <= 128
                && !id.contains(['>', ' ', '\r', '\n', '\t'])
        );
        let tx = db.unchecked_transaction()?;
        if let Some(v) = tx
            .query_row(
                "SELECT version FROM canceled_policies WHERE assignment=?",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            ensure!(p.revoked && p.version == v);
            return Ok(());
        }
        let old = tx
            .query_row(
                "SELECT policy FROM managed_clients WHERE assignment=?",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let mut reset = true;
        if let Some(raw) = old {
            let old: Policy = serde_json::from_str(&raw)?;
            if old == *p {
                return Ok(());
            }
            reset = old.opened != p.opened;
            ensure!(
                old.tag == p.tag
                    && old.exit == p.exit
                    && old.version < p.version
                    && (!old.revoked || p.revoked)
                    && if reset {
                        old.expires > 0 && p.opened >= old.expires
                    } else {
                        old.expires == 0 || p.expires == 0 || p.expires >= old.expires
                    },
                "conflicting policy"
            );
        } else if p.revoked {
            tx.execute("INSERT INTO canceled_policies VALUES(?,?)", (id, p.version))?;
            tx.commit()?;
            return Ok(());
        }
        let inbound = c.inbound(p)?;
        ensure!(
            p.opened > 0
                && (p.expires == 0 || p.expires > p.opened)
                && p.quota >= 0
                && p.ip_limit >= 0
                && p.override_bytes >= -1
        );
        if p.override_start != 0 || p.override_bytes != 0 {
            ensure!(p.override_start > 0 && p.period(p.override_start)? == p.override_start);
        }
        tx.execute("INSERT INTO grants(assignment,version,opened,expires,quota,override_start,override_bytes,ip_limit,paused)
  VALUES(?,?,?,?,?,?,?,?,?)
  ON CONFLICT(assignment) DO UPDATE
  SET blocked_until=CASE WHEN opened=excluded.opened THEN blocked_until ELSE 0 END,
  version=excluded.version,opened=excluded.opened,expires=excluded.expires,quota=excluded.quota,override_start=excluded.override_start,override_bytes=excluded.override_bytes,ip_limit=excluded.ip_limit,paused=excluded.paused",
params![id,p.version,p.opened,p.expires,p.quota,p.override_start,p.override_bytes,p.ip_limit,p.paused||p.revoked])?;
        if reset || p.ip_limit == 0 {
            tx.execute("DELETE FROM sources WHERE assignment=?", [id])?;
        }
        tx.execute(
            "INSERT INTO managed_clients
  VALUES(?,?,?,?,?)
  ON CONFLICT(assignment) DO UPDATE
  SET policy=excluded.policy",
            (
                id,
                Uuid::new_v4().to_string(),
                c.port,
                serde_json::to_string(inbound)?,
                serde_json::to_string(p)?,
            ),
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn record(
        &self,
        db: &Connection,
        s: &Sample,
        idle: &mut HashMap<String, i64>,
    ) -> Result<()> {
        let id = &self.assignment;
        let period = self.period(s.at)?;
        let tx = db.unchecked_transaction()?;
        let prev = tx
            .query_row(
                "SELECT sampled,generation,upload,download FROM counters WHERE assignment=?",
                [id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?;
        let first = prev.is_none();
        let (durable, epoch, u, d) = prev.unwrap_or_default();
        let last = durable.max(*idle.get(id).unwrap_or(&0));
        let changed = !first && epoch != s.generation;
        let (up, down) = s.counts.unwrap_or_default();
        ensure!(
            !s.generation.is_empty()
                && up >= 0
                && down >= 0
                && (s.counts.is_some() || changed || (u, d) == (0, 0)),
            "missing counters"
        );
        if s.at == last && !changed && (u, d) == (up, down) {
            return Ok(());
        }
        ensure!(s.at > last, "stale sample");
        if !first && !changed && (up, down) == (u, d) {
            idle.insert(id.clone(), s.at);
            return Ok(());
        }
        let delta_up = if changed || up < u { up } else { up - u };
        let delta_down = if changed || down < d { down } else { down - d };
        if delta_up > 0 || delta_down > 0 {
            tx.execute(
                "INSERT INTO totals(assignment,period,upload,download,sampled,review,seq)
  VALUES(?,?,?,?,?,0,1)
  ON CONFLICT(assignment,period) DO UPDATE SET
  upload=upload+excluded.upload,download=download+excluded.download,sampled=excluded.sampled,review=0,seq=seq+1",
                (id, period, delta_up, delta_down, s.at),
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO counters VALUES(?,?,?,?,?)",
            (id, s.at, &s.generation, up, down),
        )?;
        tx.commit()?;
        idle.remove(id);
        Ok(())
    }
    pub fn enabled(&self, db: &Connection, now: i64, ips: &[IpAddr]) -> Result<bool> {
        let id = &self.assignment;
        let tx = db.unchecked_transaction()?;
        let period = self.period(now)?;
        let (mut until, paused, up, down) = tx.query_row(
            "SELECT blocked_until,paused,coalesce(upload,0),coalesce(download,0)
  FROM grants
  LEFT JOIN totals ON totals.assignment=grants.assignment AND period=?2
  WHERE grants.assignment=?1",
            (id, period),
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )?;
        if self.ip_limit > 0 && now >= until {
            tx.execute(
                "DELETE FROM sources WHERE assignment=? AND seen<=?",
                (id, now - 300000),
            )?;
            for ip in ips {
                tx.execute(
                    "INSERT INTO sources
  VALUES(?,?,?)
  ON CONFLICT(assignment,address) DO UPDATE
  SET seen=max(seen,excluded.seen)",
                    (id, ip.to_canonical().to_string(), now),
                )?;
            }
            if tx.query_row(
                "SELECT count(*) FROM sources WHERE assignment=?",
                [id],
                |r| r.get::<_, i64>(0),
            )? > self.ip_limit
            {
                until = now + 300000;
                tx.execute(
                    "UPDATE grants SET blocked_until=? WHERE assignment=?",
                    (until, id),
                )?;
                tx.execute("DELETE FROM sources WHERE assignment=?", [id])?;
            }
        }
        tx.commit()?;
        let unexpired = self.expires == 0 || now < self.expires;
        let within = |limit| up < limit && down < limit - up;
        let within_quota = if self.override_start == period {
            self.override_bytes < 0 || within(self.override_bytes)
        } else {
            self.quota == 0 || within(self.quota)
        };
        Ok(!paused && unexpired && now >= until && within_quota)
    }
}
pub fn bindings(db: &Connection, c: &Config) -> Result<Vec<Binding>> {
    let mut stmt = db.prepare(
        "SELECT g.assignment,m.uuid,m.port,m.inbound,m.policy
  FROM grants g
  LEFT JOIN managed_clients m USING(assignment) ORDER BY g.assignment",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = vec![];
    while let Some(r) = rows.next()? {
        let p: Policy = serde_json::from_str(&r.get::<_, String>(4)?)?;
        let inbound = serde_json::from_str(&r.get::<_, String>(3)?)?;
        let uuid: String = r.get(1)?;
        let u = Uuid::parse_str(&uuid)?;
        ensure!(
            r.get::<_, String>(0)? == p.assignment
                && r.get::<_, u16>(2)? == c.port
                && c.inbound(&p)? == &inbound
                && !u.is_nil()
                && u.to_string() == uuid,
            "invalid managed binding"
        );
        out.push(Binding {
            policy: p,
            inbound,
            uuid,
        });
    }
    Ok(out)
}
