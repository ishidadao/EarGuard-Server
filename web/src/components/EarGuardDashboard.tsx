import { createSignal, createMemo, createEffect, onCleanup, For, Show } from "solid-js";
import { apiFetch, formatDuration } from "../api";

interface BandSeconds {
  lt60: number;
  b60_70: number;
  b70_75: number;
  b75_80: number;
  b80_85: number;
  b85_90: number;
  ge90: number;
}

interface DailySummary {
  date: string;
  listening_seconds: number;
  leq_dba: number | null;
  lmax_dba: number | null;
  niosh_dose_pct: number;
  who_dose_pct: number;
  seconds_above_80: number;
  seconds_above_85: number;
  seconds_above_90: number;
  seconds_above_100: number;
  max_continuous_seconds: number;
  bands: BandSeconds;
  hourly_seconds: number[];
  device_preset: string;
  updated_at: number;
}

interface MinuteSample {
  tsMinute: number;
  timeHm: string;
  listeningSec: number;
  leqDba: number | null;
  lmaxDba: number | null;
  dbfsA: number | null;
  hwVolumeDb: number | null;
  winVolumeDb: number | null;
  highGain: boolean | null;
  outputPreset: string;
}

interface LiveState {
  online: boolean;
  updatedAt: number;
  ageSeconds: number | null;
  deviceLabel: string;
  audio_device?: string;
  stream_active?: boolean;
  exclusive_active?: boolean;
  exclusive_app?: string;
  is_silent?: boolean;
  muted?: boolean;
  win_volume_db?: number | null;
  hw_hid_active?: boolean;
  hw_hid_connected?: boolean;
  hw_volume_db?: number | null;
  hw_high_gain?: boolean | null;
  hw_firmware?: string;
  output_preset?: string;
  vmax_v?: number | null;
  sens_db_per_v?: number | null;
  impedance_ohm?: number | null;
  current_dbfs_a?: number | null;
  current_spl_dba?: number | null;
  leq_1min_dba?: number | null;
  spl_max_1s_dba?: number | null;
  continuous_listening_seconds?: number;
  warn_active?: boolean;
  warn_reason?: string;
}

interface WhoRecommendation {
  category: string;
  priority: "good" | "info" | "warn" | "critical";
  title: string;
  detail: string;
  metric: string;
}

interface WhoAssessment {
  standard: string;
  riskLevel: "safe" | "moderate" | "warning" | "danger";
  riskLabel: string;
  summaryText: string;
  weekWhoPct: number;
  weekListenSeconds: number;
  weekLeqDba: number | null;
  weekAbove80Seconds: number;
  weekAbove85Seconds: number;
  weekAbove90Seconds: number;
  dailyRecommendedWhoBudgetPct: number;
  safeHoursRemaining: {
    atCurrentLeq: number;
    at75dB: number;
    at80dB: number;
    at85dB: number;
    at90dB: number;
  };
  referenceTable: Array<{ spl: number; weeklyHours: string; dailyGuide: string }>;
  recommendations: WhoRecommendation[];
}

interface OverviewPayload {
  serverTime: number;
  todayStr: string;
  selectedDate: string;
  availableDates: string[];
  live: LiveState;
  today: DailySummary;
  selectedDay: DailySummary;
  weekDays: DailySummary[];
  history14: DailySummary[];
  daySamples: MinuteSample[];
  who: WhoAssessment;
}

const BAND_META: Array<{ key: keyof BandSeconds; label: string; desc: string; color: string }> = [
  { key: "lt60", label: "< 60 dB(A)", desc: "轻柔背景音 · 无损安全", color: "var(--teal)" },
  { key: "b60_70", label: "60 – 70 dB(A)", desc: "日常舒适区 · 推荐长听", color: "var(--green)" },
  { key: "b70_75", label: "70 – 75 dB(A)", desc: "WHO 敏感耳/理想上限内", color: "var(--green)" },
  { key: "b75_80", label: "75 – 80 dB(A)", desc: "WHO 成人安全线内", color: "var(--accent)" },
  { key: "b80_85", label: "80 – 85 dB(A)", desc: "需控制周总时长 (≤40h)", color: "var(--amber)" },
  { key: "b85_90", label: "85 – 90 dB(A)", desc: "NIOSH 职业噪声警戒区", color: "var(--amber)" },
  { key: "ge90", label: "≥ 90 dB(A)", desc: "高声压冲击 · 易伤耳蜗毛细胞", color: "var(--red)" },
];

