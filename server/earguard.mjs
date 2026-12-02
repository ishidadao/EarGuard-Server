import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const WHO_FROM_NIOSH_FACTOR = Math.pow(2, 5 / 3) / 5; // ~0.63496042

const DEFAULT_BANDS = {
  lt60: 0,
  b60_70: 0,
  b70_75: 0,
  b75_80: 0,
  b80_85: 0,
  b85_90: 0,
  ge90: 0,
};

function localDateStr(tsMs = Date.now(), tz = process.env.TZ || "Asia/Shanghai") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(tsMs));
  const y = parts.find((p) => p.type === "year")?.value || "2026";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const d = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

function addDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function safeJsonParse(str, fallback) {
  if (!str || typeof str !== "string") return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function clampNum(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function optNum(val, min = -200, max = 200) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function combineLeq(leqA, secA, leqB, secB) {
  const sA = Math.max(0, Number(secA) || 0);
  const sB = Math.max(0, Number(secB) || 0);
  const total = sA + sB;
  if (total <= 0) return null;
  if (leqA === null || leqA === undefined || sA <= 0) return sB > 0 ? leqB : null;
  if (leqB === null || leqB === undefined || sB <= 0) return leqA;
  const ref = Math.max(leqA, leqB);
  const e = sA * Math.pow(10, (leqA - ref) / 10) + sB * Math.pow(10, (leqB - ref) / 10);
  return ref + 10 * Math.log10(e / total);
}

function whoAllowedHoursAtSpl(splDba) {
  // WHO / ITU-T H.870 Adult standard: 80 dB(A) -> 40 hours/week, 3 dB exchange rate
  return 40 / Math.pow(2, (splDba - 80) / 3);
}

function resolveIngestUrl(req, publicBaseUrl = "") {
  const cleanBase = String(publicBaseUrl || process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (cleanBase) {
    return `${cleanBase}/api/earguard/ingest`;
  }
  const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = fwdProto || req.protocol || "http";
  const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = fwdHost || req.get("host") || "localhost:3080";
  return `${proto}://${host}/api/earguard/ingest`;
}

function buildWhoAssessment({ today, weekDays, live }) {
  const weekWhoPct = weekDays.reduce((acc, d) => acc + (Number(d.who_dose_pct) || 0), 0);
  const weekListenSec = weekDays.reduce((acc, d) => acc + (Number(d.listening_seconds) || 0), 0);
  const weekAbove80Sec = weekDays.reduce((acc, d) => acc + (Number(d.seconds_above_80) || 0), 0);
  const weekAbove85Sec = weekDays.reduce((acc, d) => acc + (Number(d.seconds_above_85) || 0), 0);
  const weekAbove90Sec = weekDays.reduce((acc, d) => acc + (Number(d.seconds_above_90) || 0), 0);
  const weekAbove100Sec = weekDays.reduce((acc, d) => acc + (Number(d.seconds_above_100) || 0), 0);

  let weekLeq = null;
  let accSec = 0;
  for (const d of weekDays) {
    if (d.leq_dba !== null && d.leq_dba !== undefined && d.listening_seconds > 0) {
      weekLeq = combineLeq(weekLeq, accSec, d.leq_dba, d.listening_seconds);
      accSec += d.listening_seconds;
    }
  }

  const todayListenSec = Number(today?.listening_seconds || 0);
  const todayLeq = today?.leq_dba ?? null;
  const todayLmax = today?.lmax_dba ?? null;
  const todayNioshPct = Number(today?.niosh_dose_pct || 0);
  const todayWhoPct = Number(today?.who_dose_pct || 0);
  const maxContSec = Number(today?.max_continuous_seconds || 0);
  const liveContSec = Number(live?.continuous_listening_seconds || 0);
  const effectiveContSec = Math.max(maxContSec, liveContSec);

  const refLeq = todayLeq ?? weekLeq ?? (live?.leq_1min_dba ?? 70);
  const remPct = Math.max(0, 100 - weekWhoPct);
  const remFraction = remPct / 100;

  const safeHoursRemaining = {
    atCurrentLeq: Number((remFraction * whoAllowedHoursAtSpl(clampNum(refLeq, 55, 110, 72))).toFixed(1)),
    at75dB: Number((remFraction * whoAllowedHoursAtSpl(75)).toFixed(1)),
    at80dB: Number((remFraction * 40).toFixed(1)),
    at85dB: Number((remFraction * whoAllowedHoursAtSpl(85)).toFixed(1)),
    at90dB: Number((remFraction * whoAllowedHoursAtSpl(90)).toFixed(2)),
  };

  let riskLevel = "safe";
  let riskLabel = "WHO 安全绿区";
  if (
    weekWhoPct >= 100 ||
    todayNioshPct >= 100 ||
    weekAbove100Sec >= 15 ||
    (todayLeq !== null && todayLeq >= 88)
  ) {
    riskLevel = "danger";
    riskLabel = "超限高危预警";
  } else if (
    weekWhoPct >= 75 ||
    todayWhoPct >= 25 ||
    (todayLeq !== null && todayLeq >= 82) ||
    weekAbove85Sec >= 900
  ) {
    riskLevel = "warning";
    riskLabel = "临界限时注意";
  } else if (
    weekWhoPct >= 40 ||
    todayWhoPct >= 14.3 ||
    (todayLeq !== null && todayLeq >= 76) ||
    effectiveContSec >= 3600
  ) {
    riskLevel = "moderate";
    riskLabel = "温和关注区间";
  }

  const recommendations = [];

  if (weekListenSec === 0 && !live?.online) {
    recommendations.push({
      category: "WHO 周剂量预算",
      priority: "info",
      title: "等待桌面端首次上报聆听数据",
      detail:
        "世界卫生组织（WHO / ITU-T H.870）规定成人安全聆听周限值为 80 dB(A) 累计 40 小时/周（每日均衡预算约 14.3% 周剂量）。在电脑端 EarGuard 设置中填入本工作台的 API URL 与 Token 后，每 30 秒将自动同步。",
      metric: "周剂量 0.0%",
    });
  } else if (weekWhoPct >= 100) {
    recommendations.push({
      category: "WHO 周剂量预算",
      priority: "critical",
      title: "近 7 天累计声暴露已超出世卫组织周安全上限",
      detail: `近 7 天累计消耗 WHO 安全周剂量的 ${weekWhoPct.toFixed(1)}%（基准：80 dB(A) × 40 小时/周）。建议今日起暂停入耳式耳机聆听至少 24 小时，让耳蜗毛细胞充分恢复，后续将日常声压控制在 72 dB(A) 以下。`,
      metric: `周剂量 ${weekWhoPct.toFixed(1)}%`,
    });
  } else if (todayWhoPct > 14.3) {
    recommendations.push({
      category: "WHO 周剂量预算",
      priority: "warn",
      title: "今日声剂量增速高于每日均衡预算（14.3%/天）",
      detail: `今日已消耗 WHO 周剂量的 ${todayWhoPct.toFixed(1)}%，若连续 7 天保持今天强度将达到 ${(todayWhoPct * 7).toFixed(0)}% 周剂量。按当前平均声压 ${refLeq.toFixed(1)} dB(A) 推算，本周剩余安全时长约 ${safeHoursRemaining.atCurrentLeq} 小时。`,
      metric: `今日占周预算 ${todayWhoPct.toFixed(1)}%`,
    });
  } else {
    recommendations.push({
      category: "WHO 周剂量预算",
      priority: "good",
      title: "近 7 天累计声剂量处于世卫组织安全限额内",
      detail: `近 7 天累计使用 WHO 周剂量的 ${weekWhoPct.toFixed(2)}%（剩余 ${remPct.toFixed(1)}%）。在 80 dB(A) 基准下本周仍可安全聆听 ${safeHoursRemaining.at80dB} 小时，在 75 dB(A) 下可安心聆听 ${safeHoursRemaining.at75dB} 小时。`,
      metric: `周剂量 ${weekWhoPct.toFixed(2)}%`,
    });
  }

  const activeLeq = live?.online && !live?.is_silent && live?.leq_1min_dba ? live.leq_1min_dba : todayLeq ?? weekLeq;
  const isHighGain = Boolean(live?.hw_high_gain) || String(live?.output_preset || today?.device_preset || "").includes("高增益");
  const is44Bal = String(live?.output_preset || today?.device_preset || "").includes("4.4mm");

  if (activeLeq !== null && activeLeq !== undefined) {
    if (activeLeq >= 85) {
      const stepsDown = Math.max(2, Math.ceil((activeLeq - 74) / 0.6));
      recommendations.push({
        category: "音量与器材匹配",
        priority: "critical",
        title: `当前等效声压偏高（${activeLeq.toFixed(1)} dB(A)），建议立即下调音量`,
        detail: `WHO 指出 85 dB(A) 下每周安全上限仅 12.6 小时（平均每天不足 1.8 小时）。建议在解码耳放机身上短按「音量−」约 ${stepsDown} 格（每格约 0.6 dB），将日常聆听回落至 70–75 dB(A) 黄金区间。`,
        metric: `建议下调 ~${stepsDown} 格`,
      });
    } else if (activeLeq >= 76) {
      const stepsDown = Math.max(1, Math.ceil((activeLeq - 72) / 0.6));
      recommendations.push({
        category: "音量与器材匹配",
        priority: "warn",
        title: `聆听音量略高于世卫组织长期理想线（75 dB(A)）`,
        detail: `当前等效声压为 ${activeLeq.toFixed(1)} dB(A)，虽在成人 80 dB 限值附近，但 WHO 建议长期日常音乐欣赏保持在 60–75 dB(A)（敏感耳标准上限为 75 dB）。可尝试小幅下调 ${stepsDown} 格（约 ${(stepsDown * 0.6).toFixed(1)} dB），听感更耐听且几乎不消耗声剂量。`,
        metric: `${activeLeq.toFixed(1)} dB(A)`,
      });
    } else {
      recommendations.push({
        category: "音量与器材匹配",
        priority: "good",
        title: `聆听声压位于 WHO 黄金舒适区（${activeLeq.toFixed(1)} dB(A)）`,
        detail:
          "当前音量低于 75 dB(A) 敏感护耳线，耳蜗外毛细胞几乎无代谢过载风险。保持当前克制的音量习惯可长期保护高频听力解析力。",
        metric: `${activeLeq.toFixed(1)} dB(A) 理想`,
      });
    }
  }

  if (isHighGain) {
    recommendations.push({
      category: "耳放硬件增益",
      priority: is44Bal ? "critical" : "warn",
      title: is44Bal
        ? "检测到 4.4mm 平衡 + 高增益（4 Vrms），满幅声压极高"
        : "检测到解码耳放处于高增益模式，高敏耳塞建议切回低增益",
      detail:
        "对于低阻高敏入耳式耳机（如 16 Ω / 121 dB/Vrms），开启高增益会使输出电压翻倍（+6 dB），不仅压缩安全调音格数，误触满音量时还可能造成急性声损伤；建议切回低增益。",
      metric: "高增益已开启",
    });
  }

  if (effectiveContSec >= 3600) {
    recommendations.push({
      category: "连续佩戴与休息",
      priority: effectiveContSec >= 5400 ? "warn" : "info",
      title: `单次连续聆听已达 ${Math.round(effectiveContSec / 60)} 分钟，建议摘下耳机小憩`,
      detail:
        "按照世卫组织安全用耳建议，即使音量安全，连续佩戴高密封度入耳式耳机（IEM）每 45–60 分钟也应取下休息 5–10 分钟，既帮助耳蜗微循环恢复，也能让耳道通风排湿。",
      metric: `连续 ${Math.round(effectiveContSec / 60)} 分钟`,
    });
  } else if (todayListenSec > 0) {
    recommendations.push({
      category: "连续佩戴与休息",
      priority: "good",
      title: "单次连续聆听时长控制良好（未超 60 分钟阈值）",
      detail:
        "建议继续遵循世卫组织「60-60 护耳原则」：音量不超过最大输出的 60%，每次连续佩戴入耳式耳机满 45–60 分钟休息 5–10 分钟。",
      metric: `最长连续 ${Math.max(1, Math.round(effectiveContSec / 60))} 分钟`,
    });
  }

  if (weekAbove90Sec > 0 || (todayLmax !== null && todayLmax >= 95)) {
    recommendations.push({
      category: "瞬态峰值防护",
      priority: weekAbove100Sec > 0 ? "critical" : "warn",
      title: "监测到 ≥ 90 dB(A) 动态峰值暴露，注意大动态曲目与切歌音量落差",
      detail: `近 7 天累计出现 ≥ 90 dB(A) 共 ${weekAbove90Sec} 秒${todayLmax ? `（今日最高瞬时峰值 ${todayLmax.toFixed(1)} dB(A)）` : ""}。根据 WHO 3 dB 交换率，91 dB 的声能量是 80 dB 的 12.6 倍；建议开启播放器的响度归一化（ReplayGain），防止不同专辑间突然炸耳。`,
      metric: todayLmax ? `峰值 ${todayLmax.toFixed(1)} dB` : `≥90dB ${weekAbove90Sec}s`,
    });
  }

  const hourly = Array.isArray(today?.hourly_seconds) ? today.hourly_seconds : [];
  if (hourly.length === 24) {
    const lateSec = (hourly[23] || 0) + (hourly[0] || 0) + (hourly[1] || 0) + (hourly[2] || 0) + (hourly[3] || 0) + (hourly[4] || 0) + (hourly[5] || 0);
    if (lateSec >= 900) {
      recommendations.push({
        category: "夜间护耳习惯",
        priority: "info",
        title: `今日深夜时段（23:00–06:00）累计聆听 ${Math.round(lateSec / 60)} 分钟`,
        detail:
          "夜间环境本底噪声极低（通常 < 30 dB），人耳在安静与疲劳状态下对声压更敏感。WHO 建议睡前聆听将音量比白天再调低 3–5 dB，并设置定时停止播放，避免戴着入耳式耳机入睡。",
        metric: `深夜 ${Math.round(lateSec / 60)} 分钟`,
      });
    }
  }

  const summaryText =
    riskLevel === "danger"
      ? "当前累计噪声剂量或瞬时声压已触及世卫组织安全红线，请立即调低音量并暂停用耳休息。"
      : riskLevel === "warning"
      ? "声暴露接近世卫组织周/日建议阈值，建议切回低增益并适当下调 3–6 格机身音量。"
      : riskLevel === "moderate"
      ? "整体声暴露仍在安全范围内，注意每满 1 小时摘下耳机让耳朵休息片刻。"
      : "你的耳机使用习惯非常健康，各项指标均符合世卫组织（WHO / ITU-T H.870）安全聆听标准。";

  return {
    standard: "WHO / ITU-T H.870 (成人 80 dB(A) · 40h/周, 3 dB 交换率)",
    riskLevel,
    riskLabel,
    summaryText,
    weekWhoPct: Number(weekWhoPct.toFixed(3)),
    weekListenSeconds: weekListenSec,
    weekLeqDba: weekLeq !== null ? Number(weekLeq.toFixed(1)) : null,
    weekAbove80Seconds: weekAbove80Sec,
    weekAbove85Seconds: weekAbove85Sec,
    weekAbove90Seconds: weekAbove90Sec,
    dailyRecommendedWhoBudgetPct: 14.29,
    safeHoursRemaining,
    referenceTable: [
      { spl: 70, weeklyHours: "无限制 (全天舒适)", dailyGuide: "日常背景/轻音乐推荐" },
      { spl: 75, weeklyHours: "127 小时/周", dailyGuide: "WHO 敏感耳/青少年安全上限" },
      { spl: 80, weeklyHours: "40 小时/周", dailyGuide: "WHO 成人安全基准 (~5.7h/天)" },
      { spl: 83, weeklyHours: "20 小时/周", dailyGuide: "需控制时长 (~2.8h/天)" },
      { spl: 85, weeklyHours: "12.6 小时/周", dailyGuide: "警戒线 (~1.8h/天, NIOSH 8h)" },
      { spl: 88, weeklyHours: "6.3 小时/周", dailyGuide: "每日不超过 54 分钟" },
      { spl: 91, weeklyHours: "3.1 小时/周", dailyGuide: "每日不超过 27 分钟" },
      { spl: 95, weeklyHours: "75 分钟/周", dailyGuide: "每日不超过 11 分钟" },
      { spl: 100, weeklyHours: "24 分钟/周", dailyGuide: "高危！数分钟即可致听损" },
    ],
    recommendations,
  };
}

export function registerEarGuardRoutes(app, { requireAuth, dataDir = "./data", publicBaseUrl = "" }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "earguard.db");
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS earguard_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS earguard_live (
      client_id TEXT PRIMARY KEY,
      device_label TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS earguard_daily (
      date TEXT PRIMARY KEY,
      listening_seconds INTEGER NOT NULL DEFAULT 0,
      leq_dba REAL,
      lmax_dba REAL,
      niosh_dose_pct REAL NOT NULL DEFAULT 0,
      who_dose_pct REAL NOT NULL DEFAULT 0,
      seconds_above_80 INTEGER NOT NULL DEFAULT 0,
      seconds_above_85 INTEGER NOT NULL DEFAULT 0,
      seconds_above_90 INTEGER NOT NULL DEFAULT 0,
      seconds_above_100 INTEGER NOT NULL DEFAULT 0,
      max_continuous_seconds INTEGER NOT NULL DEFAULT 0,
      band_json TEXT NOT NULL DEFAULT '{}',
      hourly_json TEXT NOT NULL DEFAULT '[]',
      device_preset TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS earguard_samples (
      ts_minute INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      time_hm TEXT NOT NULL,
      listening_sec INTEGER NOT NULL DEFAULT 0,
      leq_dba REAL,
      lmax_dba REAL,
      dbfs_a REAL,
      hw_volume_db REAL,
      win_volume_db REAL,
      high_gain INTEGER,
      output_preset TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_earguard_samples_date ON earguard_samples(date, ts_minute);
  `);

  function getOrInitToken() {
    const row = db.prepare("SELECT value FROM earguard_meta WHERE key = 'ingest_token'").get();
    if (row && typeof row.value === "string" && row.value.length >= 24) {
      return row.value;
    }
    const fresh = `eg_${crypto.randomBytes(24).toString("base64url")}`;
    db.prepare("INSERT OR REPLACE INTO earguard_meta (key, value) VALUES ('ingest_token', ?)").run(fresh);
    return fresh;
  }

  let currentIngestToken = getOrInitToken();

  function verifyIngestAuth(req) {
    const authHeader = String(req.headers.authorization || "");
    let candidate = "";
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      candidate = authHeader.slice(7).trim();
    } else if (req.headers["x-earguard-token"]) {
      candidate = String(req.headers["x-earguard-token"]).trim();
    }
    if (!candidate || !currentIngestToken) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(currentIngestToken, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  const upsertLiveStmt = db.prepare(`
    INSERT INTO earguard_live (client_id, device_label, updated_at, payload_json)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(client_id) DO UPDATE SET
      device_label = excluded.device_label,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `);

  const getDailyStmt = db.prepare("SELECT * FROM earguard_daily WHERE date = ?");

  const upsertDailyStmt = db.prepare(`
    INSERT INTO earguard_daily (
      date, listening_seconds, leq_dba, lmax_dba, niosh_dose_pct, who_dose_pct,
      seconds_above_80, seconds_above_85, seconds_above_90, seconds_above_100,
      max_continuous_seconds, band_json, hourly_json, device_preset, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      listening_seconds = excluded.listening_seconds,
      leq_dba = excluded.leq_dba,
      lmax_dba = excluded.lmax_dba,
      niosh_dose_pct = excluded.niosh_dose_pct,
      who_dose_pct = excluded.who_dose_pct,
      seconds_above_80 = excluded.seconds_above_80,
      seconds_above_85 = excluded.seconds_above_85,
      seconds_above_90 = excluded.seconds_above_90,
      seconds_above_100 = excluded.seconds_above_100,
      max_continuous_seconds = excluded.max_continuous_seconds,
      band_json = excluded.band_json,
      hourly_json = excluded.hourly_json,
      device_preset = excluded.device_preset,
      updated_at = excluded.updated_at
  `);

  const upsertSampleStmt = db.prepare(`
    INSERT INTO earguard_samples (
      ts_minute, date, time_hm, listening_sec, leq_dba, lmax_dba, dbfs_a,
      hw_volume_db, win_volume_db, high_gain, output_preset
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ts_minute) DO UPDATE SET
      date = excluded.date,
      time_hm = excluded.time_hm,
      listening_sec = MAX(earguard_samples.listening_sec, excluded.listening_sec),
      leq_dba = COALESCE(excluded.leq_dba, earguard_samples.leq_dba),
      lmax_dba = CASE
        WHEN earguard_samples.lmax_dba IS NULL THEN excluded.lmax_dba
        WHEN excluded.lmax_dba IS NULL THEN earguard_samples.lmax_dba
        ELSE MAX(earguard_samples.lmax_dba, excluded.lmax_dba)
      END,
      dbfs_a = COALESCE(excluded.dbfs_a, earguard_samples.dbfs_a),
      hw_volume_db = COALESCE(excluded.hw_volume_db, earguard_samples.hw_volume_db),
      win_volume_db = COALESCE(excluded.win_volume_db, earguard_samples.win_volume_db),
      high_gain = COALESCE(excluded.high_gain, earguard_samples.high_gain),
      output_preset = CASE WHEN excluded.output_preset != '' THEN excluded.output_preset ELSE earguard_samples.output_preset END
  `);

  function formatDailyRow(row) {
    if (!row) return null;
    const bands = { ...DEFAULT_BANDS, ...safeJsonParse(row.band_json, {}) };
    let hourly = safeJsonParse(row.hourly_json, []);
    if (!Array.isArray(hourly) || hourly.length !== 24) {
      hourly = new Array(24).fill(0);
    }
    return {
      date: row.date,
      listening_seconds: Number(row.listening_seconds || 0),
      leq_dba: row.leq_dba !== null && row.leq_dba !== undefined ? Number(row.leq_dba) : null,
      lmax_dba: row.lmax_dba !== null && row.lmax_dba !== undefined ? Number(row.lmax_dba) : null,
      niosh_dose_pct: Number(row.niosh_dose_pct || 0),
      who_dose_pct: Number(row.who_dose_pct || 0),
      seconds_above_80: Number(row.seconds_above_80 || 0),
      seconds_above_85: Number(row.seconds_above_85 || 0),
      seconds_above_90: Number(row.seconds_above_90 || 0),
      seconds_above_100: Number(row.seconds_above_100 || 0),
      max_continuous_seconds: Number(row.max_continuous_seconds || 0),
      bands,
      hourly_seconds: hourly,
      device_preset: row.device_preset || "",
      updated_at: Number(row.updated_at || 0),
    };
  }

  // 1. Desktop Client Telemetry Ingest Endpoint (Bearer API Token Auth)
  app.post("/api/earguard/ingest", (req, res) => {
    if (!verifyIngestAuth(req)) {
      return res.status(401).json({ error: "EarGuard API Token 无效或未提供" });
    }
    const body = req.body || {};
    const now = Date.now();
    const clientId = String(body.client_id || "default-pc").slice(0, 64);
    const deviceLabel = String(body.device_label || "TP35 Pro + Tanchjim Kasier").slice(0, 120);

    if (body.live && typeof body.live === "object") {
      const liveClean = {
        audio_device: String(body.live.audio_device || "").slice(0, 120),
        stream_active: Boolean(body.live.stream_active),
        exclusive_active: Boolean(body.live.exclusive_active),
        exclusive_app: String(body.live.exclusive_app || "").slice(0, 64),
        is_silent: Boolean(body.live.is_silent),
        muted: Boolean(body.live.muted),
        win_volume_db: optNum(body.live.win_volume_db, -140, 24),
        hw_hid_active: Boolean(body.live.hw_hid_active),
        hw_hid_connected: Boolean(body.live.hw_hid_connected),
        hw_volume_db: optNum(body.live.hw_volume_db, -140, 24),
        hw_high_gain: body.live.hw_high_gain === null || body.live.hw_high_gain === undefined ? null : Boolean(body.live.hw_high_gain),
        hw_firmware: String(body.live.hw_firmware || "").slice(0, 32),
        output_preset: String(body.live.output_preset || "").slice(0, 64),
        vmax_v: optNum(body.live.vmax_v, 0.01, 50),
        sens_db_per_v: optNum(body.live.sens_db_per_v, 50, 160),
        impedance_ohm: optNum(body.live.impedance_ohm, 1, 2000),
        current_dbfs_a: optNum(body.live.current_dbfs_a, -160, 12),
        current_spl_dba: optNum(body.live.current_spl_dba, 0, 150),
        leq_1min_dba: optNum(body.live.leq_1min_dba, 0, 150),
        spl_max_1s_dba: optNum(body.live.spl_max_1s_dba, 0, 150),
        continuous_listening_seconds: clampNum(body.live.continuous_listening_seconds, 0, 86400, 0),
        warn_active: Boolean(body.live.warn_active),
        warn_reason: String(body.live.warn_reason || "").slice(0, 200),
      };
      upsertLiveStmt.run(clientId, deviceLabel, now, JSON.stringify(liveClean));
    }

    const summaries = [];
    if (body.day_summary && typeof body.day_summary === "object") summaries.push(body.day_summary);
    if (Array.isArray(body.daily_summaries)) {
      for (const ds of body.daily_summaries.slice(0, 35)) {
        if (ds && typeof ds === "object") summaries.push(ds);
      }
    }

    for (const ds of summaries) {
      const dateStr = String(ds.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;

      const existing = getDailyStmt.get(dateStr);
      const incSec = clampNum(ds.listening_seconds, 0, 86400, 0);
      const incNiosh = clampNum(ds.niosh_dose_pct, 0, 10000, 0);
      const incWho =
        ds.who_dose_pct !== undefined && ds.who_dose_pct !== null
          ? clampNum(ds.who_dose_pct, 0, 10000, 0)
          : incNiosh * WHO_FROM_NIOSH_FACTOR;

      if (existing && incSec < Number(existing.listening_seconds || 0) && !ds.force_overwrite) {
        continue;
      }

      const leq = optNum(ds.leq_dba, 0, 150);
      const lmax = optNum(ds.lmax_dba, 0, 155);
      const s80 = clampNum(ds.seconds_above_80, 0, 86400, existing?.seconds_above_80 || 0);
      const s85 = clampNum(ds.seconds_above_85, 0, 86400, existing?.seconds_above_85 || 0);
      const s90 = clampNum(ds.seconds_above_90, 0, 86400, existing?.seconds_above_90 || 0);
      const s100 = clampNum(ds.seconds_above_100, 0, 86400, existing?.seconds_above_100 || 0);
      const maxCont = Math.max(
        clampNum(ds.max_continuous_seconds, 0, 86400, 0),
        Number(existing?.max_continuous_seconds || 0)
      );

      let cleanBands = existing ? safeJsonParse(existing.band_json, { ...DEFAULT_BANDS }) : { ...DEFAULT_BANDS };
      if (ds.bands && typeof ds.bands === "object") {
        cleanBands = {
          lt60: clampNum(ds.bands.lt60, 0, 86400, 0),
          b60_70: clampNum(ds.bands.b60_70, 0, 86400, 0),
          b70_75: clampNum(ds.bands.b70_75, 0, 86400, 0),
          b75_80: clampNum(ds.bands.b75_80, 0, 86400, 0),
          b80_85: clampNum(ds.bands.b80_85, 0, 86400, 0),
          b85_90: clampNum(ds.bands.b85_90, 0, 86400, 0),
          ge90: clampNum(ds.bands.ge90, 0, 86400, 0),
        };
      }

      let cleanHourly = existing ? safeJsonParse(existing.hourly_json, new Array(24).fill(0)) : new Array(24).fill(0);
      if (Array.isArray(ds.hourly_seconds) && ds.hourly_seconds.length === 24) {
        cleanHourly = ds.hourly_seconds.map((v) => clampNum(v, 0, 3600, 0));
      }

      const preset = String(ds.device_preset || existing?.device_preset || "").slice(0, 64);

      upsertDailyStmt.run(
        dateStr,
        incSec,
        leq,
        lmax,
        incNiosh,
        incWho,
        s80,
        s85,
        s90,
        s100,
        maxCont,
        JSON.stringify(cleanBands),
        JSON.stringify(cleanHourly),
        preset,
        now
      );
    }

    let sampleCount = 0;
    if (Array.isArray(body.samples)) {
      for (const s of body.samples.slice(0, 360)) {
        if (!s || typeof s !== "object") continue;
        const tsMin = Math.floor(Number(s.ts_minute));
        const dateStr = String(s.date || "").trim();
        const timeHm = String(s.time_hm || "").trim();
        if (!Number.isFinite(tsMin) || tsMin <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
        upsertSampleStmt.run(
          tsMin,
          dateStr,
          timeHm.slice(0, 8) || "00:00",
          clampNum(s.listening_sec, 0, 60, 0),
          optNum(s.leq_dba, 0, 150),
          optNum(s.lmax_dba, 0, 155),
          optNum(s.dbfs_a, -160, 12),
          optNum(s.hw_volume_db, -140, 24),
          optNum(s.win_volume_db, -140, 24),
          s.high_gain === null || s.high_gain === undefined ? null : s.high_gain ? 1 : 0,
          String(s.output_preset || "").slice(0, 64)
        );
        sampleCount++;
      }
    }

    if (Math.random() < 0.05) {
      const cutoffMin = Math.floor((now - 45 * 86400 * 1000) / 60000);
      db.prepare("DELETE FROM earguard_samples WHERE ts_minute < ?").run(cutoffMin);
    }

    res.json({ ok: true, serverTime: now, acceptedSamples: sampleCount });
  });

  // 2. Dashboard Overview Endpoint
  app.get("/api/earguard/overview", requireAuth(), (req, res) => {
    const now = Date.now();
    const todayStr = localDateStr(now);
    const reqDate = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
      ? req.query.date
      : todayStr;

    const liveRow = db.prepare("SELECT * FROM earguard_live ORDER BY updated_at DESC LIMIT 1").get();
    let live = { online: false, updatedAt: 0, ageSeconds: null, deviceLabel: "TP35 Pro + Tanchjim Kasier" };
    if (liveRow) {
      const parsed = safeJsonParse(liveRow.payload_json, {});
      const ageSec = Math.max(0, Math.round((now - Number(liveRow.updated_at)) / 1000));
      live = {
        ...parsed,
        clientId: liveRow.client_id,
        deviceLabel: liveRow.device_label,
        updatedAt: Number(liveRow.updated_at),
        ageSeconds: ageSec,
        online: ageSec <= 95,
      };
    }

    const start30 = addDays(todayStr, -29);
    const dailyRows = db
      .prepare("SELECT * FROM earguard_daily WHERE date >= ? ORDER BY date ASC")
      .all(start30)
      .map(formatDailyRow);

    const byDate = new Map(dailyRows.map((r) => [r.date, r]));
    const emptyDay = (d) => ({
      date: d,
      listening_seconds: 0,
      leq_dba: null,
      lmax_dba: null,
      niosh_dose_pct: 0,
      who_dose_pct: 0,
      seconds_above_80: 0,
      seconds_above_85: 0,
      seconds_above_90: 0,
      seconds_above_100: 0,
      max_continuous_seconds: 0,
      bands: { ...DEFAULT_BANDS },
      hourly_seconds: new Array(24).fill(0),
      device_preset: "",
      updated_at: 0,
    });

    const today = byDate.get(todayStr) || emptyDay(todayStr);
    const selectedDay = byDate.get(reqDate) || formatDailyRow(getDailyStmt.get(reqDate)) || emptyDay(reqDate);

    const weekDays = [];
    for (let i = -6; i <= 0; i++) {
      const d = addDays(todayStr, i);
      weekDays.push(byDate.get(d) || emptyDay(d));
    }

    const history14 = [];
    for (let i = -13; i <= 0; i++) {
      const d = addDays(todayStr, i);
      history14.push(byDate.get(d) || emptyDay(d));
    }

    const daySamples = db
      .prepare("SELECT * FROM earguard_samples WHERE date = ? ORDER BY ts_minute ASC")
      .all(reqDate)
      .map((s) => ({
        tsMinute: Number(s.ts_minute),
        timeHm: s.time_hm,
        listeningSec: Number(s.listening_sec || 0),
        leqDba: s.leq_dba !== null ? Number(s.leq_dba) : null,
        lmaxDba: s.lmax_dba !== null ? Number(s.lmax_dba) : null,
        dbfsA: s.dbfs_a !== null ? Number(s.dbfs_a) : null,
        hwVolumeDb: s.hw_volume_db !== null ? Number(s.hw_volume_db) : null,
        winVolumeDb: s.win_volume_db !== null ? Number(s.win_volume_db) : null,
        highGain: s.high_gain === null ? null : Boolean(s.high_gain),
        outputPreset: s.output_preset || "",
      }));

    const availableDates = db
      .prepare("SELECT date FROM earguard_daily ORDER BY date DESC LIMIT 60")
      .all()
      .map((r) => r.date);
    if (!availableDates.includes(todayStr)) availableDates.unshift(todayStr);

    const who = buildWhoAssessment({ today, weekDays, live });

    res.json({
      serverTime: now,
      todayStr,
      selectedDate: reqDate,
      availableDates,
      live,
      today,
      selectedDay,
      weekDays,
      history14,
      daySamples,
      who,
    });
  });

  // 3. Token View & Rotation Endpoints
  app.get("/api/earguard/token", requireAuth(), (req, res) => {
    res.json({
      ingestUrl: resolveIngestUrl(req, publicBaseUrl),
      token: currentIngestToken,
    });
  });

  app.post("/api/earguard/token/rotate", requireAuth(), (req, res) => {
    currentIngestToken = `eg_${crypto.randomBytes(24).toString("base64url")}`;
    db.prepare("INSERT OR REPLACE INTO earguard_meta (key, value) VALUES ('ingest_token', ?)").run(currentIngestToken);
    res.json({
      ingestUrl: resolveIngestUrl(req, publicBaseUrl),
      token: currentIngestToken,
    });
  });

  return { getIngestToken: () => currentIngestToken };
}
