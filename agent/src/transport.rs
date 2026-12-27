use anyhow::{Context, Result, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request, Uri, body::Bytes, client::conn::http1};
use hyper_util::rt::TokioIo;
use rustls::{ClientConfig, RootCertStore};
use rustls_pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject};
use serde_json::json;
use std::{
    cell::RefCell,
    fs,
    io::{Read, Write},
    os::unix::fs::DirBuilderExt,
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{TlsConnector, client::TlsStream};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use x509_parser::parse_x509_certificate;

const DIR: &str = "local/pki";
type Sender = http1::SendRequest<Full<Bytes>>;
trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

#[derive(Debug)]
pub struct HelloTooLarge;
impl std::fmt::Display for HelloTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("hello: 400")
    }
}
impl std::error::Error for HelloTooLarge {}
#[derive(Debug)]
pub struct CoreJobExpired;
impl std::fmt::Display for CoreJobExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("core/jobs: 409")
    }
}
impl std::error::Error for CoreJobExpired {}

pub struct Client {
    pub id: String,
    pub enrolled: bool,
    origin: String,
    authority: hyper::http::uri::Authority,
    ca: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
    identity: RefCell<Identity>,
    idle: RefCell<Vec<Sender>>,
    wake_seq: std::cell::Cell<Option<u64>>,
}
struct Identity {
    tls: Arc<ClientConfig>,
    expires: i64,
}
// musl 发行版选用 ring，暂不协商混合后量子密钥交换。
#[allow(deprecated)]
pub(crate) fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}
fn identity(
    ca: &CertificateDer,
    key: &PrivateKeyDer,
    cert: Option<CertificateDer>,
    id: &str,
) -> Result<Identity> {
    let mut roots = RootCertStore::empty();
    roots.add(ca.clone())?;
    let config = ClientConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_root_certificates(roots.clone());
    let Some(cert) = cert else {
        return Ok(Identity {
            tls: Arc::new(config.with_no_client_auth()),
            expires: 0,
        });
    };
    // id-kp-clientAuth 必须显式存在。
    webpki::EndEntityCert::try_from(&cert)?.verify_for_usage(
        provider().signature_verification_algorithms.all,
        &roots.roots,
        &[],
        UnixTime::now(),
        webpki::KeyUsage::required(&[43, 6, 1, 5, 5, 7, 3, 2]),
        None,
        None,
    )?;
    let (_, leaf) = parse_x509_certificate(&cert)?;
    ensure!(cn(&leaf)? == id, "identity mismatch");
    let expires = leaf.validity().not_after.timestamp();
    let tls = config.with_client_auth_cert(vec![cert.into_owned()], key.clone_key())?;
    Ok(Identity {
        tls: Arc::new(tls),
        expires,
    })
}
fn cn<'a>(leaf: &'a x509_parser::certificate::X509Certificate<'_>) -> Result<&'a str> {
    let mut names = leaf.subject().iter_common_name();
    let name = names.next().context("missing CN")?.as_str()?;
    ensure!(!name.is_empty() && names.next().is_none(), "invalid CN");
    Ok(name)
}
fn outer_config() -> Result<Arc<ClientConfig>> {
    let mut roots = RootCertStore::empty();
    if let Some(path) = std::env::var_os("SSL_CERT_FILE").filter(|p| Path::new(p).is_file()) {
        for cert in CertificateDer::pem_file_iter(path)? {
            roots.add(cert?)?;
        }
        ensure!(!roots.is_empty(), "empty SSL_CERT_FILE");
    } else {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        for path in [
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
            "/etc/ssl/ca-bundle.pem",
            "/etc/ssl/cert.pem",
        ] {
            if let Ok(certs) = CertificateDer::pem_file_iter(path) {
                roots.add_parsable_certificates(certs.flatten());
                break;
            }
        }
    }
    Ok(Arc::new(
        ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth(),
    ))
}
pub async fn download(url: &str, limit: usize) -> Result<Bytes> {
    https_get(url, limit, 10, Some("raydeck-agent/v1.4"), false).await
}

