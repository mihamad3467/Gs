import express from "express";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} from "@whiskeysockets/baileys";

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const ALLOWED_NUMBERS = (process.env.ALLOWED_NUMBERS || "")
  .split(",")
  .map((s) => s.replace(/\D/g, ""))
  .filter(Boolean);
const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  "أنت مساعد ذكي اسمك AGENT Z تتحدث بلهجة سعودية ودودة وواضحة ومختصرة، وتساعد المستخدم في سوالفه ومهامه اليومية.";

let sock = null;
let connectionStatus = "disconnected";
let lastPairingCode = null;
let lastError = null;
const chatMemory = new Map(); // jid -> [{ role, parts: [{ text }] }]

function normalizePhone(num) {
  return String(num || "").replace(/\D/g, "");
}

async function askGemini(jid, userText) {
  if (!GEMINI_API_KEY) {
    return "مفتاح GEMINI_API_KEY غير مضاف في إعدادات السيرفر.";
  }
  const history = chatMemory.get(jid) || [];
  history.push({ role: "user", parts: [{ text: userText }] });
  const trimmed = history.slice(-20);

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
    GEMINI_API_KEY
  )}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: trimmed,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }

  const reply =
    data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
    "ما قدرت أستوعب الرد، جرّب ترسل مرة ثانية.";
  trimmed.push({ role: "model", parts: [{ text: reply }] });
  chatMemory.set(jid, trimmed);
  return reply;
}

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth_info");
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.macOS("Safari"),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") {
      connectionStatus = "connected";
      lastPairingCode = null;
      lastError = null;
      console.log("WhatsApp connected!");
    } else if (connection === "close") {
      connectionStatus = "disconnected";
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      lastError = `Disconnected (code ${code || "unknown"})`;
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      }
    } else if (connection === "connecting") {
      connectionStatus = "connecting";
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") continue;

      const senderDigits = normalizePhone(jid.split("@")[0]);
      if (ALLOWED_NUMBERS.length > 0 && !ALLOWED_NUMBERS.includes(senderDigits)) {
        continue; // Ignore numbers not in ALLOWED_NUMBERS
      }

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        "";
      if (!text.trim()) continue;

      if (text.trim() === "/reset") {
        chatMemory.delete(jid);
        await sock.sendMessage(jid, { text: "تم مسح ذاكرة المحادثة، تفضل نسولف من جديد!" });
        continue;
      }

      try {
        await sock.sendPresenceUpdate("composing", jid);
        const reply = await askGemini(jid, text.trim());
        await sock.sendMessage(jid, { text: reply }, { quoted: msg });
      } catch (err) {
        console.error("Reply error:", err);
        await sock.sendMessage(jid, { text: "صار خطأ مؤقت، جرب ترسل مرة ثانية." });
      }
    }
  });
}

// Web UI for iPhone Pairing (No QR Code!)
app.get("/", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ربط واتساب — AGENT Z</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background:#0b0f17; color:#f4f4f6; margin:0; padding:24px; display:flex; justify-content:center; }
    .card { width:100%; max-width:440px; background:#141a26; border:1px solid #263147; border-radius:18px; padding:22px; }
    h1 { font-size:20px; margin:0 0 8px; }
    p { color:#9aa6bd; font-size:14px; line-height:1.6; }
    .badge { display:inline-block; padding:5px 12px; border-radius:999px; font-size:13px; font-weight:600; margin-bottom:14px; background:#1f293d; }
    .ok { background:#123824; color:#5eead4; }
    input { width:100%; box-sizing:border-box; padding:13px; border-radius:12px; border:1px solid #303d56; background:#0d121c; color:#fff; font-size:16px; margin:10px 0; direction:ltr; text-align:center; }
    button { width:100%; padding:13px; border:none; border-radius:12px; background:#25d366; color:#062111; font-size:16px; font-weight:700; cursor:pointer; }
    .code { margin-top:16px; padding:16px; border-radius:12px; background:#0b111c; border:1px dashed #25d366; text-align:center; font-size:28px; font-weight:800; letter-spacing:4px; color:#5eead4; direction:ltr; }
  </style>
</head>
<body>
  <div class="card">
    <h1>ربط رقم واتساب الوهمي (بدون QR)</h1>
    <div id="status" class="badge">الحالة: ${connectionStatus}</div>
    <p>أدخل الرقم الوهمي بالصيغة الدولية بدون + (مثال: 9665XXXXXXXX)، ثم انسخ كود الربط وأدخله في واتساب: <b>الإعدادات ← الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف</b>.</p>
    <input id="phone" placeholder="9665XXXXXXXX" inputmode="numeric" />
    <button onclick="getCode()">استخراج كود الربط (8 أرقام)</button>
    <div id="codeBox" class="code" style="display:none;"></div>
  </div>
  <script>
    async function refresh() {
      const r = await fetch('/api/status');
      const d = await r.json();
      const el = document.getElementById('status');
      el.textContent = 'الحالة: ' + d.status;
      el.className = 'badge' + (d.status === 'connected' ? ' ok' : '');
      if (d.pairingCode) {
        const cb = document.getElementById('codeBox');
        cb.style.display = 'block';
        cb.textContent = d.pairingCode;
      }
    }
    async function getCode() {
      const phone = document.getElementById('phone').value.trim();
      const r = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone })
      });
      const d = await r.json();
      const cb = document.getElementById('codeBox');
      cb.style.display = 'block';
      cb.textContent = d.code || d.error || 'خطأ';
    }
    setInterval(refresh, 3000);
  </script>
</body>
</html>`);
});

app.get("/api/status", (_req, res) => {
  res.json({ status: connectionStatus, pairingCode: lastPairingCode, error: lastError });
});

app.post("/api/pair", async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    if (phone.length < 8) {
      return res.status(400).json({ error: "أدخل رقماً دولياً صحيحاً بدون +" });
    }
    if (!sock) {
      return res.status(503).json({ error: "البوت لا يزال يتهيأ، انتظر 5 ثوانٍ" });
    }
    if (connectionStatus === "connected") {
      return res.json({ code: "متصل بالفعل" });
    }
    const code = await sock.requestPairingCode(phone);
    lastPairingCode = code;
    res.json({ code });
  } catch (e) {
    lastError = e.message;
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  startWhatsApp().catch((e) => {
    lastError = e.message;
    console.error("WhatsApp init failed:", e);
  });
});
