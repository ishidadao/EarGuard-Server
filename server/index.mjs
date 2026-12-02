import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { registerEarGuardRoutes } from "./earguard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const envFile = path.join(ROOT_DIR, ".env");
if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envFile);
}

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3080);
const DATA_DIR = path.resolve(ROOT_DIR, process.env.EARGUARD_DATA_DIR || "./data");
const ADMIN_PASSWORD = String(process.env.EARGUARD_ADMIN_PASSWORD || "");
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "");
const SESSION_SECRET =
  String(process.env.EARGUARD_SESSION_SECRET || "") || crypto.randomBytes(32).toString("hex");

const COOKIE_NAME = "earguard_sess";
const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;

function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function signSession(expMs) {
  const payload = String(expMs);
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(token = "") {
  const [payload, sig] = String(token).split(".");
  if (!payload || !sig) return false;
  const expMs = Number(payload);
  if (!Number.isFinite(expMs) || Date.now() > expMs) return false;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthenticated(req) {
  if (!ADMIN_PASSWORD) return true;
  const cookies = parseCookies(req.headers.cookie || "");
  return verifySession(cookies[COOKIE_NAME] || "");
}

function requireAuth() {
  return (req, res, next) => {
    if (isAuthenticated(req)) return next();
    return res.status(401).json({ error: "未登录或会话已过期" });
  };
}

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));

app.get("/api/auth/session", (req, res) => {
  res.json({
    required: Boolean(ADMIN_PASSWORD),
    authenticated: isAuthenticated(req),
  });
});

app.post("/api/auth/login", (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.json({ ok: true, authenticated: true });
  }
  const candidate = String(req.body?.password || "");
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(ADMIN_PASSWORD, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "管理密码错误" });
  }
  const exp = Date.now() + SESSION_TTL_MS;
  const token = signSession(exp);
  const secureFlag = req.secure ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; HttpOnly; SameSite=Lax${secureFlag}`
  );
  return res.json({ ok: true, authenticated: true });
});

app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.json({ ok: true });
});

const { getIngestToken } = registerEarGuardRoutes(app, {
  requireAuth,
  dataDir: DATA_DIR,
  publicBaseUrl: PUBLIC_BASE_URL,
});

const webDist = path.join(ROOT_DIR, "web", "dist");
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get("/{*splat}", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(path.join(webDist, "index.html"));
  });
}

app.listen(PORT, HOST, () => {
  console.log(`[EarGuard-Server] Listening on http://${HOST}:${PORT}`);
  console.log(`[EarGuard-Server] SQLite Data Dir: ${DATA_DIR}`);
  console.log(`[EarGuard-Server] Web Auth Protection: ${ADMIN_PASSWORD ? "ENABLED" : "DISABLED (open mode)"}`);
  console.log(`[EarGuard-Server] Ingest Endpoint: http://localhost:${PORT}/api/earguard/ingest`);
  console.log(`[EarGuard-Server] Current Ingest Token: ${getIngestToken()}`);
});