pub async fn https_get(
    url: &str,
    limit: usize,
    max_redirects: usize,
    user_agent: Option<&str>,
    ipv4_only: bool,
) -> Result<Bytes> {
    timeout(Duration::from_secs(60), async {
        let tls = TlsConnector::from(tokio::task::spawn_blocking(outer_config).await??);
        let mut uri: Uri = url.parse()?;
        for redirects in 0..=max_redirects {
            ensure!(uri.scheme_str() == Some("https"), "只允许 HTTPS 下载");
            let a = uri.authority().context("缺少下载地址")?;
            ensure!(!a.as_str().contains('@'), "下载地址无效");
            let host = a.host().trim_matches(['[', ']']);
            let endpoint = (host, a.port_u16().unwrap_or(443));
            let stream = if ipv4_only {
                let addresses: Vec<_> = tokio::net::lookup_host(endpoint)
                    .await?
                    .filter(|a| a.is_ipv4())
                    .collect();
                TcpStream::connect(addresses.as_slice()).await?
            } else {
                TcpStream::connect(endpoint).await?
            };
            let io = tls
                .connect(ServerName::try_from(host.to_owned())?, stream)
                .await?;
            let (mut sender, conn) = http1::handshake(TokioIo::new(io)).await?;
            let mut connection = tokio::task::JoinSet::new();
            connection.spawn(conn);
            let mut req = Request::get(uri.path_and_query().map_or("/", |p| p.as_str()))
                .header("Host", a.as_str());
            if let Some(ua) = user_agent {
                req = req.header("User-Agent", ua);
            }
            let req = req.body(Full::new(Bytes::new()))?;
            let resp = sender.send_request(req).await?;
            let code = resp.status().as_u16();
            if matches!(code, 301 | 302 | 303 | 307 | 308) {
                ensure!(redirects < max_redirects, "拒绝下载重定向");
                let next = resp
                    .headers()
                    .get("location")
                    .context("重定向地址无效")?
                    .to_str()?;
                uri = if next.starts_with("//") {
                    format!("https:{next}").parse()?
                } else if next.starts_with('/') {
                    format!("https://{a}{next}").parse()?
                } else if !next.contains(':') {
                    let dir = uri.path().rsplit_once('/').map_or("", |p| p.0);
                    format!("https://{a}{dir}/{next}").parse()?
                } else {
                    next.parse()?
                };
                continue;
            }
            ensure!(code == 200, "下载失败 HTTP {code}");
            return Ok(Limited::new(resp.into_body(), limit)
                .collect()
                .await
                .map_err(|_| anyhow::anyhow!("下载失败或超过大小限制"))?
                .to_bytes());
        }
        anyhow::bail!("拒绝下载重定向")
    })
    .await?
}
fn encode(label: &str, data: &[u8]) -> Vec<u8> {
    pem::encode(&pem::Pem::new(label, data)).into_bytes()
}
fn authority(origin: &str) -> Result<hyper::http::uri::Authority> {
    let uri: Uri = origin.parse()?;
    let a = uri.authority().context("missing host")?;
    ensure!(
        !a.as_str().contains('@')
            && !a.host().is_empty()
            && (origin == format!("https://{a}") || origin == format!("https://{a}/agent")),
        "invalid origin"
    );
    Ok(a.clone())
}
pub fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().context("missing parent")?)?;
    f.write_all(data)?;
    f.as_file().sync_all()?;
    f.persist(path)?;
    Ok(())
}
impl Client {
    pub fn load() -> Result<Self> {
        let dir = Path::new(DIR);
        let enrolled = dir.join("origin").try_exists()?;
        let origin = if enrolled {
            fs::read_to_string(dir.join("origin"))?
        } else {
            "https://127.0.0.1:18443".into()
        };
        let cert = CertificateDer::from_pem_file(dir.join("agent.crt"))?;
        let key = PrivateKeyDer::from_pem_file(dir.join("agent.key"))?;
        let ca = CertificateDer::from_pem_file(dir.join("ca.crt"))?;
        let id = cn(&parse_x509_certificate(&cert)?.1)?.to_owned();
        let identity = RefCell::new(identity(&ca, &key, Some(cert), &id)?);
        Ok(Self {
            id,
            enrolled,
            authority: authority(&origin)?,
            origin,
            ca,
            key,
            identity,
            idle: Default::default(),
            wake_seq: Default::default(),
        })
    }
    async fn tls<S: Stream>(&self, s: S, outer: bool) -> Result<TlsStream<S>> {
        let cfg = if outer {
            outer_config()?
        } else {
            self.identity.borrow().tls.clone()
        };
        let name = ServerName::try_from(self.authority.host().trim_matches(['[', ']']).to_owned())?;
        Ok(TlsConnector::from(cfg).connect(name, s).await?)
    }
    async fn connect(&self) -> Result<Sender> {
        let tcp = TcpStream::connect((
            self.authority.host().trim_matches(['[', ']']),
            self.authority.port_u16().unwrap_or(443),
        ))
        .await?;
        tcp.set_nodelay(true)?;
        let io: Box<dyn Stream> = if self.origin.ends_with("/agent") {
            let mut req = format!("wss://{}/agent", self.authority).into_client_request()?;
            req.headers_mut()
                .insert("Origin", format!("https://{}", self.authority).parse()?);
            let (ws, _) = client_async_with_config(
                req,
                self.tls(tcp, true).await?,
                Some(
                    WebSocketConfig::default()
                        .max_message_size(Some(65536))
                        .max_frame_size(Some(65536)),
                ),
            )
            .await?;
            let (io, other) = tokio::io::duplex(65536);
            let (mut r, mut w) = tokio::io::split(other);
            let (mut tx, mut rx) = ws.split();
            tokio::spawn(async move {
                let mut buf = [0; 16384];
                tokio::select! {
                    _ = async {
                        while let Ok(n) = r.read(&mut buf).await {
                            if n == 0 || tx.send(Message::binary(buf[..n].to_vec())).await.is_err() {
                                break
                            }
                        }
                    } => {},
                    _ = async {
                        while let Some(Ok(m)) = rx.next().await {
                            match m {
                                Message::Binary(b) => if w.write_all(&b).await.is_err() {break},
                                Message::Ping(_) | Message::Pong(_) => (),
                                _ => break,
                            }
                        }
                    } => {}
                }
            });
            Box::new(io)
        } else {
            Box::new(tcp)
        };
        let (sender, conn) = http1::handshake(TokioIo::new(self.tls(io, false).await?)).await?;
        tokio::spawn(conn);
        Ok(sender)
    }
    pub async fn post(&self, path: &str, data: Vec<u8>, expected: u16) -> Result<Bytes> {
        Ok(self.request(path, Some(data), expected).await?.0)
    }
    pub async fn config(&self) -> Result<(Bytes, bool)> {
        self.request("config", None, 200).await
    }
    pub async fn core_job(&self) -> Result<Bytes> {
        Ok(self.request("core/jobs", None, 200).await?.0)
    }
    async fn request(
        &self,
        path: &str,
        data: Option<Vec<u8>>,
        expected: u16,
    ) -> Result<(Bytes, bool)> {
        let wait = path == "policies";
        let get = data.is_none();
        let config = get && path == "config";
        if config {
            self.wake_seq.set(None);
        }
        timeout(Duration::from_secs(if wait { 55 } else { 15 }), async {
            let data = Bytes::from(data.unwrap_or_default());
            let request = || {
                let mut req = Request::builder()
                    .method(if get { "GET" } else { "POST" })
                    .uri(format!("/v1/{path}"))
                    .header("Host", self.authority.as_str())
                    .header("Content-Type", "application/json");
                if wait {
                    req = req.header("X-Raydeck-Wait", "1");
                    if let Some(seq) = self.wake_seq.get() {
                        req = req.header("X-Raydeck-Wake-Seq", seq);
                    }
                }
                req.body(Full::new(data.clone()))
            };
            let current = self.identity.borrow().tls.clone();
            let cached = self.idle.borrow_mut().pop().filter(Sender::is_ready);
            let reuse = cached.is_some();
            let mut sender = match cached {
                Some(s) => s,
                None => self.connect().await?,
            };
            let resp = match sender.send_request(request()?).await {
                Err(_) if reuse => {
                    sender = self.connect().await?;
                    sender.send_request(request()?).await?
                }
                r => r?,
            };
            let status = resp.status();
            if path == "hello" && status == 400 {
                return Err(HelloTooLarge.into());
            }
            if !get && path == "core/jobs" && status == 409 {
                return Err(CoreJobExpired.into());
            }
            let conflict = path == "hello" && status == 409;
            ensure!(status == expected || conflict, "{path}: {status}");
            let (head, body) = resp.into_parts();
            let ports = head
                .headers
                .get("Raydeck-Port-Errors")
                .is_some_and(|h| h == "1");
            let limit = if path == "core/jobs" {
                64 << 10
            } else if get {
                // One release plus up to 128 source lists and takeover requests.
                6 << 20
            } else if matches!(path, "renew" | "enroll") {
                8192
            } else {
                1 << 20
            };
            let bytes = Limited::new(body, limit)
                .collect()
                .await
                .map_err(|_| anyhow::anyhow!("invalid response"))?
                .to_bytes();
            if config {
                self.wake_seq.set(
                    head.headers
                        .get("X-Raydeck-Wake-Seq")
                        .and_then(|v| v.to_str().ok()?.parse().ok()),
                );
            }
            if conflict {
                let reply: serde_json::Value = serde_json::from_slice(&bytes)?;
                let major = reply["major"].as_u64().context("invalid hello major")?;
                anyhow::bail!("协议不兼容，请升级至主版本 {major}");
            }
            if Arc::ptr_eq(&current, &self.identity.borrow().tls) && self.idle.borrow().len() < 2 {
                self.idle.borrow_mut().push(sender);
            }
            Ok((bytes, ports))
        })
        .await?
    }
    async fn issue(&self, path: &str, data: Vec<u8>) -> Result<(Bytes, Identity)> {
        let der = self.post(path, data, 200).await?;
        let next = identity(
            &self.ca,
            &self.key,
            Some(CertificateDer::from(der.as_ref())),
            &self.id,
        )?;
        Ok((der, next))
    }
    pub async fn renew(&self) -> Result<()> {
        if self.identity.borrow().expires < crate::now() / 1000 + 30 * 86400 {
            let (der, next) = self.issue("renew", vec![]).await?;
            atomic(
                &Path::new(DIR).join("agent.crt"),
                &encode("CERTIFICATE", &der),
            )?;
            self.identity.replace(next);
            self.idle.borrow_mut().clear();
        }
        Ok(())
    }
}
pub async fn enroll() -> Result<()> {
    #[derive(serde::Deserialize)]
    struct Invitation {
        #[serde(rename = "Origin")]
        origin: String,
        #[serde(rename = "Root")]
        root: String,
        #[serde(rename = "ID")]
        id: String,
        #[serde(rename = "Ticket")]
        ticket: String,
    }
    let mut input = String::new();
    std::io::stdin().take(8193).read_to_string(&mut input)?;
    ensure!(input.len() <= 8192);
    let v: Invitation = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(input.trim())?)?;
    ensure!(!v.id.is_empty() && !v.ticket.is_empty());
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create("local")?;
    ensure!(!Path::new(DIR).try_exists()?, "existing identity");
    let dir = tempfile::tempdir_in("local")?;
    let pair = rcgen::KeyPair::generate_for(&rcgen::PKCS_ED25519)?;
    let csr = rcgen::CertificateParams::default().serialize_request(&pair)?;
    let key = PrivateKeyDer::Pkcs8(pair.serialize_der().into());
    let ca = CertificateDer::from(STANDARD.decode(v.root)?);
    let identity = RefCell::new(identity(&ca, &key, None, &v.id)?);
    let c = Client {
        id: v.id,
        enrolled: true,
        authority: authority(&v.origin)?,
        origin: v.origin,
        ca,
        key,
        identity,
        idle: Default::default(),
        wake_seq: Default::default(),
    };
    let (cert, _) = c
        .issue(
            "enroll",
            serde_json::to_vec(&json!({"Ticket":v.ticket,"CSR":STANDARD.encode(csr.der())}))?,
        )
        .await?;
    for (name, data) in [
        ("agent.key", encode("PRIVATE KEY", c.key.secret_der())),
        ("ca.crt", encode("CERTIFICATE", &c.ca)),
        ("agent.crt", encode("CERTIFICATE", &cert)),
        ("origin", c.origin.into_bytes()),
    ] {
        atomic(&dir.path().join(name), &data)?;
    }
    fs::rename(dir.path(), DIR)?;
    Ok(())
}
#[tokio::test]
async fn retry_stale_sender() -> Result<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("https://{}", listener.local_addr()?);
    let pair = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()])?;
    let ca = pair.cert.der().clone();
    let key = PrivateKeyDer::Pkcs8(pair.signing_key.serialize_der().into());
    let config = rustls::ServerConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(vec![ca.clone()], key.clone_key())?;
    let (io, mut stale) = tokio::io::duplex(1024);
    let (mut sender, conn) = http1::handshake(TokioIo::new(io)).await?;
    tokio::spawn(conn);
    sender.ready().await?;
    let client = Client {
        id: "test".into(),
        enrolled: false,
        authority: authority(&origin)?,
        origin,
        identity: RefCell::new(identity(&ca, &key, None, "test")?),
        key,
        ca,
        idle: RefCell::new(vec![sender]),
        wake_seq: Default::default(),
    };
    let server = async {
        let mut buf = [0; 1024];
        let n = stale.read(&mut buf).await?;
        assert!(buf[..n].ends_with(b"{}"));
        drop(stale);
        let (tcp, _) = listener.accept().await?;
        let mut tls = tokio_rustls::TlsAcceptor::from(Arc::new(config))
            .accept(tcp)
            .await?;
        let mut replay = vec![0; n];
        tls.read_exact(&mut replay).await?;
        assert_eq!(replay, buf[..n]);
        tls.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await?;
        tls.shutdown().await?;
        Ok::<_, anyhow::Error>(())
    };
    tokio::try_join!(client.post("usage", b"{}".to_vec(), 204), server)?;
    async fn mock_connection(client: &Client) -> Result<tokio::io::DuplexStream> {
        let (io, peer) = tokio::io::duplex(4096);
        let (mut sender, conn) = http1::handshake(TokioIo::new(io)).await?;
        tokio::spawn(conn);
        sender.ready().await?;
        client.idle.borrow_mut().push(sender);
        Ok(peer)
    }
    client.idle.borrow_mut().clear();
    let mut peer = mock_connection(&client).await?;
    let mut buf = [0; 1024];
    for (status, echo) in [(200, true), (500, false), (200, true), (200, false)] {
        let mut failed;
        let config_peer = if status == 500 {
            failed = mock_connection(&client).await?;
            &mut failed
        } else {
            &mut peer
        };
        let server = async {
            let n = config_peer.read(&mut buf).await?;
            assert!(buf[..n].starts_with(b"GET /v1/config "));
            let header = if echo {
                "X-Raydeck-Wake-Seq: 42\r\n"
            } else {
                ""
            };
            config_peer
                .write_all(
                    format!("HTTP/1.1 {status} Test\r\n{header}Content-Length: 2\r\n\r\n{{}}")
                        .as_bytes(),
                )
                .await
        };
        let (result, sent) = tokio::join!(client.config(), server);
        sent?;
        assert_eq!(result.is_ok(), status == 200);
        assert_eq!(client.wake_seq.get(), echo.then_some(42));
        let server = async {
            let n = peer.read(&mut buf).await?;
            assert!(buf[..n].starts_with(b"POST /v1/policies "));
            let request = std::str::from_utf8(&buf[..n])?.to_ascii_lowercase();
            assert_eq!(request.contains("x-raydeck-wake-seq:"), echo);
            peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]")
                .await?;
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(client.post("policies", b"{}".to_vec(), 200), server)?;
    }
    for status in [409, 500] {
        let mut peer = mock_connection(&client).await?;
        let server = async {
            let n = peer.read(&mut buf).await?;
            assert!(buf[..n].starts_with(b"POST /v1/core/jobs "));
            peer.write_all(
                format!("HTTP/1.1 {status} Test\r\nContent-Length: 0\r\n\r\n").as_bytes(),
            )
            .await
        };
        let (result, sent) = tokio::join!(client.post("core/jobs", b"{}".to_vec(), 204), server);
        sent?;
        assert_eq!(result.unwrap_err().is::<CoreJobExpired>(), status == 409);
    }
    Ok(())
}

#[test]
fn origins() {
    for s in [
        "http://localhost",
        "https://u@host",
        "https://host/",
        "https://host/agent?a",
    ] {
        assert!(authority(s).is_err())
    }
    assert!(authority("https://127.0.0.1:18444/agent").is_ok());
}
