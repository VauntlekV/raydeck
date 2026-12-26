use std::{
    collections::BTreeSet,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, timeout},
};

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Addresses {
    public_ips: Vec<IpAddr>,
    pub(super) local_ips: Vec<IpAddr>,
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => matches!(v.octets()[0], 1..=223) && crate::trace::public_address("4", ip),
        IpAddr::V6(_) => crate::trace::public_address("6", ip),
    }
}

fn balanced(ips: &BTreeSet<IpAddr>) -> Vec<IpAddr> {
    let n4 = ips.iter().take_while(|ip| ip.is_ipv4()).count();
    let keep4 = n4.min(64 - (ips.len() - n4).min(32));
    ips.iter()
        .take(keep4)
        .chain(ips.iter().skip(n4).take(64 - keep4))
        .copied()
        .collect()
}

fn stable_v6(line: &str, up: &BTreeSet<String>) -> Option<IpAddr> {
    let mut fields = line.split_whitespace();
    let addr = u128::from_str_radix(fields.next()?, 16).ok()?;
    let flags = u32::from_str_radix(fields.nth(3)?, 16).ok()?;
    // IFA_F_TEMPORARY, DADFAILED, DEPRECATED and TENTATIVE.
    (flags & 0x69 == 0 && up.contains(fields.next()?)).then(|| IpAddr::V6(Ipv6Addr::from(addr)))
}

