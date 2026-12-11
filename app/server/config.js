// Admin-editable settings. Values saved in the database override the environment (.env) and apply at once.
const db = require('./db');

// key, label, group, secret?, help
const SETTINGS = [
  ['APP_NAME', 'App name', 'General', false, 'Shown on the login page and the TV.'],
  ['APP_PIN', 'PIN for the rider picker', 'General', true, 'Profiles mode only. Empty = no PIN.'],
  ['SWITCH_MAX_DAYS', 'Quick rider switch (days)', 'General', false, 'On a shared tablet, riders who logged in within this many days can switch without logging in again (default 7).'],
  ['BROUTER_URL', 'Local routing server', 'Routing', false, 'e.g. http://127.0.0.1:17777 – empty = public brouter.de'],
  ['MQTT_URL', 'MQTT broker', 'Home Assistant', true, 'mqtt://user:password@host:1883 – Home Assistant sensors via MQTT discovery'],
  ['CAST_BASE_URL', 'Address the TV opens', 'Chromecast', false, 'Use an IP address – Chromecasts often ignore local DNS. e.g. http://192.168.1.20:8790'],
  ['CAST_DEVICE', 'Default cast device', 'Chromecast', false, 'IP of the TV until a rider picks one'],
  ['CAST_NAME', 'Default cast device name', 'Chromecast', false, ''],
  ['STRAVA_CLIENT_ID', 'Strava client ID', 'Strava', false, 'From strava.com/settings/api (callback domain = this app\'s host)'],
  ['STRAVA_CLIENT_SECRET', 'Strava client secret', 'Strava', true, ''],
  ['COACH_NAME', 'Coach name', 'AI coach', false, 'The name the coach uses in Telegram, e.g. Pedro'],
  ['TELEGRAM_BOT_TOKEN', 'Telegram bot token', 'AI coach', true, 'A bot from @BotFather used ONLY by this app (it polls for /start). Riders connect their own chat in Profile.'],
  ['OLLAMA_URL', 'Ollama address', 'AI coach', false, 'Local LLM for the coaching text, e.g. http://192.168.1.20:11434 – empty = rule-based tips only'],
  ['OLLAMA_MODEL', 'Ollama model', 'AI coach', false, 'Default qwen3:4b-instruct'],
];
const KEYS = new Set(SETTINGS.map(s => s[0]));
const listeners = [];

async function load() {
  for (const r of await db.q("SELECT k, v FROM settings WHERE k LIKE 'cfg:%'")) {
    const k = r.k.slice(4); if (KEYS.has(k)) process.env[k] = r.v;
  }
}
function describe() {
  return SETTINGS.map(([key, label, group, secret, help]) => ({ key, label, group, secret, help,
    value: secret ? null : (process.env[key] || ''), set: !!process.env[key] }));
}
async function save(changes) {
  const changed = [];
  for (const [k, v] of Object.entries(changes || {})) {
    if (!KEYS.has(k) || v === undefined || v === null) continue;
    const val = String(v).trim().slice(0, 500);
    if ((process.env[k] || '') === val) continue;          // unchanged (also: empty stays empty)
    await db.setSetting('cfg:' + k, val);
    process.env[k] = val; changed.push(k);
  }
  for (const fn of listeners) try { fn(changed); } catch {}
  return changed;
}
const onChange = fn => listeners.push(fn);
module.exports = { load, describe, save, onChange };
