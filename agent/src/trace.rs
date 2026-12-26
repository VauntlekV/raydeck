use crate::{Agent, now};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket},
    os::fd::{AsRawFd, FromRawFd},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpSocket,
    sync::{Notify, watch},
    time::sleep,
};

pub struct Trigger {
    targets: std::cell::RefCell<[(&'static str, TraceTarget); 6]>,
    busy: AtomicBool,
    wake: Notify,
}
impl Default for Trigger {
    fn default() -> Self {
        Self {
            targets: std::cell::RefCell::new(targets(&serde_json::Value::Null)),
            busy: AtomicBool::new(false),
            wake: Notify::new(),
        }
    }
}

impl Trigger {
    pub fn set_targets(&self, value: &serde_json::Value) {
        self.targets.replace(targets(value));
    }

    pub fn request(&self) {
        if !self.busy.swap(true, Ordering::Relaxed) {
            self.wake.notify_one();
        }
    }
}

const TARGETS: [(&str, &str); 6] = [
    ("ct4", "gd-ct-v4.ip.zstaticcdn.com:80"),
    ("cu4", "gd-cu-v4.ip.zstaticcdn.com:80"),
    ("cm4", "gd-cm-v4.ip.zstaticcdn.com:80"),
    ("ct6", "gd-ct-v6.ip.zstaticcdn.com:80"),
    ("cu6", "gd-cu-v6.ip.zstaticcdn.com:80"),
    ("cm6", "gd-cm-v6.ip.zstaticcdn.com:80"),
];

#[derive(Clone, Debug, PartialEq)]
struct TraceTarget {
    host: String,
    port: Option<u16>,
}

impl TraceTarget {
    fn parse(slot: &str, raw: &str) -> Option<Self> {
        let raw = raw.trim();
        let (host, port) = if raw.parse::<IpAddr>().is_ok() {
            (raw, None)
        } else if let Some((host, port)) = raw.rsplit_once(':') {
            if port.starts_with('0') || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let host = if let Some(inner) = host.strip_prefix('[') {
                let inner = inner.strip_suffix(']')?;
                inner.parse::<Ipv6Addr>().ok()?;
                inner
            } else if host.contains(':') {
                return None;
            } else {
                host
            };
            (host, Some(port.parse().ok()?))
        } else {
            (raw, None)
        };
        if let Ok(ip) = host.parse() {
            return public_address(slot, ip).then(|| Self {
                host: ip.to_string(),
                port,
            });
        }
        let host = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
        let (_, tld) = host.rsplit_once('.')?;
        if host.len() > 253
            || tld.bytes().all(|b| b.is_ascii_digit())
            || matches!(
                tld,
                "localhost" | "local" | "lan" | "internal" | "arpa" | "invalid"
            )
            || host.split('.').any(|label| {
                !(1..=63).contains(&label.len())
                    || label.starts_with('-')
                    || label.ends_with('-')
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return None;
        }
        Some(Self { host, port })
    }

    fn resolve(&self, slot: &str) -> Option<IpAddr> {
        if let Ok(ip) = self.host.parse() {
            return public_address(slot, ip).then_some(ip);
        }
        (self.host.as_str(), self.port.unwrap_or(80))
            .to_socket_addrs()
            .ok()?
            .map(|addr| addr.ip())
            .find(|ip| public_address(slot, *ip))
    }
}

fn targets(value: &serde_json::Value) -> [(&'static str, TraceTarget); 6] {
    TARGETS.map(|(slot, default)| {
        let target = value[slot]
            .as_str()
            .and_then(|s| TraceTarget::parse(slot, s))
            .unwrap_or_else(|| {
                TraceTarget::parse(slot, default).expect("valid built-in trace target")
            });
        (slot, target)
    })
}

pub(crate) fn public_address(slot: &str, addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => {
            slot.ends_with('4')
                && !ip.is_private()
                && !ip.is_unspecified()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_multicast()
                && !ip.is_broadcast()
                && !matches!(ip.octets(), [100, 64..=127, _, _])
        }
        IpAddr::V6(ip) => slot.ends_with('6') && ip.segments()[0] & 0xe000 == 0x2000,
    }
}

impl Agent {
    pub async fn trace_loop(&self, mut ready: watch::Receiver<Option<i64>>) {
        if self.runtime.is_none() {
            return;
        }
        let period = std::env::var("RAYDECK_CARRIER_TRACE_SECS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(86400);
        tokio::join!(
            async {
                if period == 0 || ready.wait_for(Option::is_some).await.is_err() {
                    return;
                }
                sleep(Duration::from_secs(15)).await;
                loop {
                    if ready.wait_for(Option::is_some).await.is_err() {
                        return;
                    }
                    if self.telemetry_enabled.get() {
                        self.trace.request();
                    }
                    sleep(Duration::from_secs(period)).await;
                }
            },
            async {
                loop {
                    self.trace.wake.notified().await;
                    let tasks = self.trace.targets.borrow().clone().map(|(slot, target)| {
                        tokio::task::spawn_blocking(move || {
                            let ip = target.resolve(slot)?;
                            let (method, mut hops) = trace_route(ip, target.port)?;
                            // The destination's access network is not a transit hop.
                            if hops.last() == Some(&ip) {
                                hops.pop();
                            }
                            Some((slot, method, ip, hops))
                        })
                    });
                    let mut paths = Vec::new();
                    for task in tasks {
                        if let Ok(Some(path)) = task.await {
                            paths.push(path);
                        }
                    }
                    let ips = paths
                        .iter()
                        .flat_map(|(_, _, _, h)| h.iter().copied())
                        .filter(|&ip| lookup_address(ip) && !paths.iter().any(|p| p.2 == ip))
                        .collect();
                    let asns = lookup_asns(ips).await;
                    let mut routes = Vec::new();
                    for (slot, method, _, hops) in paths {
                        let (line, tier, asn, source) = classify_hops(slot, &hops, &asns);
                        let detail = format!("{method}探测·{source}");
                        routes.push(json!({"slot":slot,"line":line,"tier":tier,"asn":asn,"detail":detail,"probedAt":now()}));
                    }
                    let body = json!({"probedAt":now(),"routes":routes});
                    if self
                        .client
                        .post("carrier-routes", body.to_string().into_bytes(), 204)
                        .await
                        .is_err()
                    {
                        eprintln!("回程探测上报失败");
                    }
                    self.trace.busy.store(false, Ordering::Relaxed);
                }
            }
        );
    }
}

const WINDOW: usize = 5;

fn trace_route(ip: IpAddr, port: Option<u16>) -> Option<(&'static str, Vec<IpAddr>)> {
    let (family, protocol) = if ip.is_ipv4() {
        (libc::AF_INET, libc::IPPROTO_ICMP)
    } else {
        (libc::AF_INET6, libc::IPPROTO_ICMPV6)
    };
    // Linux raw datagrams support recvfrom with the same address layout as UDP.
    let fd = unsafe {
        libc::socket(
            family,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            protocol,
        )
    };
    if fd < 0 {
        return trace(ip, port.unwrap_or(33434)).map(|path| ("UDP", path));
    }
    let raw = unsafe { UdpSocket::from_raw_fd(fd) };
    tcp_trace(&raw, ip, port.unwrap_or(80))
        .ok()
        .map(|path| ("TCP", path))
}

fn ipv4_payload(packet: &[u8], protocol: u8) -> Option<&[u8]> {
    let len = usize::from(packet.first()? & 15) * 4;
    if packet[0] >> 4 != 4
        || len < 20
        || *packet.get(9)? != protocol
        || packet[6] & 0x1f != 0
        || packet[7] != 0
    {
        return None;
    }
    let total = usize::from(u16::from_be_bytes([packet[2], packet[3]]));
    if total < len + 8 {
        return None;
    }
    // ICMP may quote only the beginning of a longer datagram.
    packet.get(len..total.min(packet.len()))
}

type Probe = (Option<TcpSocket>, SocketAddr);

fn quoted_tcp(packet: &[u8], target: IpAddr, port: u16, probes: &[Probe]) -> Option<(usize, bool)> {
    let (tcp, source, terminal) = match target {
        IpAddr::V4(ip) => {
            let icmp = ipv4_payload(packet, 1)?;
            let terminal = match icmp.first()? {
                11 if icmp.get(1) == Some(&0) => false,
                3 => true,
                _ => return None,
            };
            let inner = icmp.get(8..)?;
            if inner.get(16..20)? != ip.octets() {
                return None;
            }
            let source = Ipv4Addr::new(inner[12], inner[13], inner[14], inner[15]);
            (ipv4_payload(inner, 6)?, IpAddr::V4(source), terminal)
        }
        IpAddr::V6(ip) => {
            // Linux strips the outer IPv6 header on raw ICMPv6 sockets.
            let terminal = match packet.first()? {
                3 if packet.get(1) == Some(&0) => false,
                1 => true,
                _ => return None,
            };
            let inner = packet.get(8..)?;
            if inner.get(24..40)? != ip.octets() || inner[0] >> 4 != 6 {
                return None;
            }
            let mut next = inner[6];
            let declared = usize::from(u16::from_be_bytes([inner[4], inner[5]]));
            let mut payload = &inner[40..inner.len().min(40 + declared)];
            while next != 6 {
                let n = usize::from(*payload.get(1)?);
                let len = match next {
                    0 | 43 | 60 => (n + 1) * 8,
                    44 if matches!(payload.get(2..4)?, [0, 0 | 1]) => 8,
                    51 => (n + 2) * 4,
                    _ => return None,
                };
                next = payload[0];
                payload = payload.get(len..)?;
            }
            let source: [u8; 16] = inner[8..24].try_into().ok()?;
            (payload, IpAddr::V6(source.into()), terminal)
        }
    };
    let tcp = tcp.get(..8)?;
    if tcp[2..4] != port.to_be_bytes() {
        return None;
    }
    let src_port = u16::from_be_bytes([tcp[0], tcp[1]]);
    let i = probes.iter().position(|(socket, local)| {
        socket.is_some()
            && local.port() == src_port
            && (local.ip().is_unspecified() || local.ip() == source)
    })?;
    Some((i, terminal))
}

fn start_syn(ip: IpAddr, port: u16, ttl: i32) -> io::Result<(TcpSocket, SocketAddr)> {
    let (socket, local, level, hops) = if ip.is_ipv4() {
        (
            TcpSocket::new_v4()?,
            IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            libc::IPPROTO_IP,
            libc::IP_TTL,
        )
    } else {
        (
            TcpSocket::new_v6()?,
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            libc::IPPROTO_IPV6,
            libc::IPV6_UNICAST_HOPS,
        )
    };
    socket.bind((local, 0).into())?;
    socket.set_zero_linger()?;
    let fd = socket.as_raw_fd();
    for (level, option, value) in [(level, hops, ttl), (libc::IPPROTO_TCP, libc::TCP_SYNCNT, 2)] {
        if unsafe {
            libc::setsockopt(
                fd,
                level,
                option,
                (&value as *const i32).cast(),
                size_of::<i32>() as _,
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    // The kernel builds the SYN. Both sockaddr values live through connect.
    let result = unsafe {
        match ip {
            IpAddr::V4(ip) => {
                let mut addr: libc::sockaddr_in = std::mem::zeroed();
                addr.sin_family = libc::AF_INET as _;
                addr.sin_port = port.to_be();
                addr.sin_addr.s_addr = u32::from_ne_bytes(ip.octets());
                libc::connect(
                    fd,
                    (&addr as *const libc::sockaddr_in).cast(),
                    size_of_val(&addr) as _,
                )
            }
            IpAddr::V6(ip) => {
                let mut addr: libc::sockaddr_in6 = std::mem::zeroed();
                addr.sin6_family = libc::AF_INET6 as _;
                addr.sin6_port = port.to_be();
                addr.sin6_addr.s6_addr = ip.octets();
                libc::connect(
                    fd,
                    (&addr as *const libc::sockaddr_in6).cast(),
                    size_of_val(&addr) as _,
                )
            }
        }
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EINPROGRESS) {
            return Err(error);
        }
    }
    let source = socket.local_addr()?;
    Ok((socket, source))
}

fn poll_until(fds: &mut [libc::pollfd], deadline: Instant) -> io::Result<bool> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(false);
        }
        let wait = remaining
            .as_nanos()
            .div_ceil(1_000_000)
            .min(i32::MAX as u128) as i32;
        // The slice stays live and exclusively borrowed for the whole poll.
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, wait) };
        if rc >= 0 {
            return Ok(rc > 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn tcp_terminal(error: Option<i32>) -> bool {
    matches!(error, None | Some(libc::ECONNREFUSED))
}

const ICMP_BATCH: usize = 32;

fn tcp_replies(
    raw: &UdpSocket,
    drain: bool,
    target: IpAddr,
    port: u16,
    probes: &mut [Probe],
    polls: &mut [libc::pollfd],
    replies: &mut [Option<IpAddr>],
) -> Option<usize> {
    let mut terminal_end = None;
    let mut drained = !drain;
    if drain {
        let mut packet = [0u8; 2048];
        // Bound draining so unrelated traffic cannot starve TCP completions.
        for _ in 0..ICMP_BATCH {
            let Ok((n, from)) = raw.recv_from(&mut packet) else {
                drained = true;
                break;
            };
            let end = terminal_end.unwrap_or(probes.len());
            let Some((i, terminal)) = quoted_tcp(&packet[..n], target, port, &probes[..end]) else {
                continue;
            };
            replies[i] = Some(from.ip());
            probes[i].0.take();
            polls[i].fd = -1;
            if terminal || from.ip() == target {
                terminal_end = Some(i + 1);
            }
        }
    }
    // A full batch may leave the matching quote queued for the next poll.
    if drained {
        for (probe, poll) in probes.iter_mut().zip(polls) {
            if poll.fd < 0 {
                probe.0.take();
            }
        }
    }
    terminal_end
}

fn tcp_trace(raw: &UdpSocket, target: IpAddr, port: u16) -> io::Result<Vec<IpAddr>> {
    let mut path = Vec::new();
    for base in (1..=30).step_by(WINDOW) {
        let mut probes = Vec::new();
        let mut replies = [None; WINDOW];
        let mut polls = [libc::pollfd {
            fd: -1,
            events: libc::POLLOUT,
            revents: 0,
        }; WINDOW + 1];
        polls[0].fd = raw.as_raw_fd();
        polls[0].events = libc::POLLIN;
        for (i, poll) in polls[1..].iter_mut().enumerate() {
            let (socket, source) = match start_syn(target, port, base + i as i32) {
                Ok(probe) => probe,
                Err(error) if base == 1 && i == 0 => return Err(error),
                Err(_) => {
                    // Finish outstanding probes before returning the partial path.
                    break;
                }
            };
            poll.fd = socket.as_raw_fd();
            probes.push((Some(socket), source));
        }
        // The 1.8 s window normally covers the first SYN retransmission at about 1 s.
        let deadline = Instant::now() + Duration::from_millis(1800);
        let mut end = probes.len();
        let mut done = end < WINDOW;
        while probes[..end].iter().any(|p| p.0.is_some()) {
            if !poll_until(&mut polls[..=end], deadline)? {
                break;
            }
            // SO_ERROR can become visible before poll reports the raw ICMP datagram.
            // Keep the source tuples active until the receive queue has been drained.
            let mut drain = polls[0].revents & libc::POLLIN != 0;
            for (i, (socket, _)) in probes[..end].iter_mut().enumerate() {
                if polls[i + 1].revents == 0 {
                    continue;
                }
                let Some(active) = socket.as_ref() else {
                    continue;
                };
                let error = active.take_error()?.and_then(|e| e.raw_os_error());
                polls[i + 1].fd = -1;
                if tcp_terminal(error) {
                    end = i + 1;
                    done = true;
                    socket.take();
                    break;
                }
                drain |= matches!(error, Some(libc::EHOSTUNREACH | libc::ENETUNREACH));
            }
            if let Some(limit) = tcp_replies(
                raw,
                drain,
                target,
                port,
                &mut probes[..end],
                &mut polls[1..=end],
                &mut replies,
            ) {
                end = limit;
                done = true;
            }
            probes.truncate(end);
        }
        path.extend(replies[..end].iter().flatten().copied());
        if done {
            break;
        }
    }
    Ok(path)
}

fn trace(target: IpAddr, port: u16) -> Option<Vec<IpAddr>> {
    let (bind, level, recv, hops) = if target.is_ipv4() {
        (
            "0.0.0.0:0",
            libc::IPPROTO_IP,
            libc::IP_RECVERR,
            libc::IP_TTL,
        )
    } else {
        (
            "[::]:0",
            libc::IPPROTO_IPV6,
            libc::IPV6_RECVERR,
            libc::IPV6_UNICAST_HOPS,
        )
    };
    // Separate error queues keep short ICMP quotes and delayed replies tied to their TTL.
    let mut path = Vec::new();
    let mut sockets = Vec::new();
    for base in (1..=30).step_by(WINDOW) {
        let mut replies = [None; WINDOW];
        let mut polls = [libc::pollfd {
            fd: -1,
            events: libc::POLLERR | libc::POLLIN,
            revents: 0,
        }; WINDOW];
        let start = sockets.len();
        for (i, poll) in polls.iter_mut().enumerate() {
            let socket = UdpSocket::bind(bind).ok()?;
            socket.connect((target, port)).ok()?;
            socket.set_nonblocking(true).ok()?;
            let fd = socket.as_raw_fd();
            // Both options take a native int copied synchronously.
            let set = |option, value: i32| unsafe {
                libc::setsockopt(
                    fd,
                    level,
                    option,
                    (&value as *const i32).cast(),
                    size_of::<i32>() as _,
                ) == 0
            };
            if !set(recv, 1) || !set(hops, base + i as i32) {
                return Some(path);
            }
            poll.fd = fd;
            sockets.push(socket);
        }
        let mut end = WINDOW;
        let mut done = false;
        for attempt in 0..2 {
            for (i, poll) in polls[..end].iter().enumerate() {
                if poll.fd >= 0 {
                    // A late ICMP error can fail send and still be available via MSG_ERRQUEUE.
                    if sockets[start + i].send(&[0]).is_err() && attempt == 0 {
                        return Some(path);
                    }
                }
            }
            let deadline = Instant::now() + Duration::from_millis(900);
            while polls[..end].iter().any(|p| p.fd >= 0) {
                match poll_until(&mut polls[..end], deadline) {
                    Ok(true) => {}
                    Ok(false) => break,
                    Err(_) => return Some(path),
                }
                for (i, poll) in polls[..end].iter_mut().enumerate() {
                    if poll.revents == 0 {
                        continue;
                    }
                    let reply = if poll.revents & libc::POLLIN != 0 {
                        Some((target, true))
                    } else {
                        offender(poll.fd, level, recv)
                    };
                    poll.fd = -1;
                    if let Some((ip, terminal)) = reply {
                        replies[i] = Some(ip);
                        if terminal || ip == target {
                            end = i + 1;
                            done = true;
                            break;
                        }
                    }
                }
            }
        }
        path.extend(replies[..end].iter().flatten().copied());
        if done {
            break;
        }
    }
    Some(path)
}

fn offender(fd: i32, level: i32, recv: i32) -> Option<(IpAddr, bool)> {
    // CMSghdr alignment and bounds are checked before reading the Linux extended error and trailing sockaddr.
    let mut control = [0usize; 32];
    unsafe {
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_control = control.as_mut_ptr().cast();
        msg.msg_controllen = size_of_val(&control) as _;
        if libc::recvmsg(fd, &mut msg, libc::MSG_ERRQUEUE | libc::MSG_DONTWAIT) < 0
            || msg.msg_flags & libc::MSG_CTRUNC != 0
        {
            return None;
        }
        let c = libc::CMSG_FIRSTHDR(&msg);
        let v4 = level == libc::IPPROTO_IP;
        let len = size_of::<libc::sock_extended_err>()
            + if v4 {
                size_of::<libc::sockaddr_in>()
            } else {
                size_of::<libc::sockaddr_in6>()
            };
        if c.is_null()
            || (*c).cmsg_level != level
            || (*c).cmsg_type != recv
            || (*c).cmsg_len < libc::CMSG_LEN(len as _) as _
            || (*c).cmsg_len > msg.msg_controllen
        {
            return None;
        }
        let err = libc::CMSG_DATA(c).cast::<libc::sock_extended_err>();
        let addr = libc::SO_EE_OFFENDER(err);
        match ((*err).ee_origin, (*err).ee_type, (*addr).sa_family as i32) {
            (libc::SO_EE_ORIGIN_ICMP, kind @ (3 | 11), libc::AF_INET)
                if v4 && (kind == 3 || (*err).ee_code == 0) =>
            {
                let ip = (*addr.cast::<libc::sockaddr_in>())
                    .sin_addr
                    .s_addr
                    .to_ne_bytes();
                Some((Ipv4Addr::from(ip).into(), kind == 3))
            }
            (libc::SO_EE_ORIGIN_ICMP6, kind @ (1 | 3), libc::AF_INET6)
                if !v4 && (kind == 1 || (*err).ee_code == 0) =>
            {
                let ip = (*addr.cast::<libc::sockaddr_in6>()).sin6_addr.s6_addr;
                Some((Ipv6Addr::from(ip).into(), kind == 1))
            }
            _ => None,
        }
    }
}

type Asns = HashMap<IpAddr, u32>;

pub(crate) fn lookup_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            public_address("ct4", ip)
                && !v.is_documentation()
                && !matches!(
                    v.octets(),
                    [0 | 240..=255, ..] | [192, 0, 0, _] | [192, 88, 99, _] | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(v) => {
            public_address("ct6", ip)
                && !matches!(
                    v.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

fn parse_asns(response: &str) -> Asns {
    response
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('|');
            let mut numbers = fields.next()?.split_whitespace();
            let mut asn = numbers.next()?.parse::<u32>().ok()?;
            for number in numbers {
                asn = number.parse().ok()?;
            }
            let ip = fields.next()?.trim().parse().ok()?;
            (asn != 0).then_some((ip, asn))
        })
        .collect()
}

async fn lookup_asns(ips: HashSet<IpAddr>) -> Asns {
    if ips.is_empty() || std::env::var("RAYDECK_CARRIER_TRACE_ASN_LOOKUP").as_deref() == Ok("0") {
        return Asns::new();
    }
    let query = async {
        let socket = tokio::net::TcpStream::connect(("whois.cymru.com", 43))
            .await
            .ok()?;
        query_asns(socket, &ips).await
    };
    tokio::time::timeout(Duration::from_secs(5), query)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

async fn query_asns(mut socket: tokio::net::TcpStream, ips: &HashSet<IpAddr>) -> Option<Asns> {
    let mut request = String::from("begin\n");
    for ip in ips {
        request.push_str(&format!("{ip}\n"));
    }
    request.push_str("end\n");

    socket.write_all(request.as_bytes()).await.ok()?;
    let mut response = Vec::new();
    const LIMIT: usize = 64 * 1024;
    socket
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut response)
        .await
        .ok()?;
    if response.len() > LIMIT {
        return None;
    }
    let mut map = parse_asns(&String::from_utf8_lossy(&response));
    map.retain(|ip, _| ips.contains(ip));
    Some(map)
}

fn prefix_asn(hop: IpAddr) -> u32 {
    match hop {
        IpAddr::V4(ip) => match ip.octets() {
            [59, 43, ..] => 4809,
            [203, 22, 178 | 179 | 182, _] | [203, 128, 224, _] | [69, 194, ..] => 23764,
            [202, 96 | 97, ..] | [219, 141 | 142, ..] | [106, 37, ..] => 4134,
            [218, 105, ..] | [210, 51 | 78, ..] | [210, 14, 192..=255, _] => 9929,
            [103, 214, ..]
            | [103, 228, 68, _]
            | [103, 239, 176, _]
            | [118, 26, 151, _]
            | [162, 219, 32..=39 | 85, _]
            | [162, 245, 124, _]
            | [202, 77, 23, _]
            | [203, 160, 66 | 75, _] => 10099,
            [219, 158, ..] => 4837,
            // AS58807 more-specific announcements inside CM International aggregates.
            [223, 120, 128..=255, _]
            | [223, 118, 32, _]
            | [
                223,
                119,
                8..=15 | 26..=29 | 32 | 34..=37 | 74..=75 | 88..=89 | 100 | 252..=253,
                _,
            ] => 58807,
            [223, 118..=120, ..] | [221, 176 | 183, ..] | [111, 24 | 13, ..] => 58453,
            [221, 111, ..] => 17676,
            [210, 130, ..] => 2497,
            [129, 250, ..] => 2914,
            _ => 0,
        },
        IpAddr::V6(ip) => match ip.segments() {
            [0x2400, 0x9380, ..] => 23764,
            [0x240e, 0, 0xa | 4, ..] | [0x2605, 0x9d80, ..] => 4809,
            [0x240e, 0..=0xfff, ..] => 4134,
            [0x2408, 0x8120, ..] => 9929,
            [0x2401, 0x8a00, ..] => 10099,
            [0x2408, 0..=0xfff | 0x8000..=0x8fff, ..] => 4837,
            [0x2402, 0x4f00, 0xf000..=0xffff, ..] => 58807,
            [0x2402, 0x4f00, ..] | [0x2409, 0..=0xfff | 0x8000 | 0x8080, ..] => 58453,
            [0x2001, 0x218, ..] => 2914,
            [0x2001, 0x240, ..] => 2497,
            _ => 0,
        },
    }
}

type Classification = (&'static str, &'static str, &'static str, &'static str);
fn classify_hops(slot: &str, hops: &[IpAddr], asns: &Asns) -> Classification {
    let mut seen = HashSet::new();
    let mut gateway = false;
    let mut gt = false;
    let mut foreign = None;
    let mut used_lookup = false;
    let mut used_prefix = false;
    for &hop in hops {
        if slot.ends_with('4') != hop.is_ipv4() || !lookup_address(hop) {
            continue;
        }
        let asn = if let Some(&asn) = asns.get(&hop) {
            used_lookup = true;
            asn
        } else {
            let inferred = prefix_asn(hop);
            used_prefix |= inferred != 0;
            inferred
        };
        let after_gateway = std::mem::take(&mut gateway);
        match asn {
            4809 => {
                gateway =
                    after_gateway || matches!(hop, IpAddr::V4(v) if v.octets()[..3] == [59,43,245]);
                gt = false;
            }
            4134 | 4811 | 4812 | 4847 | 23724 => gt |= after_gateway,
            17676 => foreign = Some(("软银", "optimized", "AS17676")),
            2497 => foreign = Some(("IIJ", "optimized", "AS2497")),
            2914 => foreign = Some(("NTT", "standard", "AS2914")),
            _ => {}
        }
        seen.insert(asn);
    }
    let cu_premium = seen.contains(&9929);
    let cm_premium = seen.contains(&58807);
    let cu = seen.contains(&4837) || seen.contains(&4808);
    let cu_entry_only = seen.contains(&10099) && !cu_premium && !cu;
    let cm = seen
        .iter()
        .any(|a| matches!(a, 58453 | 9808 | 56040..=56048));
    let unicom = ("9929", "premium", "AS9929");
    let mobile = ("CMIN2", "premium", "AS58807");
    let (line, tier, asn) = match slot {
        "ct4" if gt => ("CN2 GT", "optimized", "AS4809"),
        "cu4" | "cu6" if cu_premium => unicom,
        "cm4" | "cm6" if cm_premium => mobile,
        _ if seen.contains(&23764) => ("CTG GIA", "premium", "AS23764"),
        _ if seen.contains(&4809) => ("CN2 GIA", "premium", "AS4809"),
        _ if cu_premium => unicom,
        _ if cm_premium => mobile,
        _ if cu_entry_only => ("10099", "optimized", "AS10099"),
        "cm4" | "cm6" if cm => ("CMI", "standard", "AS58453"),
        _ if cu => ("4837", "standard", "AS4837"),
        _ if seen.contains(&4134) || seen.contains(&4847) => ("163", "standard", "AS4134"),
        _ if cm => ("CMI", "standard", "AS58453"),
        _ if !seen.is_empty() => foreign.unwrap_or(("普通", "standard", "")),
        _ => return ("未知", "unknown", "", "无有效响应"),
    };
    let source = match (used_lookup, used_prefix) {
        (true, true) => "ASN与前缀推断",
        (true, false) => "ASN推断",
        (false, true) => "前缀推断",
        (false, false) => "未识别骨干",
    };
    (line, tier, asn, source)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tcp_quote_v4(target: Ipv4Addr) -> Vec<u8> {
        let mut a = vec![0; 24 + 8 + 24 + 8];
        a[0] = 0x46;
        a[3] = a.len() as u8;
        a[9] = 1;
        a[24] = 11;
        a[32] = 0x46;
        a[35] = 64; // The quoted SYN is longer than the available quote.
        a[41] = 6;
        a[44..48].copy_from_slice(&Ipv4Addr::LOCALHOST.octets());
        a[48..52].copy_from_slice(&target.octets());
        a
    }

    #[test]
    fn tcp_quotes() {
        let v4 = Ipv4Addr::new(1, 2, 3, 4);
        let v6 = "2402:4f00::1".parse::<Ipv6Addr>().unwrap();
        let a = tcp_quote_v4(v4);
        let mut b = vec![0; 8 + 40 + 16 + 8];
        b[0] = 3;
        b[8] = 0x60;
        b[13] = 48;
        b[14] = 0;
        b[16..32].copy_from_slice(&Ipv6Addr::LOCALHOST.octets());
        b[32..48].copy_from_slice(&v6.octets());
        b[48] = 44;
        b[56] = 6;
        for (mut packet, target, other, offset, unreachable) in [
            (a, IpAddr::V4(v4), IpAddr::V4(Ipv4Addr::LOCALHOST), 24, 3),
            (b, IpAddr::V6(v6), IpAddr::V6(Ipv6Addr::LOCALHOST), 0, 1),
        ] {
            let pos = packet.len() - 8;
            packet[pos..pos + 4].copy_from_slice(&[0x12, 0x34, 0, 80]);
            let socket = if target.is_ipv4() {
                TcpSocket::new_v4()
            } else {
                TcpSocket::new_v6()
            }
            .unwrap();
            let mut probes = [
                (None, SocketAddr::new(other, 0x1234)),
                (Some(socket), SocketAddr::new(other, 0x1234)),
            ];
            for len in 0..packet.len() {
                assert_eq!(quoted_tcp(&packet[..len], target, 80, &probes), None);
            }
            assert_eq!(quoted_tcp(&packet, target, 80, &probes), Some((1, false)));
            assert_eq!(quoted_tcp(&packet, other, 80, &probes), None);
            assert_eq!(quoted_tcp(&packet, target, 443, &probes), None);
            probes[1].1.set_port(4321);
            assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
            probes[1].1 = SocketAddr::new(target, 0x1234);
            assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
            probes[1].1.set_ip(other);
            packet[offset] = unreachable;
            assert_eq!(quoted_tcp(&packet, target, 80, &probes), Some((1, true)));
            if target.is_ipv6() {
                packet[13] = 23; // Two extension headers plus seven TCP bytes.
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
                packet[13] = 24;
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), Some((1, true)));
                packet[59] = 8;
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
                packet[49] = 255;
            } else {
                packet[3] = 31;
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
                packet[3] = packet.len() as u8;
                packet[35] = 31;
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
                packet[35] = 32;
                assert_eq!(quoted_tcp(&packet, target, 80, &probes), Some((1, true)));
                packet[41] = 17;
            }
            assert_eq!(quoted_tcp(&packet, target, 80, &probes), None);
        }
    }

    #[test]
    fn tcp_terminal_errors() {
        assert!(tcp_terminal(None));
        assert!(tcp_terminal(Some(libc::ECONNREFUSED)));
        for code in [
            libc::EHOSTUNREACH,
            libc::ENETUNREACH,
            libc::ETIMEDOUT,
            libc::EINPROGRESS,
        ] {
            assert!(!tcp_terminal(Some(code)));
        }
    }

    #[test]
    fn tcp_quotes_survive_full_batch() {
        let raw = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        raw.set_nonblocking(true).unwrap();
        let addr = raw.local_addr().unwrap();
        let target = Ipv4Addr::new(192, 0, 2, 1);
        let mut probes = [1, 2, 3].map(|port| {
            (
                Some(TcpSocket::new_v4().unwrap()),
                SocketAddr::new(addr.ip(), port),
            )
        });
        // TCP polling stopped after asynchronous errors on all three probes.
        let mut polls = [libc::pollfd {
            fd: -1,
            events: 0,
            revents: 0,
        }; 3];
        let mut replies = [None; 3];
        for _ in 0..ICMP_BATCH {
            raw.send_to(&[0], addr).unwrap();
        }
        let mut packet = tcp_quote_v4(target);
        for (kind, port) in [(11, 1), (3, 3)] {
            packet[24] = kind;
            packet[56..60].copy_from_slice(&[0, port, 0, 80]);
            raw.send_to(&packet, addr).unwrap();
        }
        for expected in [None, Some(3)] {
            assert_eq!(
                tcp_replies(
                    &raw,
                    true,
                    target.into(),
                    80,
                    &mut probes,
                    &mut polls,
                    &mut replies
                ),
                expected
            );
            if expected.is_none() {
                assert!(probes.iter().all(|p| p.0.is_some()));
            }
        }
        assert_eq!(replies, [Some(addr.ip()), None, Some(addr.ip())]);
        assert!(probes.iter().all(|p| p.0.is_none()));
    }

    #[test]
    fn mixed_paths_and_reserved_hops() {
        let hops =
            ["59.43.245.1", "192.0.2.1", "198.18.1.1", "202.97.1.1"].map(|ip| ip.parse().unwrap());
        let asns = Asns::from([(hops[1], 58807), (hops[2], 9929)]);
        assert_eq!(
            classify_hops("ct4", &hops, &asns),
            ("CN2 GT", "optimized", "AS4809", "前缀推断")
        );
        assert_eq!(classify_hops("ct4", &hops[1..3], &asns).0, "未知");
        let ips = ["1.1.1.1", "8.8.8.8"].map(|ip| ip.parse().unwrap());
        assert_eq!(classify_hops("cu4", &ips, &Asns::new()).3, "未识别骨干");
        for (asn, line) in [
            (4809, "CN2 GIA"),
            (23764, "CTG GIA"),
            (58807, "CMIN2"),
            (9929, "9929"),
        ] {
            let map = Asns::from([(ips[0], 10099), (ips[1], asn)]);
            assert_eq!(classify_hops("cu4", &ips, &map).0, line);
            assert_eq!(classify_hops("cu4", &[ips[1], ips[0]], &map).0, line);
        }
    }

    #[test]
    fn cymru_response_and_privacy() {
        let rows = "AS | IP | AS Name\r\n58807 | 223.120.20.1 | CM\n123 9929 | 2408::1 | CU\nNA | 8.8.8.8\nfoo 4134 | 1.1.1.1\n123 | invalid\n0 | 9.9.9.9\n";
        assert_eq!(
            parse_asns(rows),
            Asns::from([
                ("223.120.20.1".parse().unwrap(), 58807),
                ("2408::1".parse().unwrap(), 9929)
            ])
        );
        for addr in [
            "10.1.1.1",
            "127.0.0.1",
            "100.64.0.1",
            "0.0.0.1",
            "198.18.0.1",
            "192.0.2.1",
            "240.0.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "2001:db8::1",
            "3fff::1",
        ] {
            assert!(!lookup_address(addr.parse().unwrap()), "{addr}");
        }
        assert!(lookup_address("2402:4f00::1".parse().unwrap()));
    }

    #[tokio::test]
    async fn batch_whois() {
        let ips = HashSet::from(["223.120.20.1".parse().unwrap(), "2408::1".parse().unwrap()]);
        for oversized in [false, true] {
            let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let client = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let server = async {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0u8; b"begin\n223.120.20.1\n2408::1\nend\n".len()];
                stream.read_exact(&mut request).await.unwrap();
                let lines = std::str::from_utf8(&request).unwrap();
                let body = lines
                    .strip_prefix("begin\n")
                    .unwrap()
                    .strip_suffix("end\n")
                    .unwrap();
                assert_eq!(
                    body.lines()
                        .map(|s| s.parse::<IpAddr>().unwrap())
                        .collect::<HashSet<_>>(),
                    ips
                );
                let mut response = b"58807 | 223.120.20.1\n9929 | 1.1.1.1\n".to_vec();
                if oversized {
                    response.resize(65537, b' ');
                }
                stream.write_all(&response).await.unwrap();
            };
            let (_, map) = tokio::join!(server, query_asns(client, &ips));
            if oversized {
                assert!(map.is_none());
            } else {
                assert_eq!(
                    map.unwrap(),
                    Asns::from([("223.120.20.1".parse().unwrap(), 58807)])
                );
            }
        }
    }

    #[test]
    fn asn_precedence() {
        for (slot, addr, number, expected) in [
            ("cm6", "2402:4f00:1234::1", 58807, "CMIN2"),
            ("cm4", "223.120.20.1", 58807, "CMIN2"),
            ("cm4", "223.120.134.1", 58453, "CMI"),
            ("cm6", "2402:4f00:f000::1", 9808, "CMI"),
            ("cm4", "1.1.1.1", 56048, "CMI"),
            ("cu6", "2408:8000::1", 9929, "9929"),
            ("cu6", "2408:8120::1", 4808, "4837"),
            ("cu4", "219.158.1.1", 10099, "10099"),
            ("ct4", "59.43.1.1", 23764, "CTG GIA"),
            ("ct6", "240e:1::1", 4809, "CN2 GIA"),
            ("ct4", "59.43.1.1", 4847, "163"),
            ("ct4", "59.43.1.1", 99999, "普通"),
            ("ct4", "1.1.1.1", 17676, "软银"),
            ("cu4", "1.1.1.1", 2497, "IIJ"),
            ("cm4", "1.1.1.1", 2914, "NTT"),
        ] {
            let ip = addr.parse().unwrap();
            let result = classify_hops(slot, &[ip], &Asns::from([(ip, number)]));
            assert_eq!(
                (result.0, result.3),
                (expected, "ASN推断"),
                "{addr} AS{number}"
            );
        }
        let hops = ["59.43.245.1", "1.1.1.1"].map(|s| s.parse().unwrap());
        for number in [4134, 4811, 4812, 4847, 23724] {
            assert_eq!(
                classify_hops("ct4", &hops, &Asns::from([(hops[1], number)])),
                ("CN2 GT", "optimized", "AS4809", "ASN与前缀推断")
            );
        }
        assert_eq!(
            classify_hops("ct4", &hops, &Asns::from([(hops[1], 23764)])).0,
            "CTG GIA"
        );
        for addr in [
            "203.22.178.1",
            "203.22.179.1",
            "203.22.182.1",
            "203.128.224.1",
            "69.194.1.1",
            "2400:9380::1",
        ] {
            assert_eq!(prefix_asn(addr.parse().unwrap()), 23764);
        }
        assert_eq!(prefix_asn("103.214.1.1".parse().unwrap()), 10099);
    }

    #[test]
    #[ignore = "requires CAP_NET_RAW in a loopback-only namespace"]
    fn raw_tcp_loopback() {
        for ip in [
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            let listener = std::net::TcpListener::bind((ip, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            assert_eq!(trace_route(ip, Some(port)), Some(("TCP", vec![])));
            drop(listener);
            assert_eq!(trace_route(ip, Some(port)), Some(("TCP", vec![])));
        }
    }

    #[test]
    fn tcp_local_connect_and_refusal() {
        for ip in [
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            let listener = std::net::TcpListener::bind((ip, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            // An idle datagram socket substitutes for raw ICMP without CAP_NET_RAW.
            let raw = UdpSocket::bind((ip, 0)).unwrap();
            raw.set_nonblocking(true).unwrap();
            assert!(tcp_trace(&raw, ip, port).unwrap().is_empty());
            drop(listener);
            assert!(tcp_trace(&raw, ip, port).unwrap().is_empty());
            let (method, hops) = trace_route(ip, Some(port)).unwrap();
            match method {
                "TCP" => assert!(hops.is_empty()),
                "UDP" => assert_eq!(hops, [ip]),
                _ => unreachable!(),
            }
        }
    }

    #[test]
    fn classifications() {
        for (slot, addrs, line, tier, asn) in [
            (
                "cu4",
                "218.105.1.1 103.214.1.1",
                "9929",
                "premium",
                "AS9929",
            ),
            (
                "cu4",
                "219.158.1.1 103.214.1.1",
                "4837",
                "standard",
                "AS4837",
            ),
            ("ct4", "59.43.1.1", "CN2 GIA", "premium", "AS4809"),
            (
                "ct4",
                "202.97.0.1 59.43.0.1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            (
                "ct4",
                "59.43.0.1 202.97.0.1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            (
                "ct4",
                "59.43.245.1 59.43.1.1 10.0.0.1 202.97.0.1",
                "CN2 GT",
                "optimized",
                "AS4809",
            ),
            (
                "ct4",
                "59.43.245.1 202.96.0.1",
                "CN2 GT",
                "optimized",
                "AS4809",
            ),
            (
                "ct4",
                "59.43.245.1 202.97.1.1 59.43.2.1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            (
                "ct4",
                "59.43.245.1 129.250.1.1 202.97.1.1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            ("ct4", "202.97.1.2", "163", "standard", "AS4134"),
            ("ct4", "218.105.1.1", "9929", "premium", "AS9929"),
            ("ct4", "223.120.137.1", "CMIN2", "premium", "AS58807"),
            ("ct4", "221.176.1.1", "CMI", "standard", "AS58453"),
            (
                "cu4",
                "162.219.32.1 210.14.192.1 219.158.1.1",
                "9929",
                "premium",
                "AS9929",
            ),
            (
                "cu4",
                "203.160.66.1 219.158.1.1",
                "4837",
                "standard",
                "AS4837",
            ),
            ("cu4", "162.219.39.1", "10099", "optimized", "AS10099"),
            ("cu4", "210.51.1.1 59.43.1.1", "9929", "premium", "AS9929"),
            (
                "cu4",
                "59.43.0.2 219.158.1.1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            (
                "cm4",
                "223.120.128.0 221.183.1.1",
                "CMIN2",
                "premium",
                "AS58807",
            ),
            ("cm4", "223.120.255.255", "CMIN2", "premium", "AS58807"),
            (
                "cm4",
                "223.120.17.1 223.119.8.1 111.24.0.1",
                "CMIN2",
                "premium",
                "AS58807",
            ),
            ("cm4", "223.118.32.1", "CMIN2", "premium", "AS58807"),
            (
                "cm4",
                "223.119.33.1 223.120.127.255",
                "CMI",
                "standard",
                "AS58453",
            ),
            (
                "cm4",
                "223.120.16.1 223.120.22.1 221.183.110.1",
                "CMI",
                "standard",
                "AS58453",
            ),
            (
                "cm4",
                "59.43.1.1 223.120.134.2",
                "CMIN2",
                "premium",
                "AS58807",
            ),
            ("cm4", "210.51.1.1", "9929", "premium", "AS9929"),
            (
                "ct6",
                "240e:0:a::1 240e:1::2",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            ("ct6", "240e:0:4::1", "CN2 GIA", "premium", "AS4809"),
            (
                "ct6",
                "2605:9d80::1 240e:fff::1",
                "CN2 GIA",
                "premium",
                "AS4809",
            ),
            ("ct6", "240e:fff::1", "163", "standard", "AS4134"),
            ("ct6", "2001:218::1", "NTT", "standard", "AS2914"),
            (
                "cu6",
                "2401:8a00::1 2408:8120:2::1 2408:8000::1",
                "9929",
                "premium",
                "AS9929",
            ),
            (
                "cu6",
                "2401:8a00::1 2408:8000:2::1",
                "4837",
                "standard",
                "AS4837",
            ),
            ("cu6", "2401:8a00::1", "10099", "optimized", "AS10099"),
            ("cu6", "2408:87ff::1", "4837", "standard", "AS4837"),
            ("cu6", "2001:240::1", "IIJ", "optimized", "AS2497"),
            (
                "cm6",
                "2402:4f00:f000::1 2409:8080::1",
                "CMIN2",
                "premium",
                "AS58807",
            ),
            (
                "cm6",
                "2402:4f00::1 2402:4f00:ffff::1 2409:1::1",
                "CMIN2",
                "premium",
                "AS58807",
            ),
            ("cm6", "2402:4f00:efff::1", "CMI", "standard", "AS58453"),
            (
                "cm6",
                "2409:8080::1 2409:8000:2::1",
                "CMI",
                "standard",
                "AS58453",
            ),
            ("cm6", "2409:1::1", "CMI", "standard", "AS58453"),
            ("ct4", "221.111.1.1", "软银", "optimized", "AS17676"),
            ("cu4", "210.130.1.1", "IIJ", "optimized", "AS2497"),
            ("cm4", "129.250.1.1", "NTT", "standard", "AS2914"),
            ("ct4", "129.250.0.1 202.97.1.1", "163", "standard", "AS4134"),
            ("ct4", "1.1.1.1 8.8.8.8", "普通", "standard", ""),
            ("ct6", "240e:1000::1", "普通", "standard", ""),
            ("ct4", "", "未知", "unknown", ""),
            (
                "cu4",
                "10.0.0.1 127.0.0.1 100.64.0.1",
                "未知",
                "unknown",
                "",
            ),
            ("cm6", "fe80::1 ::1 fd00::1", "未知", "unknown", ""),
        ] {
            let hops: Vec<IpAddr> = addrs
                .split_whitespace()
                .map(|ip| ip.parse().unwrap())
                .collect();
            let (l, t, a, d) = classify_hops(slot, &hops, &Asns::new());
            assert_eq!((l, t, a), (line, tier, asn), "{slot} {addrs}");
            assert!(d.chars().count() <= 128 && !d.contains(['.', ':']));
        }
    }

    #[test]
    fn trace_target_formats() {
        for (slot, addr) in TARGETS {
            let target = TraceTarget::parse(slot, addr).unwrap();
            assert_eq!(target.port, Some(80));
            assert_eq!(
                target.host,
                format!("gd-{}-v{}.ip.zstaticcdn.com", &slot[..2], &slot[2..])
            );
        }
        for host in ["gd-ct-v4.ip.zstaticcdn.com", "8.8.8.8"] {
            let target = TraceTarget::parse("ct4", &format!(" {host}:80 ")).unwrap();
            assert_eq!(target.host, host);
            assert_eq!(target.port, Some(80));
        }
        let domain = TraceTarget::parse("ct6", "CDN.Example.org.:443").unwrap();
        assert_eq!(domain.host, "cdn.example.org");
        assert_eq!(domain.port, Some(443));
        let ip = TraceTarget::parse("ct6", "[2606:4700:0000::A]:65535").unwrap();
        assert_eq!(ip.host, "2606:4700::a");
        assert_eq!(ip.port, Some(65535));
        assert_eq!(ip.resolve("ct4"), None);
        assert_eq!(
            TraceTarget::parse("ct4", "8.8.8.8:1").unwrap().port,
            Some(1)
        );
        assert_eq!(TraceTarget::parse("ct4", "example.org").unwrap().port, None);
        for bad in [
            "x.local",
            "x.localhost",
            "x.internal",
            "x.lan",
            "x.arpa",
            "x.invalid",
            "x.123",
            "a..org",
            "a.org..",
            "a_b.org",
            "-a.org",
            "x-.org",
            "a b.org",
            "a.org:0",
            "a.org:01",
            "a.org:+1",
            "a.org:65536",
            "[example.org]:80",
            "[8.8.8.8]:1",
            "127.0.0.1:80",
            "[2001::1%eth0]:80",
            "[::ffff:8.8.8.8]:80",
        ] {
            for slot in ["ct4", "ct6"] {
                assert!(TraceTarget::parse(slot, bad).is_none(), "{bad}");
            }
        }
    }

    #[test]
    fn trace_target_overrides() {
        let trigger = Trigger::default();
        let defaults = trigger.targets.borrow().clone();
        trigger.set_targets(&json!({"ct4":" 8.8.8.8 ", "cu4":"10.0.0.1","cm4":"100.64.0.1","ct6":"2606:4700:4700::1111","cu6":"::ffff:8.8.8.8","cm6":"fd00::1"}));
        let mut expected = defaults.clone();
        expected[0].1 = TraceTarget {
            host: "8.8.8.8".into(),
            port: None,
        };
        expected[3].1 = TraceTarget {
            host: "2606:4700:4700::1111".into(),
            port: None,
        };
        assert_eq!(*trigger.targets.borrow(), expected);
        for bad in [
            "127.0.0.1",
            "169.254.0.1",
            "255.255.255.255",
            "0.0.0.0",
            "224.0.0.1",
            "100.127.255.255",
            "240e::1",
            "invalid",
        ] {
            trigger
                .set_targets(&json!({"ct4":bad,"ct6":"8.8.8.8","cu6":"fe80::1","cm6":"4000::1"}));
            assert_eq!(*trigger.targets.borrow(), defaults);
        }
        trigger.set_targets(&json!({"cu4":"1.1.1.1"}));
        trigger.set_targets(&serde_json::Value::Null);
        assert_eq!(*trigger.targets.borrow(), defaults);
    }

    #[tokio::test]
    async fn coalesce_until_upload_finishes() {
        let trigger = Trigger::default();
        trigger.request();
        trigger.wake.notified().await;
        trigger.request();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), trigger.wake.notified())
                .await
                .is_err()
        );
        trigger.busy.store(false, Ordering::Relaxed);
        trigger.request();
        tokio::time::timeout(Duration::from_secs(1), trigger.wake.notified())
            .await
            .unwrap();
    }

    #[test]
    fn delayed_udp_destination() {
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let server = UdpSocket::bind((ip, 0)).unwrap();
        let port = server.local_addr().unwrap().port();
        server
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let responder = std::thread::spawn(move || {
            let mut peers = Vec::new();
            for _ in 0..5 {
                peers.push(server.recv_from(&mut [0]).unwrap().1);
            }
            // A higher TTL finishes first. Only the lower outstanding TTL should retry.
            server.send_to(&[1], peers[1]).unwrap();
            let retry = server.recv_from(&mut [0]).unwrap().1;
            assert_eq!(retry, peers[0]);
            server.send_to(&[1], retry).unwrap();
        });
        assert_eq!(trace(ip, port).unwrap(), [ip]);
        responder.join().unwrap();
    }

    #[test]
    #[ignore = "requires Linux loopback ICMP errors"]
    fn loopback_error_queue() {
        for ip in [
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            let port = UdpSocket::bind((ip, 0))
                .unwrap()
                .local_addr()
                .unwrap()
                .port();
            assert_eq!(trace(ip, port).unwrap(), [ip]);
        }
    }
}
