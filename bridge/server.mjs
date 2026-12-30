import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  Browsers,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.OPTIWA_PORT || 8796);
const HOST = process.env.OPTIWA_HOST || "127.0.0.1";
const AUTH_DIR = path.join(__dirname, "auth_info");
const CFG_FILE = path.join(__dirname, "bridge_config.json");

const logger = pino({ level: process.env.OPTIWA_LOG_LEVEL || "warn" });

let config = {
  opticam_url: process.env.OPTICAM_URL || "http://127.0.0.1:8795",
  chat_group_jid: "",
  chat_jids: [],
  chat_enabled: true,
};

function normalizeSelfJid(rawId) {
  const s = String(rawId || "").trim();
  if (!s) return "";
  const [left, domain] = s.split("@");
  const user = (left || "").split(":")[0];
  if (!user) return s;
  return `${user}@${domain || "s.whatsapp.net"}`;
}

function normalizeTargetJid(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (raw.includes("@")) {
    return raw.endsWith("@s.whatsapp.net") ? normalizeSelfJid(raw) : raw;
  }
  const digits = raw.replace(/[^\d]/g, "");
  if (digits.length >= 7) {
    return `${digits}@s.whatsapp.net`;
  }
  return "";
}

function getAllowedChatJids() {
  const set = new Set();
  if (Array.isArray(config.chat_jids)) {
    for (const j of config.chat_jids) {
      const n = normalizeTargetJid(j);
      if (n) set.add(n);
    }
  }
  if (set.size === 0 && config.chat_group_jid) {
    const n = normalizeTargetJid(config.chat_group_jid);
    if (n) set.add(n);
  }
  return set;
}

function formatWhatsAppReply(raw) {
  let text = String(raw || "").trim();
  if (!text) return "🤖 *OptiCam*\n\nI couldn't generate a response right now.";
  // Strip raw RAG event bracket IDs like [ev_12345] or [1735...]
  text = text.replace(/\[(?:ev_)?[a-zA-Z0-9_-]{4,}\]\s*/g, "");
  // Strip markdown headings (### Title -> *Title*)
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
  // Convert Markdown **bold** to WhatsApp *bold*
  text = text.replace(/\*\*(.+?)\*\*/g, "*$1*");
  // Convert markdown bullets "- " to clean dots
  text = text.replace(/^\s*[-*]\s+/gm, "• ");
  // Remove inline code backticks
  text = text.replace(/`([^`]+)`/g, "$1");
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return `🤖 *OptiCam*\n\n${text}`;
}

function loadConfig() {
  try {
    if (fs.existsSync(CFG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
      config = { ...config, ...parsed };
      if (!Array.isArray(config.chat_jids)) config.chat_jids = [];
    }
  } catch {
    // ignore corrupt config
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(CFG_FILE, JSON.stringify(config, null, 2), "utf8");
  } catch {
    // ignore
  }
}

loadConfig();

let sock = null;
let connState = "starting"; // starting | qr | connecting | open | closed
let latestQrRaw = null;
let latestQrDataUrl = null;
let meInfo = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
const recentBotMessageIds = new Set();

function rememberBotMsg(id) {
  if (!id) return;
  recentBotMessageIds.add(id);
  if (recentBotMessageIds.size > 250) {
    const first = recentBotMessageIds.values().next().value;
    if (first) recentBotMessageIds.delete(first);
  }
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) return "";
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  return "";
}

function isReplyToBot(msg) {
  const ctx = msg?.message?.extendedTextMessage?.contextInfo;
  if (!ctx?.stanzaId) return false;
  return recentBotMessageIds.has(ctx.stanzaId);
}

async function handleInboundMessage(msg) {
  if (!config.chat_enabled) return;
  const allowed = getAllowedChatJids();
  if (allowed.size === 0) return;

  const remoteJid = msg?.key?.remoteJid || "";
  const normalizedRemote = normalizeTargetJid(remoteJid);
  if (!allowed.has(remoteJid) && !allowed.has(normalizedRemote)) return;
  if (msg?.key?.id && recentBotMessageIds.has(msg.key.id)) return;

  const rawText = extractMessageText(msg).trim();
  if (!rawText) return;

  const triggerMatch = rawText.match(/^(?:@opticam\b|\/cam\b|\/opticam\b|opticam[:\s,]+)\s*(.*)$/i);
  const repliedToBot = !msg?.key?.fromMe && isReplyToBot(msg);
  if (!triggerMatch && !repliedToBot) return;

  const question = (triggerMatch ? triggerMatch[1] : rawText).trim() || "Give a quick status check right now.";
  const wantsPhoto = /\b(photo|picture|pic|snap|snapshot|show|see|look|view|image|camera|live)\b/i.test(question);

  // Immediately show "typing..." in WhatsApp so feedback feels instant
  if (sock) {
    void sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
  }

  try {
    const base = (config.opticam_url || "http://127.0.0.1:8795").replace(/\/+$/, "");

    const askPromise = fetch(`${base}/api/ai/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, include_live_frame: true }),
    }).then((r) => r.json().catch(() => ({})));

    const snapPromise = wantsPhoto
      ? fetch(`${base}/api/snapshot.jpg`)
          .then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null))
          .catch(() => null)
      : Promise.resolve(null);

    const [data, snapBuf] = await Promise.all([askPromise, snapPromise]);
    const rawAnswer = data?.turn?.content || data?.error || "OptiCam could not answer right now.";
    const formatted = formatWhatsAppReply(rawAnswer);

    let sent = null;
    if (wantsPhoto && snapBuf && snapBuf.length > 500 && sock) {
      sent = await sock.sendMessage(
        remoteJid,
        { image: snapBuf, caption: formatted },
        { quoted: msg }
      );
    }
    if (!sent && sock) {
      sent = await sock.sendMessage(remoteJid, { text: formatted }, { quoted: msg });
    }
    if (sent?.key?.id) rememberBotMsg(sent.key.id);
  } catch (err) {
    console.error("[OptiWhatsApp] Inbound chat relay error:", err?.message || err);
  } finally {
    if (sock) {
      void sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
    }
  }
}

