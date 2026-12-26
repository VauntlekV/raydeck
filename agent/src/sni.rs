use crate::{Agent, transport::https_get};
use anyhow::{Result, ensure};
use futures_util::{StreamExt, stream};
use http_body_util::Full;
use hyper::{Request, body::Bytes, client::conn::http2};
use hyper_util::rt::{TokioExecutor, TokioIo};
use regex_lite::Regex;
use rustls::{ClientConfig, RootCertStore, version::TLS13};
use rustls_pki_types::ServerName;
use serde::Serialize;
use serde_json::json;
use std::{
    cell::Cell,
    ffi::{CStr, CString},
    net::{IpAddr, SocketAddr},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::{
    net::TcpStream,
    sync::{Notify, Semaphore, watch},
    time::timeout,
};
use tokio_rustls::TlsConnector;

pub const CAP: &str = "sni-probe-v1";
const LIMIT: Duration = Duration::from_secs(5);
const CONCURRENCY: usize = 4;
static SLOTS: Semaphore = Semaphore::const_new(CONCURRENCY);

// Keep the order and provider signatures in sync with vkit's landing/deploy.sh.
const SNI_SPEED: &[&str] = &[
    "lg.tok.hosthatch.com",
    "lg.sel.hosthatch.com",
    "lg.hkg.hosthatch.com",
    "lg.sgp.hosthatch.com",
    "lg.syd.hosthatch.com",
    "mel-au-ping.vultr.com",
    "bom-in-ping.vultr.com",
    "del-in-ping.vultr.com",
    "blr-in-ping.vultr.com",
    "lg.lax.hosthatch.com",
    "lg.chi.hosthatch.com",
    "lg.nyc.hosthatch.com",
    "tor-ca-ping.vultr.com",
    "mex-mx-ping.vultr.com",
    "sao-br-ping.vultr.com",
    "scl-cl-ping.vultr.com",
    "lg.ams.hosthatch.com",
    "lg.sto.hosthatch.com",
    "lg.osl.hosthatch.com",
    "lg.lon.hosthatch.com",
    "lg.vie.hosthatch.com",
    "lg.zrh.hosthatch.com",
    "fra-de-ping.vultr.com",
    "waw-pl-ping.vultr.com",
    "par-fr-ping.vultr.com",
    "man-uk-ping.vultr.com",
    "mad-es-ping.vultr.com",
    "tlv-il-ping.vultr.com",
    "jnb-za-ping.vultr.com",
];
const SNI_US_WEST: &[&str] = &[
    "www.sdsc.edu",
    "www.ics.uci.edu",
    "www.sandiego.edu",
    "www.washington.edu",
    "www.reed.edu",
    "www.up.edu",
    "www.unr.edu",
    "foothill.edu",
    "www.hmc.edu",
    "www.cpp.edu",
    "www.lmu.edu",
    "www.csueastbay.edu",
    "www.calacademy.org",
    "www.sonic.com",
    "www.quadranet.com",
];
const SNI_JP: &[&str] = &[
    "www.tmu.ac.jp",
    "www.toyo.ac.jp",
    "www.tufs.ac.jp",
    "www.saitama-u.ac.jp",
    "www.u-toyama.ac.jp",
    "www.kanazawa-u.ac.jp",
    "www.aoyama.ac.jp",
    "www.chuo-u.ac.jp",
    "www.konan-u.ac.jp",
    "www.ritsumei.ac.jp",
    "www.ryukoku.ac.jp",
    "www.hit-u.ac.jp",
    "www.nig.ac.jp",
    "www.seinan-gu.ac.jp",
    "www.kindai.ac.jp",
    "www.yamada-denki.jp",
    "www.nojima.co.jp",
];
const SNI_HK: &[&str] = &[
    "hkust.edu.hk",
    "lib.hku.hk",
    "www.hkapa.edu",
    "www.chuhai.edu.hk",
    "www.hsu.edu.hk",
    "www.um.edu.mo",
    "www.hkah.org.hk",
    "www.hkisp.org.hk",
    "www.citybus.com.hk",
    "www.sogo.com.hk",
];
const SNI_SG: &[&str] = &[
    "www.tll.org.sg",
    "www.stengg.com",
    "www.transcab.com.sg",
    "www.bestdenki.com.sg",
    "www.aztech.com",
    "www.sea.com",
    "www.guocoland.com.sg",
];
static BANNED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"microsoft|(^|\.)(msn|bing|live|office|office365|azure|azureedge|windows|windowsupdate|xbox|skype|msedge)\.(com|net)$").unwrap()
});
static CDN_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(cloudflare\.net|cloudfront\.net|akamaized\.net|akamai(hd|edge)?\.net|akadns\.net|edgesuite\.net|edgekey\.net|fastlylb\.net|fastly(-edge|dns)?\.(net|com)|netlify\.app|webaccel\.jp|cdn\.hstgr\.net|incapdns\.net|b-cdn\.net|edgeone\.app|eo\.dnse[0-9]+\.com|cdn\.dnsv1\.com|alicdn\.com|kunlun[a-z]*\.com)\.?([[:space:]]|$)").unwrap()
});
static CDN_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(cf-ray|cf-cache-status|x-amz-cf-(id|pop)|x-akamai-[^:]+|x-fastly-[^:]+|fastly-debug-digest|x-nf-request-id|x-hcdn-[^:]+|x-iinfo|eo-ray|x-cdn-request-id):|^server:[[:space:]]*(cloudflare|akamaighost|cloudfront|netlify|hcdn|tencentedgeone|bunnycdn|cdnfly)|^(via|x-cache|x-cdn):.*(cloudfront|imperva|akamai|fastly)|^x-served-by:[[:space:]]*cache-[a-z]{3}[0-9]+-").unwrap()
});

