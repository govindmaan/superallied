// WhatsApp notifications via a self-hosted OpenWA instance.
// All sends are fire-and-forget; a failure never crashes the app.
//
// Required env vars (set all three to enable):
//   OPENWA_URL        - base URL of the OpenWA gateway, e.g. http://localhost:3000
//   OPENWA_SESSION_ID - session name in OpenWA, e.g. default
//
// Optional:
//   OPENWA_API_KEY    - API key if OpenWA auth is enabled
//
// Destinations (set either or both):
//   ADMIN_WA_PHONE    - admin's phone with country code, no +, e.g. 919876543210
//   ADMIN_WA_GROUP_ID - announcement group chat ID, e.g. 120363000000000000@g.us

const BASE_URL   = process.env.OPENWA_URL;
const SESSION_ID = process.env.OPENWA_SESSION_ID || 'default';
const API_KEY    = process.env.OPENWA_API_KEY;
const ADMIN_PHONE   = process.env.ADMIN_WA_PHONE;
const ADMIN_GROUP   = process.env.ADMIN_WA_GROUP_ID;

// Send a text message to a single chatId. Never throws.
async function send(chatId, text) {
  if (!BASE_URL || !chatId || !text) return;
  const url = `${BASE_URL}/api/sessions/${encodeURIComponent(SESSION_ID)}/messages/send-text`;
  const headers = { 'Content-Type': 'application/json' };
  if (API_KEY) headers['x-api-key'] = API_KEY;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ chatId, text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      console.error(`[WhatsApp] HTTP ${r.status} sending to ${chatId}:`, body.slice(0, 200));
    }
  } catch (e) {
    if (e.name !== 'AbortError') console.error('[WhatsApp] send failed:', e.message);
  }
}

// Send to the configured admin phone and/or announcement group. Fire-and-forget.
function sendToAdmin(text) {
  if (ADMIN_PHONE) send(`${ADMIN_PHONE}@c.us`, text).catch(() => {});
  if (ADMIN_GROUP) send(ADMIN_GROUP, text).catch(() => {});
}

module.exports = { send, sendToAdmin };