function splToneColor(spl: number | null | undefined): string {
  if (spl === null || spl === undefined) return "var(--text-mute)";
  if (spl < 75) return "var(--green)";
  if (spl < 80) return "var(--teal)";
  if (spl < 85) return "var(--amber)";
  return "var(--red)";
}

function priorityBadge(p: WhoRecommendation["priority"]): { cls: string; text: string } {
  if (p === "critical") return { cls: "badge badge-red", text: "立即调整" };
  if (p === "warn") return { cls: "badge badge-amber", text: "重点关注" };
  if (p === "good") return { cls: "badge badge-green", text: "达标健康" };
  return { cls: "badge badge-accent", text: "护耳提示" };
}

function riskBadgeClass(level: WhoAssessment["riskLevel"] | undefined): string {
  if (level === "danger") return "badge badge-red";
  if (level === "warning") return "badge badge-amber";
  if (level === "moderate") return "badge badge-teal";
  return "badge badge-green";
}

export function EarGuardDashboard(props: {
  onSummary?: (online: boolean, whoWeekPct: number, splBadge: string) => void;
}) {
  const [data, setData] = createSignal<OverviewPayload | null>(null);
  const [selectedDate, setSelectedDate] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal("");
  const [autoRefresh, setAutoRefresh] = createSignal(true);

  const [showSetup, setShowSetup] = createSignal(false);
  const [ingestUrl, setIngestUrl] = createSignal("");
  const [ingestToken, setIngestToken] = createSignal("");
  const [copyHint, setCopyHint] = createSignal("");

  async function loadOverview(dateParam: string, silent = false) {
    if (!silent) setLoading(true);
    setError("");
    try {
      const qs = dateParam ? `?date=${encodeURIComponent(dateParam)}` : "";
      const res = await apiFetch<OverviewPayload>(`/api/earguard/overview${qs}`);
      setData(res);
      if (!dateParam && res.selectedDate) {
        setSelectedDate(res.selectedDate);
      }
      const isOnline = Boolean(res.live?.online);
      const badgeTxt =
        isOnline && !res.live.is_silent && res.live.current_spl_dba != null
          ? `${res.live.current_spl_dba.toFixed(0)}dB`
          : isOnline
          ? "静音"
          : `${res.who.weekWhoPct.toFixed(0)}%`;
      props.onSummary?.(isOnline, res.who.weekWhoPct, badgeTxt);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取耳机健康数据失败");
    } finally {
      if (!silent) setLoading(false);
    }
  }

  createEffect(
    () => selectedDate(),
    (d) => {
      void loadOverview(d, false);
    }
  );

  createEffect(
    () => autoRefresh(),
    (enabled) => {
      if (!enabled) return;
      const timer = window.setInterval(() => {
        void loadOverview(selectedDate(), true);
      }, 15000);
      onCleanup(() => window.clearInterval(timer));
    }
  );

  async function loadTokenInfo() {
    try {
      const res = await apiFetch<{ ingestUrl: string; token: string }>("/api/earguard/token");
      setIngestUrl(res.ingestUrl);
      setIngestToken(res.token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取接入凭证失败");
    }
  }

  async function rotateToken() {
    if (!window.confirm("确定要重置桌面端上传 Token 吗？重置后需要在电脑端 EarGuard 设置中更新新 Token。")) {
      return;
    }
    try {
      const res = await apiFetch<{ ingestUrl: string; token: string }>("/api/earguard/token/rotate", {
        method: "POST",
        body: "{}",
      });
      setIngestUrl(res.ingestUrl);
      setIngestToken(res.token);
      setCopyHint("已生成新 Token");
      window.setTimeout(() => setCopyHint(""), 2500);
    } catch (e) {
      setError(e instanceof Error ? e.message : "轮换 Token 失败");
    }
  }

  function toggleSetupDrawer() {
    const next = !showSetup();
    setShowSetup(next);
    if (next && !ingestToken()) {
      void loadTokenInfo();
    }
  }

  async function copyText(txt: string, label: string) {
    try {
      await navigator.clipboard.writeText(txt);
      setCopyHint(`${label} 已复制`);
      window.setTimeout(() => setCopyHint(""), 2200);
    } catch {
      setCopyHint("复制失败，请手动选中复制");
    }
  }

  const chartGeometry = createMemo(() => {
    const samples = (data()?.daySamples || []).filter((s) => s.leqDba !== null);
    const W = 760;
    const H = 220;
    const padL = 42;
    const padR = 18;
    const padT = 16;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const minDb = 35;
    const maxDb = 105;

    const yFor = (db: number) => {
      const clamped = Math.max(minDb, Math.min(maxDb, db));
      return padT + plotH - ((clamped - minDb) / (maxDb - minDb)) * plotH;
    };

    if (samples.length === 0) {
      return {
        hasData: false,
        W,
        H,
        padL,
        padR,
        padT,
        padB,
        yFor,
        linePath: "",
        areaPath: "",
        peakDots: [] as Array<{ x: number; y: number; val: number; time: string }>,
        xLabels: [] as Array<{ x: number; text: string }>,
      };
    }

    const n = samples.length;
    const xFor = (idx: number) => (n === 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);

    const pts = samples.map((s, idx) => ({
      x: xFor(idx),
      y: yFor(s.leqDba ?? minDb),
      yMax: yFor(s.lmaxDba ?? s.leqDba ?? minDb),
      val: s.leqDba ?? 0,
      maxVal: s.lmaxDba ?? s.leqDba ?? 0,
      time: s.timeHm,
    }));

    const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const baseLineY = (padT + plotH).toFixed(1);
    const areaPath =
      pts.length > 1
        ? `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${baseLineY} L${pts[0].x.toFixed(1)},${baseLineY} Z`
        : "";

    const step = Math.max(1, Math.floor(pts.length / 6));
    const xLabels: Array<{ x: number; text: string }> = [];
    for (let i = 0; i < pts.length; i += step) {
      xLabels.push({ x: pts[i].x, text: pts[i].time });
    }
    if (pts.length > 1 && xLabels[xLabels.length - 1]?.text !== pts[pts.length - 1].time) {
      xLabels.push({ x: pts[pts.length - 1].x, text: pts[pts.length - 1].time });
    }

    const peakDots = pts
      .filter((p) => p.maxVal >= 80 || pts.length <= 24)
      .slice(-40)
      .map((p) => ({ x: p.x, y: p.yMax, val: p.maxVal, time: p.time }));

    return { hasData: true, W, H, padL, padR, padT, padB, yFor, linePath, areaPath, peakDots, xLabels };
  });

  const maxHistorySec = createMemo(() => {
    const list = data()?.history14 || [];
    return Math.max(1800, ...list.map((d) => d.listening_seconds || 0));
  });

  const maxHourlySec = createMemo(() => {
    const arr = data()?.selectedDay?.hourly_seconds || [];
    return Math.max(300, ...arr);
  });

  const totalBandSec = createMemo(() => {
    const b = data()?.selectedDay?.bands;
    if (!b) return 0;
    return b.lt60 + b.b60_70 + b.b70_75 + b.b75_80 + b.b80_85 + b.b85_90 + b.ge90;
  });

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "18px" }}>
      <Show when={error()}>
        <div class="alert-banner err">
          <span>{error()}</span>
          <button type="button" class="btn btn-sm" onClick={() => void loadOverview(selectedDate())}>
            重试
          </button>
        </div>
      </Show>

      {/* Top Toolbar */}
      <div
        class="surface-card"
        style={{
          display: "flex",
          "align-items": "center",
          "justify-content": "space-between",
          "flex-wrap": "wrap",
          gap: "12px",
          padding: "14px 18px",
        }}
      >
        <div style={{ display: "flex", "align-items": "center", gap: "10px", "flex-wrap": "wrap" }}>
          <span class={data()?.live?.online ? "badge badge-green" : "badge"}>
            <span
              class="pulse-dot"
              style={{
                background: data()?.live?.online ? "var(--green)" : "var(--text-mute)",
                "margin-right": "5px",
              }}
            />
            {data()?.live?.online ? "桌面端实时在线" : "桌面端离线"}
          </span>
          <Show when={data()?.live?.online && data()?.live?.exclusive_active}>
            <span class="badge badge-accent">{data()?.live?.exclusive_app || "WASAPI"} 独占监测</span>
          </Show>
          <span style={{ "font-size": "0.86rem", "font-weight": "600" }}>
            {data()?.live?.deviceLabel || "EPZ TP35 Pro + Tanchjim Kasier"}
          </span>
          <Show when={data()?.live?.updatedAt}>
            <span class="mono" style={{ "font-size": "0.75rem", color: "var(--text-mute)" }}>
              最近同步:{" "}
              {new Date(data()!.live.updatedAt).toLocaleTimeString("zh-CN", {
                hour12: false,
              })}
              {data()?.live?.ageSeconds != null ? ` (${data()!.live.ageSeconds}s 前)` : ""}
            </span>
          </Show>
        </div>

        <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
          <label style={{ "font-size": "0.8rem", color: "var(--text-dim)" }}>查看日期:</label>
          <select
            class="form-select mono"
            style={{ height: "34px", "font-size": "0.8rem" }}
            value={selectedDate()}
            onChange={(e) => setSelectedDate(e.currentTarget.value)}
          >
            <For each={data()?.availableDates || []}>
              {(d) => <option value={d}>{d === data()?.todayStr ? `${d} (今天)` : d}</option>}
            </For>
          </select>

          <button
            type="button"
            class={`btn btn-sm ${autoRefresh() ? "btn-primary" : ""}`}
            onClick={() => setAutoRefresh(!autoRefresh())}
          >
            {autoRefresh() ? "自动刷新: 15s" : "自动刷新: 关"}
          </button>
          <button type="button" class="btn btn-sm" onClick={() => void loadOverview(selectedDate())}>
            立即刷新
          </button>
          <button type="button" class="btn btn-sm" onClick={toggleSetupDrawer}>
            {showSetup() ? "收起接入配置" : "桌面端接入配置"}
          </button>
        </div>
      </div>

      {/* Collapsible Desktop Client Setup & API Token Drawer */}
      <Show when={showSetup()}>
        <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "12px", "border-color": "var(--line-accent)" }}>
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "flex-wrap": "wrap", gap: "8px" }}>
            <div>
              <h3 style={{ "font-size": "0.96rem" }}>EarGuard 桌面端上报接口凭证</h3>
              <p style={{ "font-size": "0.8rem", color: "var(--text-dim)", "margin-top": "2px" }}>
                桌面软件默认每 30 秒通过 Bearer Token 向工作台上报实时声压级、硬件音量与每分钟统计摘要
              </p>
            </div>
            <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
              <Show when={copyHint()}>
                <span class="badge badge-green">{copyHint()}</span>
              </Show>
              <button type="button" class="btn btn-sm" onClick={() => void rotateToken()}>
                轮换 Token
              </button>
            </div>
          </div>

          <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(280px, 1fr))", gap: "10px" }}>
            <div>
              <div style={{ "font-size": "0.76rem", color: "var(--text-mute)", "margin-bottom": "4px" }}>上报接口地址 (API URL)</div>
              <div style={{ display: "flex", gap: "6px" }}>
                <input class="form-input mono" style={{ flex: 1, "font-size": "0.78rem" }} readonly value={ingestUrl()} />
                <button type="button" class="btn btn-sm" onClick={() => void copyText(ingestUrl(), "接口地址")}>
                  复制
                </button>
              </div>
            </div>
            <div>
              <div style={{ "font-size": "0.76rem", color: "var(--text-mute)", "margin-bottom": "4px" }}>专属认证密钥 (Bearer Token)</div>
              <div style={{ display: "flex", gap: "6px" }}>
                <input class="form-input mono" style={{ flex: 1, "font-size": "0.78rem" }} readonly value={ingestToken()} />
                <button type="button" class="btn btn-sm" onClick={() => void copyText(ingestToken(), "Token")}>
                  复制
                </button>
              </div>
            </div>
          </div>
        </div>
      </Show>

      {/* Live Warning Banner */}
      <Show when={data()?.live?.online && data()?.live?.warn_active}>
        <div class="alert-banner err">
          <span>⚠️ 桌面端实时听力预警：{data()?.live?.warn_reason}</span>
          <span class="mono">请立即调低耳机音量</span>
        </div>
      </Show>

      {/* 4 Core KPI Cards */}
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">
            <span>当前估算声压级</span>
            <span class="badge badge-teal">WHO 扩散场 A 计权</span>
          </div>
          <div
            class="kpi-val mono"
            style={{
              color:
                data()?.live?.online && !data()?.live?.is_silent
                  ? splToneColor(data()?.live?.current_spl_dba)
                  : "var(--text-mute)",
            }}
          >
            {!data()?.live?.online
              ? "离线"
              : data()?.live?.is_silent || data()?.live?.current_spl_dba == null
              ? "静音待机"
              : `${data()!.live.current_spl_dba!.toFixed(1)} dB(A)`}
          </div>
          <div class="kpi-sub mono">
            1m 均值: {data()?.live?.leq_1min_dba != null ? `${data()!.live.leq_1min_dba!.toFixed(1)} dB` : "--"} · 瞬峰:{" "}
            {data()?.live?.spl_max_1s_dba != null ? `${data()!.live.spl_max_1s_dba!.toFixed(1)} dB` : "--"}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>解码耳放硬件音量</span>
            <span class={data()?.live?.hw_high_gain ? "badge badge-amber" : "badge badge-green"}>
              {data()?.live?.hw_high_gain === true
                ? "高增益"
                : data()?.live?.hw_high_gain === false
                ? "低增益"
                : "HID 待连"}
            </span>
          </div>
          <div class="kpi-val mono">
            {data()?.live?.hw_volume_db != null ? `${data()!.live.hw_volume_db!.toFixed(2)} dB` : "-- dB"}
          </div>
          <div class="kpi-sub">
            {data()?.live?.output_preset || data()?.today?.device_preset || "3.5mm 单端 低增益"}
            {data()?.live?.hw_firmware ? ` · FW ${data()!.live.hw_firmware}` : ""}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>本周 WHO 声暴露剂量</span>
            <span class={riskBadgeClass(data()?.who?.riskLevel)}>{data()?.who?.riskLabel || "评估中"}</span>
          </div>
          <div class="kpi-val mono">{(data()?.who?.weekWhoPct ?? 0).toFixed(2)}%</div>
          <div class="progress-track" style={{ margin: "6px 0 4px" }}>
            <div
              class="progress-fill"
              style={{
                width: `${Math.min(100, data()?.who?.weekWhoPct ?? 0)}%`,
                background:
                  (data()?.who?.weekWhoPct ?? 0) >= 80
                    ? "var(--red)"
                    : (data()?.who?.weekWhoPct ?? 0) >= 50
                    ? "var(--amber)"
                    : "linear-gradient(90deg, var(--green), var(--teal))",
              }}
            />
          </div>
          <div class="kpi-sub">
            基准 80 dB/40h · 剩余可听 {data()?.who?.safeHoursRemaining.at80dB ?? 40}h (@80dB)
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">
            <span>{selectedDate() === data()?.todayStr ? "今日累计有效聆听" : `${selectedDate()} 聆听`}</span>
            <span class="badge badge-accent">
              NIOSH {(data()?.selectedDay?.niosh_dose_pct ?? 0).toFixed(2)}%
            </span>
          </div>
          <div class="kpi-val">{formatDuration(data()?.selectedDay?.listening_seconds || 0)}</div>
          <div class="kpi-sub mono">
            均值 Leq: {data()?.selectedDay?.leq_dba != null ? `${data()!.selectedDay.leq_dba!.toFixed(1)} dB` : "--"} ·
            峰值: {data()?.selectedDay?.lmax_dba != null ? `${data()!.selectedDay.lmax_dba!.toFixed(1)} dB` : "--"}
          </div>
        </div>
      </div>

      {/* WHO Safe Listening Personalized Assessment Section */}
      <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "14px" }}>
        <div style={{ display: "flex", "justify-content": "space-between", "align-items": "flex-start", "flex-wrap": "wrap", gap: "10px" }}>
          <div>
            <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
              <h2 style={{ "font-size": "1.02rem", "font-weight": "700" }}>
                世界卫生组织（WHO / ITU-T H.870）用耳诊断与详细建议
              </h2>
              <span class={riskBadgeClass(data()?.who?.riskLevel)}>{data()?.who?.riskLabel}</span>
            </div>
            <p style={{ "font-size": "0.83rem", color: "var(--text-dim)", "margin-top": "4px", "line-height": "1.6" }}>
              {data()?.who?.summaryText || "正在根据你的耳机使用记录生成个性化听力保护评估…"}
            </p>
          </div>
          <span class="mono" style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>
            {data()?.who?.standard}
          </span>
        </div>

        <Show when={data()?.who}>
          {(who) => (
            <div
              style={{
                display: "grid",
                "grid-template-columns": "repeat(auto-fit, minmax(155px, 1fr))",
                gap: "10px",
                padding: "12px",
                "border-radius": "12px",
                background: "var(--surface-2)",
                border: "1px solid var(--line)",
              }}
            >
              <div>
                <div style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>按你当前习惯音量剩余</div>
                <div class="mono" style={{ "font-size": "1.1rem", "font-weight": "700", color: "var(--accent)", "margin-top": "2px" }}>
                  {who().safeHoursRemaining.atCurrentLeq} 小时/周
                </div>
              </div>
              <div>
                <div style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>75 dB(A) 理想线剩余</div>
                <div class="mono" style={{ "font-size": "1.1rem", "font-weight": "700", color: "var(--green)", "margin-top": "2px" }}>
                  {who().safeHoursRemaining.at75dB} 小时/周
                </div>
              </div>
              <div>
                <div style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>80 dB(A) 成人基准剩余</div>
                <div class="mono" style={{ "font-size": "1.1rem", "font-weight": "700", color: "var(--teal)", "margin-top": "2px" }}>
                  {who().safeHoursRemaining.at80dB} 小时/周
                </div>
              </div>
              <div>
                <div style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>85 dB(A) 警戒强度剩余</div>
                <div class="mono" style={{ "font-size": "1.1rem", "font-weight": "700", color: "var(--amber)", "margin-top": "2px" }}>
                  {who().safeHoursRemaining.at85dB} 小时/周
                </div>
              </div>
            </div>
          )}
        </Show>

        <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(300px, 1fr))", gap: "12px" }}>
          <For each={data()?.who?.recommendations || []}>
            {(item) => {
              const badge = priorityBadge(item.priority);
              return (
                <div
                  style={{
                    padding: "14px 15px",
                    "border-radius": "12px",
                    border: "1px solid var(--line)",
                    background: "var(--surface-solid)",
                    display: "flex",
                    "flex-direction": "column",
                    gap: "7px",
                  }}
                >
                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "8px" }}>
                    <span style={{ "font-size": "0.75rem", "font-weight": "600", color: "var(--text-mute)" }}>
                      {item.category}
                    </span>
                    <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                      <span class="mono" style={{ "font-size": "0.73rem", color: "var(--text-dim)" }}>
                        {item.metric}
                      </span>
                      <span class={badge.cls}>{badge.text}</span>
                    </div>
                  </div>
                  <strong style={{ "font-size": "0.9rem", "line-height": "1.4" }}>{item.title}</strong>
                  <p style={{ "font-size": "0.8rem", color: "var(--text-dim)", "line-height": "1.58" }}>{item.detail}</p>
                </div>
              );
            }}
          </For>
        </div>
      </div>

      {/* Minute-level SPL Trend SVG Chart */}
      <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
        <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "flex-wrap": "wrap", gap: "8px" }}>
          <div>
            <h3 style={{ "font-size": "0.96rem" }}>{selectedDate()} 分钟级声压级变化曲线（dB(A)）</h3>
            <p style={{ "font-size": "0.78rem", color: "var(--text-dim)", "margin-top": "2px" }}>
              实线为每分钟等效连续声压 Leq，圆点为分钟内最大峰值；虚线标注 75 / 80 / 85 dB 世卫参考阈值
            </p>
          </div>
          <span class="mono" style={{ "font-size": "0.76rem", color: "var(--text-mute)" }}>
            共 {(data()?.daySamples || []).length} 个活跃分钟采样点
          </span>
        </div>

        <Show
          when={chartGeometry().hasData}
          fallback={
            <div style={{ padding: "36px 20px", "text-align": "center", color: "var(--text-mute)", "font-size": "0.85rem" }}>
              {loading() ? "正在加载声压曲线数据…" : `${selectedDate()} 暂无有效音频播放采样记录（静音时段不计入剂量）`}
            </div>
          }
        >
          <div style={{ width: "100%", "overflow-x": "auto" }}>
            <svg
              viewBox={`0 0 ${chartGeometry().W} ${chartGeometry().H}`}
              style={{ width: "100%", "min-width": "520px", height: "auto", display: "block" }}
            >
              <defs>
                <linearGradient id="earguardAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.32" />
                  <stop offset="100%" stop-color="var(--teal)" stop-opacity="0.02" />
                </linearGradient>
              </defs>

              <For
                each={[
                  { db: 60, col: "var(--line-strong)", dash: "2,4" },
                  { db: 75, col: "var(--green)", dash: "4,4" },
                  { db: 80, col: "var(--amber)", dash: "5,3" },
                  { db: 85, col: "var(--red)", dash: "4,3" },
                ]}
              >
                {(g) => {
                  const y = chartGeometry().yFor(g.db);
                  return (
                    <g>
                      <line
                        x1={chartGeometry().padL}
                        y1={y}
                        x2={chartGeometry().W - chartGeometry().padR}
                        y2={y}
                        stroke={g.col}
                        stroke-width="1"
                        stroke-dasharray={g.dash}
                        opacity="0.7"
                      />
                      <text
                        x={chartGeometry().padL - 6}
                        y={y + 3}
                        text-anchor="end"
                        fill="var(--text-mute)"
                        font-size="10"
                        font-family="var(--font-mono)"
                      >
                        {g.db}
                      </text>
                    </g>
                  );
                }}
              </For>

              <Show when={chartGeometry().areaPath}>
                <path d={chartGeometry().areaPath} fill="url(#earguardAreaGrad)" />
              </Show>
              <path
                d={chartGeometry().linePath}
                fill="none"
                stroke="var(--accent)"
                stroke-width="2.2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />

              <For each={chartGeometry().peakDots}>
                {(pt) => (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={pt.val >= 85 ? "3.2" : "2.3"}
                    fill={pt.val >= 85 ? "var(--red)" : pt.val >= 80 ? "var(--amber)" : "var(--teal)"}
                  >
                    <title>{`${pt.time} 峰值: ${pt.val.toFixed(1)} dB(A)`}</title>
                  </circle>
                )}
              </For>

              <For each={chartGeometry().xLabels}>
                {(xl) => (
                  <text
                    x={xl.x}
                    y={chartGeometry().H - 7}
                    text-anchor="middle"
                    fill="var(--text-mute)"
                    font-size="10"
                    font-family="var(--font-mono)"
                  >
                    {xl.text}
                  </text>
                )}
              </For>
            </svg>
          </div>
        </Show>
      </div>

      {/* Two-Column Analytics */}
      <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(320px, 1fr))", gap: "18px" }}>
        <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
            <h3 style={{ "font-size": "0.95rem" }}>声压级区间暴露分布（{selectedDate()}）</h3>
            <span class="mono" style={{ "font-size": "0.75rem", color: "var(--text-mute)" }}>
              最长连续: {Math.round((data()?.selectedDay?.max_continuous_seconds || 0) / 60)} 分钟
            </span>
          </div>

          <div style={{ display: "flex", "flex-direction": "column", gap: "9px" }}>
            <For each={BAND_META}>
              {(bm) => {
                const sec = () => data()?.selectedDay?.bands?.[bm.key] || 0;
                const pct = () => (totalBandSec() > 0 ? (sec() / totalBandSec()) * 100 : 0);
                return (
                  <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                    <div style={{ display: "flex", "justify-content": "space-between", "font-size": "0.79rem" }}>
                      <span>
                        <strong class="mono">{bm.label}</strong>{" "}
                        <span style={{ color: "var(--text-mute)", "font-size": "0.74rem" }}>· {bm.desc}</span>
                      </span>
                      <span class="mono" style={{ color: "var(--text-dim)" }}>
                        {formatDuration(sec())} ({pct().toFixed(0)}%)
                      </span>
                    </div>
                    <div class="progress-track" style={{ height: "7px" }}>
                      <div
                        class="progress-fill"
                        style={{ width: `${Math.min(100, pct())}%`, background: bm.color }}
                      />
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </div>

        <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "16px" }}>
          <div>
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "8px" }}>
              <h3 style={{ "font-size": "0.95rem" }}>24 小时用耳时段分布（{selectedDate()}）</h3>
              <span style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>琥珀色为深夜时段</span>
            </div>
            <div
              style={{
                display: "grid",
                "grid-template-columns": "repeat(24, minmax(0, 1fr))",
                gap: "4px",
                height: "92px",
                "align-items": "end",
                padding: "8px 6px 4px",
                background: "var(--surface-2)",
                "border-radius": "10px",
                border: "1px solid var(--line)",
              }}
            >
              <For
                each={Array.from({ length: 24 }, (_, h) => ({
                  h,
                  sec: (data()?.selectedDay?.hourly_seconds || [])[h] || 0,
                }))}
              >
                {(slot) => {
                  const isLate = slot.h >= 23 || slot.h <= 5;
                  const ratio = Math.min(100, Math.round((slot.sec / maxHourlySec()) * 100));
                  return (
                    <div
                      title={`${String(slot.h).padStart(2, "0")}:00 - 聆听 ${Math.round(slot.sec / 60)} 分钟 (${slot.sec}秒)`}
                      style={{
                        display: "flex",
                        "flex-direction": "column",
                        "align-items": "center",
                        height: "100%",
                        "justify-content": "flex-end",
                        gap: "4px",
                      }}
                    >
                      <div
                        style={{
                          width: "100%",
                          height: `${slot.sec > 0 ? Math.max(8, ratio) : 3}%`,
                          "border-radius": "3px",
                          background: slot.sec === 0 ? "var(--line)" : isLate ? "var(--amber)" : "var(--teal)",
                          transition: "height 0.25s",
                        }}
                      />
                      <span class="mono" style={{ "font-size": "0.6rem", color: "var(--text-mute)" }}>
                        {slot.h % 3 === 0 ? String(slot.h).padStart(2, "0") : ""}
                      </span>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>

          <div>
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "8px" }}>
              <h3 style={{ "font-size": "0.95rem" }}>近 14 天聆听时长与剂量趋势（点击切换日期）</h3>
              <span class="mono" style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>
                7日总时长: {formatDuration(data()?.who?.weekListenSeconds || 0)}
              </span>
            </div>
            <div
              style={{
                display: "grid",
                "grid-template-columns": "repeat(14, minmax(0, 1fr))",
                gap: "6px",
                height: "104px",
                "align-items": "end",
                padding: "10px 8px 6px",
                background: "var(--surface-2)",
                "border-radius": "10px",
                border: "1px solid var(--line)",
              }}
            >
              <For each={data()?.history14 || []}>
                {(d) => {
                  const pct = () => Math.min(100, Math.round((d.listening_seconds / maxHistorySec()) * 100));
                  const isSel = () => d.date === selectedDate();
                  return (
                    <button
                      type="button"
                      onClick={() => setSelectedDate(d.date)}
                      title={`${d.date}: 聆听 ${formatDuration(d.listening_seconds)} | WHO剂量 ${d.who_dose_pct.toFixed(1)}%`}
                      style={{
                        border: isSel() ? "1px solid var(--accent)" : "1px solid transparent",
                        background: isSel() ? "var(--accent-soft)" : "transparent",
                        "border-radius": "6px",
                        padding: "3px 2px",
                        height: "100%",
                        display: "flex",
                        "flex-direction": "column",
                        "justify-content": "flex-end",
                        "align-items": "center",
                        gap: "4px",
                        cursor: "pointer",
                      }}
                    >
                      <div
                        style={{
                          width: "75%",
                          height: `${d.listening_seconds > 0 ? Math.max(10, pct()) : 4}%`,
                          "border-radius": "3px",
                          background:
                            d.listening_seconds === 0
                              ? "var(--line)"
                              : d.who_dose_pct >= 20
                              ? "var(--amber)"
                              : "var(--accent)",
                        }}
                      />
                      <span class="mono" style={{ "font-size": "0.62rem", color: isSel() ? "var(--accent)" : "var(--text-mute)" }}>
                        {d.date.slice(8)}
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Split */}
      <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(340px, 1fr))", gap: "18px" }}>
        <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "10px" }}>
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
            <h3 style={{ "font-size": "0.95rem" }}>详细分贝与硬件状态日志（{selectedDate()}）</h3>
            <span class="mono" style={{ "font-size": "0.74rem", color: "var(--text-mute)" }}>按分钟聚合最新 60 条</span>
          </div>
          <div class="table-wrap" style={{ "max-height": "300px", "overflow-y": "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>均值 Leq</th>
                  <th>瞬峰 Lmax</th>
                  <th>耳放硬件音量</th>
                  <th>档位</th>
                </tr>
              </thead>
              <tbody>
                <Show
                  when={(data()?.daySamples || []).length > 0}
                  fallback={
                    <tr>
                      <td colspan="5" style={{ "text-align": "center", color: "var(--text-mute)", padding: "22px" }}>
                        暂无分钟明细记录
                      </td>
                    </tr>
                  }
                >
                  <For each={[...(data()?.daySamples || [])].reverse().slice(0, 60)}>
                    {(row) => (
                      <tr>
                        <td class="mono">{row.timeHm}</td>
                        <td class="mono" style={{ "font-weight": "700", color: splToneColor(row.leqDba) }}>
                          {row.leqDba != null ? `${row.leqDba.toFixed(1)} dB` : "--"}
                        </td>
                        <td class="mono" style={{ color: "var(--text-dim)" }}>
                          {row.lmaxDba != null ? `${row.lmaxDba.toFixed(1)} dB` : "--"}
                        </td>
                        <td class="mono">
                          {row.hwVolumeDb != null ? `${row.hwVolumeDb.toFixed(1)} dB` : "仅系统"}
                        </td>
                        <td style={{ "font-size": "0.76rem", color: "var(--text-dim)" }}>
                          {row.outputPreset || "--"}
                        </td>
                      </tr>
                    )}
                  </For>
                </Show>
              </tbody>
            </table>
          </div>
        </div>

        <div class="surface-card" style={{ display: "flex", "flex-direction": "column", gap: "10px" }}>
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
            <h3 style={{ "font-size": "0.95rem" }}>世卫组织（WHO）声压级与每周允许聆听上限对照表</h3>
            <span class="badge badge-teal">3 dB 交换率</span>
          </div>
          <div class="table-wrap" style={{ "max-height": "300px", "overflow-y": "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>声压级</th>
                  <th>WHO 每周安全上限</th>
                  <th>日常用耳指引</th>
                </tr>
              </thead>
              <tbody>
                <For each={data()?.who?.referenceTable || []}>
                  {(r) => (
                    <tr>
                      <td class="mono" style={{ "font-weight": "700", color: splToneColor(r.spl) }}>
                        {r.spl} dB(A)
                      </td>
                      <td class="mono">{r.weeklyHours}</td>
                      <td style={{ "font-size": "0.78rem", color: "var(--text-dim)" }}>{r.dailyGuide}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