fn region(trace: &str) -> &'static str {
    let field = |prefix: &str| {
        trace
            .lines()
            .find_map(|line| line.strip_prefix(prefix))
            .unwrap_or("")
    };
    let colo = field("colo=");
    match field("loc=") {
        "JP" | "KR" => "jp",
        "HK" | "MO" | "TW" => "hk",
        "SG" | "MY" | "ID" | "TH" | "VN" | "PH" => "sg",
        "US" | "CA"
            if "LAX SJC SFO SEA PDX PHX LAS SAN SMF SLC DEN FAT OAK BUR ONT YVR"
                .split_whitespace()
                .any(|c| c == colo) =>
        {
            "us-west"
        }
        _ => "",
    }
}
async fn detect() -> &'static str {
    for v4 in [true, false] {
        if let Ok(Ok(data)) = timeout(
            LIMIT,
            https_get(
                "https://www.cloudflare.com/cdn-cgi/trace",
                16 << 10,
                0,
                None,
                v4,
            ),
        )
        .await
        {
            return region(std::str::from_utf8(&data).unwrap_or_default());
        }
    }
    ""
}

fn resolve(domain: &str) -> Result<Option<Vec<SocketAddr>>> {
    let host = CString::new(domain)?;
    let mut result = std::ptr::null_mut();
    let mut addresses = Vec::new();
    let mut cdn = false;
    // SAFETY: getaddrinfo owns this list until freeaddrinfo. Copy addresses by family before freeing it.
    unsafe {
        let mut hints: libc::addrinfo = std::mem::zeroed();
        hints.ai_flags = libc::AI_CANONNAME;
        hints.ai_socktype = libc::SOCK_STREAM;
        ensure!(libc::getaddrinfo(host.as_ptr(), std::ptr::null(), &hints, &mut result) == 0);
        let mut next = result;
        while let Some(entry) = next.as_ref() {
            next = entry.ai_next;
            if !entry.ai_canonname.is_null()
                && CDN_NAME.is_match(
                    &CStr::from_ptr(entry.ai_canonname)
                        .to_string_lossy()
                        .to_ascii_lowercase(),
                )
            {
                cdn = true;
                break;
            }
            let ip = match entry.ai_family {
                libc::AF_INET => IpAddr::from(
                    (*entry.ai_addr.cast::<libc::sockaddr_in>())
                        .sin_addr
                        .s_addr
                        .to_ne_bytes(),
                ),
                libc::AF_INET6 => IpAddr::from(
                    (*entry.ai_addr.cast::<libc::sockaddr_in6>())
                        .sin6_addr
                        .s6_addr,
                ),
                _ => continue,
            };
            if crate::trace::lookup_address(ip) {
                addresses.push(SocketAddr::new(ip, 443));
            }
        }
        libc::freeaddrinfo(result);
    }
    Ok((!cdn).then_some(addresses))
}

// getaddrinfo exposes only the canonical name. vkit also checks NSS aliases.
async fn cdn_alias(domain: &str) -> bool {
    let output = tokio::process::Command::new("getent")
        .args(["hosts", domain])
        .kill_on_drop(true)
        .output()
        .await;
    output.is_ok_and(|out| {
        CDN_NAME.is_match(&String::from_utf8_lossy(&out.stdout).to_ascii_lowercase())
    })
}

fn connector() -> Result<TlsConnector> {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut config = ClientConfig::builder_with_provider(crate::transport::provider())
        .with_protocol_versions(&[&TLS13])?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec()];
    Ok(TlsConnector::from(Arc::new(config)))
}

fn cdn_headers(headers: &hyper::HeaderMap) -> bool {
    headers.iter().any(|(key, value)| {
        CDN_HEADER.is_match(&format!(
            "{key}:{}",
            String::from_utf8_lossy(value.as_bytes()).to_ascii_lowercase()
        ))
    })
}