async function startSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch {
    version = [2, 3000, 1015901307];
  }

  connState = "connecting";
  const s = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu("OptiCam"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  sock = s;

  s.ev.on("creds.update", saveCreds);

  s.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      connState = "qr";
      latestQrRaw = qr;
      try {
        latestQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      } catch {
        latestQrDataUrl = null;
      }
      console.log("[OptiWhatsApp] QR code ready — scan in OptiCam Settings -> WhatsApp");
    }
    if (connection === "open") {
      connState = "open";
      reconnectAttempt = 0;
      latestQrRaw = null;
      latestQrDataUrl = null;
      const selfJid = normalizeSelfJid(s.user?.id || "");
      meInfo = {
        id: s.user?.id || "",
        jid: selfJid,
        name: s.user?.name || "WhatsApp Linked",
      };
      console.log(`[OptiWhatsApp] Connected as ${meInfo.name} (${meInfo.jid})`);
    } else if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      connState = "closed";
      meInfo = null;
      if (loggedOut) {
        console.log("[OptiWhatsApp] Logged out — clearing auth_info and generating fresh QR");
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        } catch {}
      }
      const delayMs = Math.min(30000, 1500 * Math.pow(1.6, reconnectAttempt));
      reconnectAttempt++;
      reconnectTimer = setTimeout(() => {
        void startSocket();
      }, delayMs);
    }
  });

  s.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      void handleInboundMessage(msg);
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  try {
    if (req.method === "GET" && p === "/api/status") {
      return sendJson(res, 200, {
        ok: true,
        connected: connState === "open",
        state: connState,
        me: meInfo,
        self_jid: meInfo?.jid || null,
        qr_data_url: connState === "qr" ? latestQrDataUrl : null,
        opticam_url: config.opticam_url,
        chat_group_jid: config.chat_group_jid,
        chat_jids: Array.from(getAllowedChatJids()),
        chat_enabled: config.chat_enabled,
      });
    }

    if (req.method === "GET" && p === "/api/groups") {
      if (!sock || connState !== "open") {
        return sendJson(res, 409, { ok: false, error: "WhatsApp not connected", groups: [] });
      }
      const all = await sock.groupFetchAllParticipating();
      const groups = Object.values(all || {})
        .map((g) => ({
          id: g.id,
          subject: g.subject || g.id,
          size: Array.isArray(g.participants) ? g.participants.length : 0,
          type: "group",
        }))
        .sort((a, b) => a.subject.localeCompare(b.subject));

      const selfJid = meInfo?.jid || normalizeSelfJid(sock.user?.id || "");
      if (selfJid) {
        groups.unshift({
          id: selfJid,
          subject: "Myself (Message Yourself)",
          size: 0,
          type: "self",
        });
      }
      return sendJson(res, 200, { ok: true, groups });
    }

    if (req.method === "POST" && p === "/api/config") {
      const body = await readJsonBody(req);
      if (typeof body.opticam_url === "string" && body.opticam_url.trim()) {
        config.opticam_url = body.opticam_url.trim();
      }
      if (Array.isArray(body.chat_jids)) {
        config.chat_jids = body.chat_jids
          .map((j) => normalizeTargetJid(j))
          .filter(Boolean);
        config.chat_group_jid = config.chat_jids[0] || "";
      } else if (typeof body.chat_group_jid === "string") {
        const single = normalizeTargetJid(body.chat_group_jid);
        config.chat_group_jid = single;
        config.chat_jids = single ? [single] : [];
      }
      if (typeof body.chat_enabled === "boolean") {
        config.chat_enabled = body.chat_enabled;
      }
      saveConfig();
      return sendJson(res, 200, { ok: true, config });
    }

    if (req.method === "POST" && p === "/api/send") {
      if (!sock || connState !== "open") {
        return sendJson(res, 409, { ok: false, error: "WhatsApp not connected" });
      }
      const body = await readJsonBody(req);
      let rawTargets = [];
      if (Array.isArray(body.targets)) {
        rawTargets = body.targets;
      } else if (Array.isArray(body.to)) {
        rawTargets = body.to;
      } else if (typeof body.to === "string" && body.to.trim()) {
        rawTargets = [body.to.trim()];
      } else {
        rawTargets = Array.from(getAllowedChatJids());
      }
      const targets = Array.from(new Set(rawTargets.map(normalizeTargetJid).filter(Boolean)));
      if (targets.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Add at least one WhatsApp destination first" });
      }

      const text = String(body.text || "").trim();
      const caption = String(body.caption || text || "").trim();
      const imageB64 = typeof body.image_base64 === "string" ? body.image_base64.trim() : "";

      let payload;
      if (imageB64) {
        const cleanB64 = imageB64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "");
        const buf = Buffer.from(cleanB64, "base64");
        payload = { image: buf, caption };
      } else if (text) {
        payload = { text };
      } else {
        return sendJson(res, 400, { ok: false, error: "Empty message" });
      }

      const results = await Promise.allSettled(
        targets.map(async (jid) => {
          const sent = await sock.sendMessage(jid, payload);
          if (sent?.key?.id) rememberBotMsg(sent.key.id);
          return { jid, id: sent?.key?.id || null };
        })
      );
      const sentIds = results
        .filter((r) => r.status === "fulfilled")
        .map((r) => r.value);
      const failed = results
        .filter((r) => r.status === "rejected")
        .map((r) => r.reason?.message || "Send error");

      if (sentIds.length === 0) {
        return sendJson(res, 502, { ok: false, error: failed[0] || "Send failed" });
      }
      return sendJson(res, 200, {
        ok: true,
        sent: sentIds.length,
        total: targets.length,
        id: sentIds[0]?.id || null,
        failed,
      });
    }

    if (req.method === "POST" && p === "/api/logout") {
      try {
        if (sock) await sock.logout();
      } catch {}
      try {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      } catch {}
      connState = "closed";
      meInfo = null;
      latestQrDataUrl = null;
      void startSocket();
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || "Bridge error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[OptiWhatsApp] Bridge listening on http://${HOST}:${PORT}`);
  void startSocket();
});
