use super::*;
use crate::{Managed, transport::download};
use hyper::body::Bytes;
use std::{
    io::{self, Cursor, Seek},
    os::unix::fs::PermissionsExt,
};
use tempfile::TempPath;

const GITHUB: &str = "https://github.com";
const MAX_BIN: u64 = 128 << 20;
fn expected_hash(dgst: bool, s: &str) -> Result<&str> {
    if dgst {
        Regex::new(r"(?mi)^SHA2-256(?:\([^\r\n]*\))?\s*=\s*([a-f0-9]{64})[ \t\r]*$")?
            .captures(s)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
    } else {
        s.split_whitespace().next()
    }
    .filter(|s| s.len() == 64)
    .context("缺少 SHA256 摘要")
}
pub(crate) fn verify(want: &str, data: &[u8]) -> Result<()> {
    let hash = ring::digest::digest(&ring::digest::SHA256, data);
    let got: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    ensure!(want.eq_ignore_ascii_case(&got), "SHA256 校验失败");
    Ok(())
}
async fn verified(url: &str, suffix: &str) -> Result<Bytes> {
    let digest = download(&format!("{url}{suffix}"), 64 << 10).await?;
    let text = String::from_utf8_lossy(&digest);
    let want = expected_hash(suffix == ".dgst", &text)?;
    let data = download(url, 64 << 20).await?;
    verify(want, &data)?;
    Ok(data)
}
fn upgrade_tag(version: &str, release: &[u8], current: &str) -> Result<String> {
    let tag = if version == "latest" {
        #[derive(serde::Deserialize)]
        struct Release {
            tag_name: String,
        }
        serde_json::from_slice::<Release>(release)
            .context("发布信息无效")?
            .tag_name
    } else {
        version.to_owned()
    };
    ensure!(
        Regex::new(r"^v[0-9]+\.[0-9]+\.[0-9]+$")?.is_match(&tag),
        "版本号无效"
    );
    ensure!(
        crate::self_update::allowed(&format!("v{current}"), &tag),
        "目标 Xray 版本必须高于当前版本"
    );
    Ok(tag)
}
async fn binary(version: &str, current: &str) -> Result<Bytes> {
    let release = if version == "latest" {
        download(
            "https://api.github.com/repos/XTLS/Xray-core/releases/latest",
            2 << 20,
        )
        .await?
    } else {
        Bytes::new()
    };
    let tag = upgrade_tag(version, &release, current)?;
    let name = match env::consts::ARCH {
        "x86_64" => "Xray-linux-64.zip",
        "aarch64" => "Xray-linux-arm64-v8a.zip",
        _ => bail!("架构不支持"),
    };
    verified(
        &format!("{GITHUB}/XTLS/Xray-core/releases/download/{tag}/{name}"),
        ".dgst",
    )
    .await
}
struct Replacement {
    path: PathBuf,
    temp: TempPath,
    backup: PathBuf,
    old: bool,
}
fn stage(path: PathBuf, src: impl Read, mode: u32) -> Result<Replacement> {
    let mut f = tempfile::Builder::new()
        .prefix(".core-")
        .tempfile_in(path.parent().context("无效路径")?)?;
    let n = io::copy(&mut src.take(MAX_BIN + 1), &mut f)?;
    ensure!((1..=MAX_BIN).contains(&n), "文件为空或超过大小限制");
    f.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))?;
    f.as_file().sync_all()?;
    let mut backup = path.as_os_str().to_owned();
    backup.push(".bak");
    Ok(Replacement {
        path,
        temp: f.into_temp_path(),
        backup: backup.into(),
        old: false,
    })
}
fn unpack(bin: PathBuf, data: Bytes) -> Result<Replacement> {
    let mut archive = zip::ZipArchive::new(Cursor::new(data))?;
    let entry = archive
        .get_by_raw_name(b"xray")
        .context("缺少有效的 xray 文件")?;
    let size = entry.size();
    ensure!(
        entry.is_file()
            && entry
                .unix_mode()
                .is_none_or(|m| matches!(m & 0o170000, 0 | 0o100000))
            && (1..=MAX_BIN).contains(&size),
        "缺少有效的 xray 文件"
    );
    let file = stage(bin, entry, 0o755)?;
    ensure!(fs::metadata(&file.temp)?.len() == size, "xray 文件大小无效");
    Ok(file)
}
impl Replacement {
    fn install(&mut self, required: bool) -> Result<()> {
        ensure!(
            matches!(fs::symlink_metadata(&self.backup),Err(e) if e.kind()==io::ErrorKind::NotFound),
            "备份已存在，需人工核对"
        );
        match fs::hard_link(&self.path, &self.backup) {
            Ok(()) => self.old = true,
            Err(e) if !required && e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        if let Err(e) = fs::rename(&self.temp, &self.path) {
            if self.old {
                fs::remove_file(&self.backup)?
            }
            return Err(e.into());
        }
        Ok(())
    }
    fn restore(&self) -> io::Result<()> {
        if self.old {
            fs::rename(&self.backup, &self.path)
        } else {
            fs::remove_file(&self.path)
        }
    }
}
fn diagnostic(data: &[u8]) -> String {
    let text = valid_tail(data, data.len());
    let line = text
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.contains(['{', '}']) && !l.starts_with('"'))
        .unwrap_or_default();
    let sensitive=Regex::new(r#"(?i)\b(private[ _-]?key|pass(?:word)?|token|uuid|shortids?|decryption|encryption)"?\s*[:=]\s*.*"#).unwrap();
    let detail = sensitive.replace(line, "$1: [redacted]");
    valid_tail(detail.as_bytes(), 1536).trim().into()
}
fn exit_reason(status: std::process::ExitStatus) -> String {
    status
        .code()
        .map_or_else(|| status.to_string(), |code| format!("exit status {code}"))
}
pub(crate) async fn spawn_staged(cmd: &mut Command) -> io::Result<tokio::process::Child> {
    // A concurrent fork can briefly retain the staged executable's write descriptor.
    for _ in 0..5 {
        match cmd.spawn() {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            result => return result,
        }
    }
    cmd.spawn()
}

fn sandbox_available() -> bool {
    // A rootless user namespace can still see the host's /run.
    (unsafe { libc::geteuid() } == 0)
        && Path::new("/run/systemd/system").is_dir()
        && !fs::read_to_string("/proc/self/uid_map").is_ok_and(|map| {
            let mut fields = map.split_whitespace();
            fields.nth(1).is_some_and(|uid| uid != "0") || fields.next() == Some("1")
        })
        && env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .any(|dir| dir.join("systemd-run").is_file())
}

fn config_command(bin: &Path, config: &Path, assets: &Path, sandbox: bool) -> Command {
    if !sandbox {
        let mut cmd = Command::new(bin);
        cmd.args(["run", "-test", "-config"]).arg(config);
        return cmd;
    }
    let mut cmd = Command::new("systemd-run");
    cmd.args([
        "--pipe",
        "--wait",
        "--quiet",
        "-p",
        "DynamicUser=yes",
        "-p",
        "NoNewPrivileges=yes",
        "-p",
        "ProtectSystem=strict",
        "-p",
        "ProtectHome=yes",
        "-p",
        "PrivateTmp=yes",
        "-p",
        "RuntimeMaxSec=30s",
        "-p",
        "TimeoutStopSec=1s",
        "-p",
    ])
    .arg(format!("LoadCredential=config.json:{}", config.display()))
    .arg(format!("--setenv=XRAY_LOCATION_ASSET={}", assets.display()))
    .args([
        "/bin/sh",
        "-c",
        r#"exec "$1" run -test -config "$CREDENTIALS_DIRECTORY/config.json""#,
        "sh",
    ])
    .arg(bin);
    cmd
}

async fn test_config(bin: &Path, config: &Path, assets: &Path) -> Result<()> {
    let mut out = tempfile::tempfile()?;
    let status = timeout(Duration::from_secs(30), async {
        let mut cmd = config_command(bin, config, assets, sandbox_available());
        cmd.stdin(Stdio::null())
            .kill_on_drop(true)
            .stdout(out.try_clone()?)
            .stderr(out.try_clone()?);
        spawn_staged(&mut cmd).await?.wait().await
    })
    .await
    .context("配置自检失败: 超时")?
    .context("配置自检失败")?;
    if !status.success() {
        out.rewind()?;
        let mut data = Vec::new();
        out.read_to_end(&mut data)?;
        let detail = diagnostic(&data);
        if detail.is_empty() {
            bail!("配置自检失败: {}", exit_reason(status))
        }
        bail!("配置自检失败: {}: {detail}", exit_reason(status))
    }
    Ok(())
}

impl Core {
    async fn reload(&self, a: &Agent, m: &mut Managed) -> Result<()> {
        let result = timeout(Duration::from_secs(30), async {
            let status = xray_hook(&self.reload)
                .await
                .kill_on_drop(true)
                .status()
                .await?;
            ensure!(status.success(), "{status}");
            ensure!(self.healthy().await, "Xray 健康检查失败");
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("重载超时")
        .and_then(|r| r);
        let after = timeout(Duration::from_secs(15), a.tick(m))
            .await
            .context("核对超时")
            .and_then(|r| r);
        match (result, after) {
            (Err(e), Err(t)) => bail!("{e}, {t}"),
            (r, t) => r.and(t),
        }
    }
    pub(super) async fn change(&self, a: &Agent, j: &Job) -> Result<&'static str> {
        ensure!(!self.reload.is_empty(), "未配置托管重载程序");
        let mut files = Vec::new();
        let message = match j.action.as_str() {
            "upgrade_xray" => {
                let data = binary(&j.version, &self.version().await).await?;
                let path = self.bin.clone();
                files.push(tokio::task::spawn_blocking(move || unpack(path, data)).await??);
                "Xray 已升级"
            }
            "update_geodata" => {
                for name in ["geoip.dat", "geosite.dat"] {
                    let data = verified(
                        &format!(
                            "{GITHUB}/Loyalsoldier/v2ray-rules-dat/releases/latest/download/{name}"
                        ),
                        ".sha256sum",
                    )
                    .await?;
                    let path = self.assets.join(name);
                    files.push(
                        tokio::task::spawn_blocking(move || stage(path, Cursor::new(data), 0o644))
                            .await??,
                    );
                }
                "GeoData 已更新"
            }
            "restart_xray" => "Xray 已重启",
            _ => bail!("未知核心任务"),
        };
        let mut m = a
            .runtime
            .as_ref()
            .context("未配置托管重载程序")?
            .lock()
            .await;
        self.commit(
            &mut files,
            j.action == "upgrade_xray",
            async |step| match step {
                Step::Tick => a.tick(&mut m).await,
                Step::Reload => self.reload(a, &mut m).await,
            },
        )
        .await?;
        Ok(message)
    }
    async fn commit(
        &self,
        files: &mut [Replacement],
        upgrade: bool,
        mut run: impl AsyncFnMut(Step) -> Result<()>,
    ) -> Result<()> {
        if upgrade {
            test_config(&files[0].temp, &self.config, &self.assets).await?;
        }
        run(Step::Tick).await?;
        let mut changed = 0;
        let result = async {
            for f in files.iter_mut() {
                f.install(upgrade)?;
                changed += 1;
            }
            if !upgrade && !files.is_empty() {
                test_config(&self.bin, &self.config, &self.assets).await?;
            }
            run(Step::Reload).await
        }
        .await;
        if let Err(e) = result {
            if changed == 0 {
                return Err(e);
            }
            let _ = timeout(Duration::from_secs(15), run(Step::Tick)).await;
            let mut errors = Vec::new();
            for f in &files[..changed] {
                if let Err(err) = f.restore() {
                    errors.push(err.to_string())
                }
            }
            if let Err(err) = run(Step::Reload).await {
                errors.push(err.to_string())
            }
            ensure!(
                errors.is_empty(),
                "{e}，回滚或重载失败: {}",
                errors.join(", ")
            );
            bail!("{e}，已回滚并重载")
        }
        let mut cleanup = Ok(());
        for f in files {
            if f.old {
                cleanup = cleanup.and(fs::remove_file(&f.backup))
            }
        }
        cleanup?;
        Ok(())
    }
}
enum Step {
    Tick,
    Reload,
}
#[cfg(test)]
mod tests;
