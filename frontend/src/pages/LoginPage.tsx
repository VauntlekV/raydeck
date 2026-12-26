import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy, KeyRound, Lock, ShieldCheck } from "lucide-react";
import { request, Unauthorized } from "../api";
import { BrandMark } from "../components/BrandMark";
import { ThemeRocker } from "../components/Motion";
import type { ThemeMode } from "../types";

export function LoginPage({
  notice,
  theme,
  phase = "enter",
  onToggleTheme,
  onLoginSuccess,
}: {
  notice: string;
  theme: ThemeMode;
  phase?: "enter" | "exiting";
  onToggleTheme: (next: ThemeMode) => void;
  onLoginSuccess: () => void;
}) {
  const [mode, setMode] = useState<"loading" | "token" | "bind" | "login">("loading");
  const [totpEnabled, setTotpEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice);
  const [errorSeq, setErrorSeq] = useState(0);

  // Login / bind fields
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [secret, setSecret] = useState("");
  const [copiedSecret, setCopiedSecret] = useState(false);

  useEffect(() => {
    setError(notice);
  }, [notice]);

  useEffect(() => {
    let live = true;
    request<{ initialized: boolean; totpEnabled?: boolean }>("session/setup")
      .then((res) => {
        if (!live) return;
        setTotpEnabled(res.totpEnabled !== false);
        setMode(res.initialized ? "login" : "token");
      })
      .catch(() => {
        if (live) {
          setError("无法读取主控登录状态，请刷新重试");
          setErrorSeq((n) => n + 1);
          setMode("login");
        }
      });
    return () => {
      live = false;
    };
  }, []);

  const raiseError = (msg: string) => {
    setError(msg);
    setErrorSeq((n) => n + 1);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || mode === "loading") return;
    setBusy(true);
    setError("");
    try {
      if (mode === "token") {
        const res = await request<{ secret: string }>("session/setup", "POST", {
          token,
        });
        setSecret(res.secret);
        setCode("");
        setMode("bind");
        return;
      }
      if (mode === "bind") {
        await request("session/setup/bind", "POST", {
          username: username.trim(),
          password,
          code: code.trim(),
        });
        onLoginSuccess();
        return;
      }
      await request("session", "POST", {
        username: username.trim(),
        password,
        code: totpEnabled ? code.trim() : "",
      });
      onLoginSuccess();
    } catch (err) {
      if (err instanceof Unauthorized) {
        raiseError(
          mode === "token"
            ? "初始令牌无效、已过期或已完成初始化，请在服务器核对 local/setup.token 后重试"
            : mode === "bind"
              ? "动态码无效，请检查设备时间后重试"
              : totpEnabled
                ? "账号、密码或动态码无效，请使用未用过的动态码"
                : "账号或密码不正确",
        );
      } else {
        raiseError(err instanceof Error ? err.message : "请检查主控连接");
      }
    } finally {
      setBusy(false);
    }
  };

  const tagLabel =
    mode === "loading"
      ? "检查中"
      : mode === "token"
        ? "首次设置"
        : mode === "bind"
          ? "绑定 2FA"
          : "机主登录";

  return (
    <div className="login-shell" data-phase={phase}>
      <div className="login-top-right">
        <ThemeRocker theme={theme} onChange={onToggleTheme} compact />
      </div>

      <div className="login-card">
        <div className="login-card-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <BrandMark animated />
            <span className="hw-wordmark">RAYDECK</span>
          </div>
          <span key={tagLabel} className="spec-tag mono hw-badge-pop">
            {tagLabel}
          </span>
        </div>

        <div className="login-card-body">
          {notice && !error && <div className="login-notice">{notice}</div>}
          {error && (
            <div key={errorSeq} role="alert" className="login-error">
              {error}
            </div>
          )}

          {mode === "loading" ? (
            <div className="login-notice hw-loading-box">正在连接本地主控服务…</div>
          ) : (
            <form
              key={mode}
              className="login-step-pane"
              onSubmit={(e) => void handleSubmit(e)}
              method="post"
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              {mode === "token" && (
                <>
                  <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
                    输入首次安装或启动时生成的随机令牌（位于服务器 <code className="mono">local/setup.token</code>）以初始化机主凭据与 TOTP 验证器。
                  </div>
                  <div className="field">
                    <label>首次令牌</label>
                    <input
                      className="hw-input mono"
                      type="password"
                      name="token"
                      required
                      autoComplete="off"
                      autoFocus
                      placeholder="粘贴首次安装显示的随机令牌"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                    />
                  </div>
                </>
              )}

              {(mode === "bind" || mode === "login") && (
                <>
                  <div className="field">
                    <label>账号</label>
                    <input
                      className="hw-input"
                      name="username"
                      required
                      maxLength={64}
                      autoFocus
                      autoComplete="username"
                      placeholder="机主用户名"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </div>

                  <div className="field">
                    <label>{mode === "bind" ? "密码（12 ~ 128 位）" : "密码"}</label>
                    <input
                      className="hw-input"
                      type="password"
                      name="password"
                      required
                      minLength={12}
                      maxLength={128}
                      autoComplete={
                        mode === "bind" ? "new-password" : "current-password"
                      }
                      placeholder={
                        mode === "bind" ? "12 至 128 个字符" : "输入机主密码"
                      }
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </div>

                  {mode === "bind" && (
                    <div className="field">
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <label>2FA 密钥（SHA-1 · 6 位 · 30 秒）</label>
                        <button
                          type="button"
                          className="key key-sm"
                          onClick={() => {
                            navigator.clipboard?.writeText(secret).catch(() => {});
                            setCopiedSecret(true);
                            setTimeout(() => setCopiedSecret(false), 1800);
                          }}
                        >
                          {copiedSecret ? <Check size={12} className="hw-icon-pop" /> : <Copy size={12} />}
                          {copiedSecret ? "已复制" : "复制"}
                        </button>
                      </div>
                      <div className="totp-secret-box mono" data-testid="setup-key">
                        {secret}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                        请在 10 分钟内手动添加到验证器并输入当前动态码。
                      </div>
                    </div>
                  )}

                  {(mode === "bind" || totpEnabled) && (
                    <div className="field">
                      <label>两步验证码（6 位数字）</label>
                      <input
                        className="hw-input mono num"
                        name="code"
                        inputMode="numeric"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        autoComplete="one-time-code"
                        placeholder="000000"
                        value={code}
                        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                      />
                    </div>
                  )}
                </>
              )}

              <button
                type="submit"
                className="key key-signal"
                disabled={busy}
                style={{ width: "100%", marginTop: 4 }}
              >
                {mode === "bind" ? <ShieldCheck size={14} /> : <Lock size={14} />}
                {busy
                  ? "验证中…"
                  : mode === "token"
                    ? "继续设置"
                    : mode === "bind"
                      ? "验证并绑定"
                      : "进入管理台"}
              </button>

              <div className="login-foot">
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  <KeyRound
                    size={12}
                    style={{ verticalAlign: "-2px", marginRight: 4 }}
                  />
                  {mode === "bind"
                    ? "绑定完成后初始令牌立即失效"
                    : "仅限本机回环或加密隧道访问 · 8 小时独立会话"}
                </span>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
