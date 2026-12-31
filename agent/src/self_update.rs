use crate::{
    Agent, GITHUB_REPO, VERSION,
    core::{spawn_staged, verify},
    transport::download,
};
use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    env, fs,
    io::{self, Read},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::{NamedTempFile, TempPath};
use tokio::{
    process::Command,
    sync::Notify,
    time::{sleep, timeout},
};

#[derive(Default)]
pub struct Trigger {
    pub enabled: bool,
    connected: Cell<bool>,
    target: RefCell<Option<String>>,
    wake: Notify,
}

impl Trigger {
    pub fn new() -> Self {
        Self {
            enabled: env::var("RAYDECK_AGENT_SELF_UPDATE").as_deref() != Ok("0"),
            ..Self::default()
        }
    }

    pub fn hello(&self, reply: &Value) {
        if !self.connected.replace(true)
            && let Ok(exe) = env::current_exe()
        {
            let _ = fs::remove_file(backup(&exe));
        }
        if self.enabled
            && let Some(target) = reply["agentUpdateTarget"].as_str()
            && self.target.borrow().is_none()
        {
            self.target.replace(Some(target.to_owned()));
            self.wake.notify_one();
        }
    }
}

fn version(v: &str) -> Option<[(usize, &str); 3]> {
    let mut parts = v.strip_prefix('v')?.split('.');
    let mut parsed = [(0, ""); 3];
    for part in &mut parsed {
        let n = parts.next()?;
        if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n = n.trim_start_matches('0');
        *part = (n.len(), n);
    }
    parts.next().is_none().then_some(parsed)
}

pub(crate) fn allowed(current: &str, target: &str) -> bool {
    version(target).is_some_and(|next| version(current).is_none_or(|old| next > old))
}

fn checksum<'a>(sums: &'a str, name: &str) -> Result<&'a str> {
    let mut matches = sums.lines().filter_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        let hash = fields.next()?;
        let file = fields.next()?;
        ((file.strip_prefix('*').unwrap_or(file) == name) && fields.next().is_none())
            .then_some(hash)
    });
    let hash = matches.next().context("缺少 Agent 摘要")?;
    ensure!(
        matches.next().is_none() && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        "Agent 摘要无效"
    );
    Ok(hash)
}

fn unpack(dir: &Path, data: &[u8]) -> Result<TempPath> {
    const MAX: u64 = 64 << 20;
    let mut file = NamedTempFile::new_in(dir)?;
    let size = io::copy(&mut GzDecoder::new(data).take(MAX + 1), &mut file)?;
    ensure!((1..=MAX).contains(&size), "Agent 文件大小异常");
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o755))?;
    file.as_file().sync_all()?;
    Ok(file.into_temp_path())
}

async fn preflight(file: &Path, target: &str) -> Result<()> {
    let output = timeout(Duration::from_secs(5), async {
        let mut cmd = Command::new(file);
        cmd.arg("-version")
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        spawn_staged(&mut cmd).await?.wait_with_output().await
    })
    .await??;
    ensure!(
        output.status.success() && std::str::from_utf8(&output.stdout)?.trim() == target,
        "Agent 版本不匹配"
    );
    Ok(())
}

fn backup(exe: &Path) -> PathBuf {
    let mut name = exe.as_os_str().to_owned();
    name.push(".bak");
    name.into()
}

fn replace(exe: &Path, temp: TempPath) -> Result<()> {
    let bak = backup(exe);
    if let Err(e) = fs::remove_file(&bak)
        && e.kind() != io::ErrorKind::NotFound
    {
        return Err(e.into());
    }
    if let Err(e) = fs::hard_link(exe, &bak) {
        if e.kind() != io::ErrorKind::CrossesDevices {
            return Err(e.into());
        }
        fs::copy(exe, &bak)?;
    }
    fs::rename(&temp, exe)?;
    Ok(())
}

#[cfg(test)]
mod tests;

impl Agent {
    async fn install_agent(&self, target: &str) -> Result<()> {
        ensure!(allowed(VERSION, target), "拒绝无效版本或降级");
        let arch = match env::consts::ARCH {
            "x86_64" => "amd64",
            "aarch64" => "arm64",
            _ => anyhow::bail!("不支持的 Agent 架构"),
        };
        let base = format!("https://github.com/{GITHUB_REPO}/releases/download/{target}");
        let name = format!("agent-{arch}.gz");
        let sums = download(&format!("{base}/SHA256SUMS"), 16 << 10)
            .await
            .context("下载摘要失败")?;
        let want = checksum(std::str::from_utf8(&sums).context("摘要编码无效")?, &name)?;
        let data = download(&format!("{base}/{name}"), 32 << 20)
            .await
            .context("下载 Agent 失败")?;
        let exe = env::current_exe().context("无法定位 Agent")?;
        let dir = exe.parent().context("无法定位 Agent 目录")?.to_owned();
        let want = want.to_owned();
        let temp = tokio::task::spawn_blocking(move || {
            verify(&want, &data)?;
            unpack(&dir, &data).context("解压或写入 Agent 失败")
        })
        .await
        .context("Agent 校验任务失败")??;
        preflight(&temp, target)
            .await
            .context("Agent 版本预检失败")?;
        let _guard = self.runtime.as_ref().context("非托管节点")?.lock().await;
        replace(&exe, temp).context("备份或替换 Agent 失败")
    }

    async fn update_report(&self, report: Value) {
        let _ = timeout(
            Duration::from_secs(5),
            self.client
                .post("agent-update", report.to_string().into_bytes(), 204),
        )
        .await;
    }

    pub async fn update_loop(&self) {
        loop {
            self.updater.wake.notified().await;
            let Some(target) = self.updater.target.borrow().clone() else {
                continue;
            };
            if let Err(e) = self.install_agent(&target).await {
                // Only the outer, static context is safe to send to the controller.
                self.update_report(json!({"target":target,"state":"failed","error":e.to_string()}))
                    .await;
                self.updater.target.take();
                continue;
            }
            self.update_report(json!({"target":target,"state":"restarting"}))
                .await;
            let _ = timeout(
                Duration::from_secs(5),
                Command::new("systemctl")
                    .args(["restart", "--no-block", "raydeck-agent.service"])
                    .kill_on_drop(true)
                    .status(),
            )
            .await;
            sleep(Duration::from_secs(5)).await;
            std::process::exit(75);
        }
    }
}