fn local() -> std::io::Result<BTreeSet<IpAddr>> {
    let mut ips = BTreeSet::new();
    let mut head = std::ptr::null_mut();
    let mut up = BTreeSet::new();
    // getifaddrs owns this linked list until freeifaddrs. Check the family before casting.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut next = head;
        while let Some(entry) = next.as_ref() {
            if entry.ifa_flags & libc::IFF_UP as u32 != 0 && !entry.ifa_name.is_null() {
                up.insert(
                    std::ffi::CStr::from_ptr(entry.ifa_name)
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            let addr = entry.ifa_addr;
            if !addr.is_null()
                && (*addr).sa_family as i32 == libc::AF_INET
                && entry.ifa_flags & libc::IFF_UP as u32 != 0
            {
                let v4 = (*addr.cast::<libc::sockaddr_in>()).sin_addr.s_addr;
                ips.insert(IpAddr::V4(Ipv4Addr::from(v4.to_ne_bytes())));
            }
            next = entry.ifa_next;
        }
        libc::freeifaddrs(head);
    }
    match std::fs::read_to_string("/proc/net/if_inet6") {
        Ok(data) => ips.extend(data.lines().filter_map(|line| stable_v6(line, &up))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    ips.retain(|ip| public(*ip));
    Ok(ips)
}

#[derive(Default)]
struct Probe {
    last: Option<Instant>,
    success: Option<Instant>,
    failures: u8,
    ip: Option<IpAddr>,
}
impl Probe {
    fn update(&mut self, result: Option<IpAddr>, now: Instant) {
        if let Some(ip) = result {
            self.ip = Some(ip);
            self.success = Some(now);
            self.failures = 0;
        } else {
            self.failures = self.failures.saturating_add(1);
            if self.failures >= 3
                || self
                    .success
                    .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(900))
            {
                self.ip = None
            }
        }
    }
    fn retry(&self) -> Duration {
        Duration::from_secs(if self.failures == 0 { 300 } else { 30 })
    }
    async fn get(&mut self, v4: bool, needed: bool) -> Option<IpAddr> {
        if !needed {
            return None;
        }
        if self.last.is_none_or(|t| t.elapsed() >= self.retry()) {
            self.last = Some(Instant::now());
            let url = if v4 {
                "https://1.1.1.1/cdn-cgi/trace"
            } else {
                "https://[2606:4700:4700::1111]/cdn-cgi/trace"
            };
            let result = timeout(
                Duration::from_secs(5),
                crate::transport::https_get(url, 4096, 0, None, v4),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .and_then(|data| {
                std::str::from_utf8(&data)
                    .ok()?
                    .lines()
                    .find_map(|l| l.strip_prefix("ip=")?.parse::<IpAddr>().ok())
            })
            .filter(|ip| ip.is_ipv4() == v4 && public(*ip));
            self.update(result, Instant::now());
        }
        self.ip
    }
}

pub async fn monitor(tx: watch::Sender<Option<Addresses>>) {
    let mut timer = tokio::time::interval(Duration::from_secs(30));
    let mut cached = None;
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let detect = std::env::var("RAYDECK_IP_DETECT_DISABLE").as_deref() != Ok("1");
    let (mut v4, mut v6) = (Probe::default(), Probe::default());
    loop {
        timer.tick().await;
        let mut ips = if let Some(previous) = cached.take() {
            previous
        } else {
            let Ok(Ok(found)) = tokio::task::spawn_blocking(local).await else {
                continue;
            };
            cached = Some(found.clone());
            found
        };
        let local_ips = balanced(&ips);
        if detect {
            let (a, b) = tokio::join!(
                v4.get(true, !ips.iter().any(IpAddr::is_ipv4)),
                v6.get(false, !ips.iter().any(IpAddr::is_ipv6))
            );
            ips.extend(a);
            ips.extend(b);
        }
        let value = Some(Addresses {
            local_ips,
            public_ips: balanced(&ips),
        });
        tx.send_if_modified(|old| {
            if *old == value {
                return false;
            }
            *old = value;
            true
        });
    }
}

#[tokio::test]
async fn compact_hello_preserves_public_ips() {
    let ips: Vec<IpAddr> = (1..=64)
        .map(|i| {
            IpAddr::V6(Ipv6Addr::from(
                0x2600_aaaa_bbbb_cccc_dddd_eeee_ffff_0000u128 + i,
            ))
        })
        .collect();
    let mut h = crate::Hello {
        major: 1,
        minor: 4,
        config_version: 0,
        agent_version: "test",
        capabilities: vec!["exit-v1"],
        region: String::new(),
        ips: Some(Addresses {
            public_ips: ips.clone(),
            local_ips: ips,
        }),
    };
    assert!(serde_json::to_vec(&h).unwrap().len() > 4096);
    let full = h.ips.clone();
    let known = std::cell::Cell::new(false);
    let mut sizes = vec![];
    h.exchange(&known, async |body| {
        sizes.push(body.len());
        Ok(hyper::body::Bytes::from_static(
            br#"{"capabilities":["exit-v1"]}"#,
        ))
    })
    .await
    .unwrap();
    assert!(known.get() && sizes.len() == 2 && sizes[0] <= 3800 && sizes[1] > 4096);
    h.ips = full;
    sizes.clear();
    h.exchange(&known, async |body| {
        sizes.push(body.len());
        if body.len() > 3800 {
            return Err(crate::transport::HelloTooLarge.into());
        }
        Ok(hyper::body::Bytes::from_static(br#"{"capabilities":[]}"#))
    })
    .await
    .unwrap();
    assert!(!known.get() && sizes.len() == 2 && sizes[0] > 4096 && sizes[1] <= 3800);
    let data = h.compact().unwrap();
    assert!(data.len() <= 3800);
    let v: serde_json::Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(v["publicIps"].as_array().unwrap().len(), 64);
    assert!(v["localIps"].as_array().unwrap().len() < 64);
}
#[test]
fn grace_and_quotas() {
    let mut probe = Probe::default();
    let now = Instant::now();
    let addr = Some("8.8.8.8".parse().unwrap());
    probe.update(addr, now);
    assert_eq!(probe.retry().as_secs(), 300);
    for i in 1..=3 {
        probe.update(None, now + Duration::from_secs(300 + i * 30));
        assert_eq!(probe.ip.is_some(), i < 3);
        assert_eq!(probe.retry().as_secs(), 30);
    }
    probe.update(addr, now);
    probe.update(None, now + Duration::from_secs(900));
    assert_eq!(probe.ip, None);
    for (n4, n6, want4) in [(80, 80, 32), (3, 80, 3), (80, 6, 58)] {
        let ips = (1..=n4)
            .map(|i| IpAddr::V4(Ipv4Addr::from([8, 8, 8, i])))
            .chain((1..=n6).map(|i| IpAddr::V6(Ipv6Addr::from((0x2600u128 << 112) + i))))
            .collect();
        let keep = balanced(&ips);
        assert_eq!(keep.len(), 64);
        assert_eq!(keep.iter().filter(|a| a.is_ipv4()).count(), want4);
    }
    assert!(
        stable_v6(
            "26000000000000000000000000000001 02 40 00 80 down",
            &BTreeSet::new()
        )
        .is_none()
    );
}
#[test]
fn stable_addresses() {
    for s in [
        "127.0.0.1",
        "10.1.2.3",
        "100.64.1.1",
        "169.254.1.1",
        "224.1.1.1",
        "240.0.0.1",
        "0.1.2.3",
        "::1",
        "fe80::1",
        "fc00::1",
        "::ffff:1.2.3.4",
    ] {
        assert!(!public(s.parse().unwrap()), "{s}")
    }
    let ips: BTreeSet<_> = ["2600::2", "8.8.8.8", "1.1.1.1", "2600::1", "2600::2"]
        .iter()
        .map(|s| s.parse().unwrap())
        .filter(|ip| public(*ip))
        .collect();
    assert_eq!(
        ips.iter().map(ToString::to_string).collect::<Vec<_>>(),
        ["1.1.1.1", "8.8.8.8", "2600::1", "2600::2"]
    );
    for flags in ["81", "a0", "c0", "88", "80"] {
        assert_eq!(
            stable_v6(
                &format!("26000000000000000000000000000001 02 40 00 {flags} eth0"),
                &BTreeSet::from(["eth0".into()])
            )
            .is_some(),
            flags == "80"
        );
    }
}