async fn attempt(domain: &'static str, tls: &TlsConnector) -> Result<Option<u64>> {
    // A timed-out getaddrinfo keeps running. Hold its slot until the blocking call exits.
    let permit = SLOTS.acquire().await?;
    let (_permit, addresses) =
        tokio::task::spawn_blocking(move || (permit, resolve(domain))).await?;
    let Some(addresses) = addresses? else {
        return Ok(None);
    };
    if cdn_alias(domain).await {
        return Ok(None);
    }
    let start = Instant::now();
    let tcp = TcpStream::connect(addresses.as_slice()).await?;
    let ms = (start.elapsed().as_secs_f64() * 1000.0).round() as u64;
    let io = tls.connect(ServerName::try_from(domain)?, tcp).await?;
    ensure!(io.get_ref().1.alpn_protocol() == Some(b"h2".as_slice()));
    let (mut sender, conn) = http2::handshake(TokioExecutor::new(), TokioIo::new(io)).await?;
    let req = Request::head(format!("https://{domain}/")).body(Full::new(Bytes::new()))?;
    tokio::select! {
        response = sender.send_request(req) => Ok((!cdn_headers(response?.headers())).then_some(ms)),
        _ = conn => anyhow::bail!("HTTP/2 connection closed"),
    }
}

fn excluded(domain: &str) -> bool {
    let lower = domain.to_ascii_lowercase();
    BANNED.is_match(&lower) || CDN_NAME.is_match(&lower)
}

async fn probe(domain: &'static str, tls: &TlsConnector) -> Option<u64> {
    if excluded(domain) {
        return None;
    }
    for _ in 0..2 {
        if let Ok(Ok(latency)) = timeout(LIMIT, attempt(domain, tls)).await {
            return latency;
        }
    }
    None
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    #[serde(skip)]
    index: usize,
    domain: &'static str,
    group: &'static str,
    latency_ms: u64,
}

fn rank(mut candidates: Vec<Candidate>) -> Vec<Candidate> {
    candidates.sort_unstable_by_key(|c| (c.latency_ms, c.index));
    candidates.truncate(64);
    candidates
}
async fn collect() -> Result<(&'static str, usize, Vec<Candidate>)> {
    let region = detect().await;
    let near = match region {
        "us-west" => SNI_US_WEST,
        "jp" => SNI_JP,
        "hk" => SNI_HK,
        "sg" => SNI_SG,
        _ => &[],
    };
    let tls = &connector()?;
    let sites = SNI_SPEED.iter().chain(near).copied().enumerate();
    let tested = SNI_SPEED.len() + near.len();
    let candidates = stream::iter(sites)
        .map(|(index, domain)| async move {
            let latency_ms = probe(domain, tls).await?;
            Some(Candidate {
                index,
                domain,
                group: if index < SNI_SPEED.len() {
                    "speed"
                } else {
                    "near"
                },
                latency_ms,
            })
        })
        .buffer_unordered(CONCURRENCY)
        .filter_map(std::future::ready)
        .collect()
        .await;
    Ok((region, tested, rank(candidates)))
}

#[derive(Default)]
pub struct Trigger {
    online: watch::Sender<bool>,
    busy: Cell<bool>,
    requested_at: Cell<i64>,
    wake: Notify,
}
impl Trigger {
    async fn deliver(&self, mut post: impl AsyncFnMut() -> bool) {
        let mut online = self.online.subscribe();
        while online.wait_for(|v| *v).await.is_ok() {
            if post().await {
                break;
            }
            // Keep the exact report and retry on the next successful hello.
            if online.changed().await.is_err() {
                break;
            }
        }
        self.busy.set(false);
    }
    pub fn set(&self, enabled: bool) {
        self.online.send_replace(enabled);
    }
    pub fn request(&self, at: i64) {
        if *self.online.borrow() && at > self.requested_at.get() && !self.busy.get() {
            self.requested_at.set(at);
            self.busy.set(true);
            self.wake.notify_one();
        }
    }
}

#[cfg(test)]
mod tests;

impl Agent {
    pub async fn sni_loop(&self) {
        if self.runtime.is_none() {
            return;
        }

        loop {
            self.sni.wake.notified().await;
            let started = Instant::now();
            let (region, tested, candidates) = collect().await.unwrap_or_default();
            // Use controller time even after a node clock correction or restart.
            let probed_at = self
                .sni
                .requested_at
                .get()
                .saturating_add(started.elapsed().as_millis() as i64);
            let error = if tested == 0 {
                "无法初始化 TLS 探测"
            } else if candidates.is_empty() {
                "没有可用的预设网站，请手动输入"
            } else {
                ""
            };
            let body = json!({
                "requestedAt": self.sni.requested_at.get(), "probedAt": probed_at, "region": region, "tested": tested,
                "candidates": candidates, "error": error
            })
            .to_string()
            .into_bytes();
            self.sni
                .deliver(|| async {
                    self.client
                        .post("sni-candidates", body.clone(), 204)
                        .await
                        .is_ok()
                })
                .await;
        }
    }
}
