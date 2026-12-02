import { createEffect, createSignal, Show } from "solid-js";
import { apiFetch } from "./api";
import { EarGuardDashboard } from "./components/EarGuardDashboard";

interface SessionInfo {
  required: boolean;
  authenticated: boolean;
}

export function App() {
  const savedTheme = (localStorage.getItem("earguard_theme") as "light" | "dark" | null) || "dark";
  const [theme, setTheme] = createSignal<"light" | "dark">(savedTheme);
  const [authReady, setAuthReady] = createSignal(false);
  const [authRequired, setAuthRequired] = createSignal(false);
  const [authed, setAuthed] = createSignal(false);
  const [password, setPassword] = createSignal("");
  const [loginErr, setLoginErr] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  createEffect(
    () => theme(),
    (t) => {
      document.documentElement.setAttribute("data-theme", t);
      localStorage.setItem("earguard_theme", t);
    }
  );

  createEffect(
    () => true,
    () => {
      void (async () => {
        try {
          const s = await apiFetch<SessionInfo>("/api/auth/session");
          setAuthRequired(Boolean(s.required));
          setAuthed(Boolean(s.authenticated));
        } catch {
          setAuthed(true);
        } finally {
          setAuthReady(true);
        }
      })();
    }
  );

  async function handleLogin(e: SubmitEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLoginErr("");
    try {
      await apiFetch<{ ok: boolean }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password: password() }),
      });
      setAuthed(true);
      setPassword("");
    } catch (err) {
      setLoginErr(err instanceof Error ? err.message : "登录失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    await apiFetch("/api/auth/logout", { method: "POST", body: "{}" });
    setAuthed(false);
  }

  return (
    <Show
      when={authReady()}
      fallback={
        <div class="login-shell">
          <span class="mono" style={{ color: "var(--text-mute)" }}>正在连接 EarGuard 工作台…</span>
        </div>
      }
    >
      <Show
        when={authed()}
        fallback={
          <div class="login-shell">
            <form class="surface-card login-box" onSubmit={(e) => void handleLogin(e)}>
              <div style={{ display: "flex", "align-items": "center", gap: "10px" }}>
                <div class="brand-mark">EG</div>
                <div>
                  <h1 style={{ "font-size": "1.1rem" }}>EarGuard 听力健康工作台</h1>
                  <p style={{ "font-size": "0.78rem", color: "var(--text-mute)" }}>请输入面板访问密码</p>
                </div>
              </div>
              <Show when={loginErr()}>
                <div class="alert-banner err">{loginErr()}</div>
              </Show>
              <input
                type="password"
                class="form-input"
                placeholder="管理密码 (EARGUARD_ADMIN_PASSWORD)"
                value={password()}
                onInput={(e) => setPassword(e.currentTarget.value)}
                autofocus
              />
              <button type="submit" class="btn btn-primary" disabled={submitting()}>
                {submitting() ? "验证中…" : "进入工作台"}
              </button>
            </form>
          </div>
        }
      >
        <div class="app-shell">
          <header class="topbar">
            <div class="topbar-brand">
              <div class="brand-mark">EG</div>
              <div>
                <strong style={{ "font-size": "0.98rem" }}>EarGuard 耳机听力卫士</strong>
                <span
                  class="mono"
                  style={{ "margin-left": "10px", "font-size": "0.73rem", color: "var(--text-mute)" }}
                >
                  Solid 2.0 · WHO H.870 Safe Listening
                </span>
              </div>
            </div>
            <div class="topbar-actions">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setTheme(theme() === "dark" ? "light" : "dark")}
              >
                {theme() === "dark" ? "浅色主题" : "深色主题"}
              </button>
              <Show when={authRequired()}>
                <button type="button" class="btn btn-sm" onClick={() => void handleLogout()}>
                  退出登录
                </button>
              </Show>
            </div>
          </header>
          <main class="page-body">
            <EarGuardDashboard />
          </main>
        </div>
      </Show>
    </Show>
  );
}
