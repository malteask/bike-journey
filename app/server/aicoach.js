// AI coach: after each ride, a short summary + gentle, safety-first tips sent to the rider's OWN Telegram chat.
// The numbers and the safety checks are computed here (deterministic); a local LLM (Ollama) only writes the
// coaching words around them. If the LLM is not reachable, a rule-based text is sent instead.
// Riders link their own chat from Profile: the app makes a one-time code, the rider opens t.me/<bot>?start=<code>.
const crypto = require('crypto');
const db = require('./db');

const env = k => process.env[k] || '';
const token = () => env('TELEGRAM_BOT_TOKEN');
const enabled = () => !!token();
const ollamaUrl = () => (env('OLLAMA_URL') || '').replace(/\/+$/, '');
const ollamaModel = () => env('OLLAMA_MODEL') || 'qwen3:4b-instruct';
const coachName = () => env('COACH_NAME') || 'Coach';
const MIN_RIDE_S = 5 * 60;          // shorter rides get no coaching message

let log = console.log, botName = null, polling = false, pollToken = null;

async function ensureColumns() {
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_chat_id BIGINT NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_name VARCHAR(255) NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_link_code VARCHAR(40) NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_link_exp BIGINT NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS coach_on TINYINT NOT NULL DEFAULT 1');
  await db.q("ALTER TABLE users ADD COLUMN IF NOT EXISTS coach_lang VARCHAR(8) NOT NULL DEFAULT 'en'");
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS live_tips TINYINT NOT NULL DEFAULT 1');   // short tips on screen every 10 min during a ride
  await db.q('ALTER TABLE rides ADD COLUMN IF NOT EXISTS coach_text TEXT NULL');
  await db.q('ALTER TABLE rides ADD COLUMN IF NOT EXISTS coach_status VARCHAR(255) NULL');
}

// ---------------- Telegram
async function tg(method, body, timeoutMs = 20000) {
  const r = await fetch(`https://api.telegram.org/bot${token()}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('Telegram ' + method + ': ' + (j.description || r.status));
  return j.result;
}
const send = (chatId, html) => tg('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });

async function getBotName() {
  if (botName || !enabled()) return botName;
  try { botName = (await tg('getMe')).username; } catch (e) { log('ai coach: ' + e.message); }
  return botName;
}

// one-time link code for the rider (valid 30 min)
async function linkUrl(userId) {
  const name = await getBotName();
  if (!name) throw new Error('The Telegram bot is not set up (Admin → Settings → AI coach)');
  const code = crypto.randomBytes(12).toString('base64url');
  await db.q('UPDATE users SET tg_link_code=?, tg_link_exp=? WHERE id=?', [code, Date.now() + 30 * 60000, userId]);
  return `https://t.me/${name}?start=${code}`;
}
async function unlink(userId) {
  const u = await db.one('SELECT tg_chat_id FROM users WHERE id=?', [userId]);
  await db.q('UPDATE users SET tg_chat_id=NULL, tg_name=NULL, tg_link_code=NULL WHERE id=?', [userId]);
  if (u && u.tg_chat_id && enabled()) send(u.tg_chat_id, 'Disconnected from Bike Journey. You will not get ride summaries here any more.').catch(() => {});
}

async function handleUpdate(up) {
  const m = up.message; if (!m || !m.chat || m.chat.type !== 'private' || !m.text) return;   // private chats only – never groups
  const chat = m.chat.id, text = m.text.trim();
  const start = text.match(/^\/start(?:@\w+)?\s+([\w-]{8,40})$/);
  if (start) {
    const u = await db.one('SELECT id, name, tg_link_exp, coach_lang FROM users WHERE tg_link_code=?', [start[1]]);
    if (!u || !(u.tg_link_exp > Date.now())) return send(chat, 'That link has expired. Open Bike Journey → Profile → AI coach and press "Connect Telegram" again.');
    await db.q('UPDATE users SET tg_chat_id=NULL WHERE tg_chat_id=? AND id<>?', [chat, u.id]);   // one chat = one rider
    await db.q('UPDATE users SET tg_chat_id=?, tg_name=?, tg_link_code=NULL, tg_link_exp=NULL WHERE id=?',
      [chat, [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || null, u.id]);
    log(`ai coach: user ${u.id} linked a Telegram chat`);
    return send(chat, L(u.coach_lang).welcome(esc(u.name)));
  }
  const u = await db.one('SELECT id, name, coach_lang, ftp, max_hr, weight_kg FROM users WHERE tg_chat_id=?', [chat]);
  if (!u) return send(chat, 'Hi! Connect me from Bike Journey → Profile → AI coach → "Connect Telegram".');
  if (/^\/stop\b/.test(text)) { await unlink(u.id); return; }
  if (/^\/new\b/.test(text)) { chats.delete(chat); return send(chat, 'Fresh start – ask me anything about your riding. 🚴'); }
  if (text.startsWith('/')) return send(chat, L(u.coach_lang).help);
  // a question: answered in the background so polling continues
  ask(chat, u, text.slice(0, 1000)).catch(e => { log('ai coach question: ' + e.message); send(chat, "Sorry, I can't think right now – try again in a minute. 🙏").catch(() => {}); });
}

// ---------------- questions in the chat (with the rider's recent training as context)
const chats = new Map();            // chat id -> { at, msgs: [{role, content}] } (short memory, in RAM only)
const asked = new Map();            // user id -> timestamps (rate limit)
const MAX_PER_DAY = 40;

async function trainingContext(u) {
  const rides = await db.q(`SELECT id, started_at, moving_s, distance_m, avg_power, max_power, avg_hr, max_hr, avg_cadence, hr_zones, route_name FROM rides
    WHERE user_id=? AND ended_at IS NOT NULL AND moving_s >= 120 AND started_at >= DATE_SUB(NOW(), INTERVAL 42 DAY) ORDER BY started_at DESC LIMIT 15`, [u.id]);
  const now = Date.now(), DAY = 864e5;
  const tz = env('TZ') || 'Europe/Stockholm', fmt = (d, o) => new Date(d).toLocaleString('en-GB', { timeZone: tz, ...o });
  const ctx = { now: fmt(now, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }),
    next_days: [1, 2, 3].map(i => (i === 1 ? 'tomorrow = ' : '') + fmt(now + i * DAY, { weekday: 'long' })), rider: { name: u.name, ftp_w: u.ftp, max_hr: u.max_hr },
    minutes_per_week: [0, 1, 2, 3].map(w => Math.round(rides.filter(r => { const d = now - new Date(r.started_at); return d >= w * 7 * DAY && d < (w + 1) * 7 * DAY; }).reduce((t, r) => t + r.moving_s, 0) / 60)),
    recent_rides: rides.slice(0, 8).map(r => ({ when: fmt(r.started_at, { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
      hours_ago: Math.round((now - new Date(r.started_at) - r.moving_s * 1000) / 3600e3),
      minutes: Math.round(r.moving_s / 60), km: +(r.distance_m / 1000).toFixed(1), avg_w: r.avg_power ? Math.round(r.avg_power) : null, avg_hr: r.avg_hr ? Math.round(r.avg_hr) : null,
      max_hr: r.max_hr, cadence: r.avg_cadence ? Math.round(r.avg_cadence) : null, hard_hr_share: Math.round(pct(r.hr_zones, 3) * 100) + '%' })) };
  if (rides[0]) { const a = await analyse(rides[0].id); if (a) ctx.last_ride_flags = a.f.safety.map(k => T.en.flags[k](a.f)); }
  return ctx;
}

const QA_SYSTEM = `You are NAME, a cheerful, kind and careful indoor-cycling coach for a family of hobby riders (all ages, not athletes), chatting on Telegram.
You know the rider's recent training (JSON below). Answer their question briefly: 2-6 short sentences, plain text, no markdown, at most one emoji in the whole answer.
Rules:
- Use the training data when it helps (e.g. how many days since the last hard ride, minutes per week). Do not invent numbers that are not in it.
- Safety first, push gently: progress about 10 % per week at most, at least 1-2 rest days per week, easy days after hard ones, never ride through pain.
- Rest advice: after an easy ride you can ride again the next day; after a hard ride 1-2 easy or rest days; sore joints/tendons (not just tired muscles) = rest until it is gone.
- When asked about rest or when to ride next, give ONE clear plan with real days, counted from "now" and the last ride's "hours_ago"/"when" (pattern: "You rode <when, e.g. yesterday evening / this morning>, so <day> is <rest / very easy 20-30 min / normal ride>; from <day> you are good to ride normally." Fill it from the data: after an easy ride the next day can be normal).. Use the weekday names from "next_days". Do not give two different answers.
- If they mention chest pain, fainting, dizziness, an irregular heartbeat, shortness of breath at rest, or an injury that does not get better: tell them to stop training and see a doctor (call 112 for chest pain or fainting). No diagnoses.
- No advice about weight loss, dieting or body shape beyond "eat and drink enough to recover".
- If the question has nothing to do with cycling, training, recovery or health, say kindly that you are their cycling coach and only help with that.
- Reply in the language the rider writes in.
Training data: `;

async function ask(chat, u, text) {
  const now = Date.now(), list = (asked.get(u.id) || []).filter(t => now - t < 864e5);
  if (list.length >= MAX_PER_DAY) return send(chat, "That's a lot of questions for one day – let's continue tomorrow. 😊");
  list.push(now); asked.set(u.id, list);
  if (!ollamaUrl()) return send(chat, L(u.coach_lang).help);
  tg('sendChatAction', { chat_id: chat, action: 'typing' }).catch(() => {});
  let c = chats.get(chat); if (!c || now - c.at > 12 * 3600e3) c = { msgs: [] };   // forget a conversation after 12 h quiet
  c.at = now; c.msgs.push({ role: 'user', content: text }); c.msgs = c.msgs.slice(-10); chats.set(chat, c);
  const answer = await qaAnswer(u, c.msgs);
  c.msgs.push({ role: 'assistant', content: answer });
  log(`ai coach: answered a question from user ${u.id}`);
  return send(chat, esc(answer));
}

async function qaAnswer(u, msgs) {
  const sys = QA_SYSTEM.replace('NAME', coachName() === 'Coach' ? 'the coach' : coachName()) + JSON.stringify(await trainingContext(u));
  const r = await fetch(ollamaUrl() + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ model: ollamaModel(), stream: false, keep_alive: '5m', options: { temperature: 0.5, num_ctx: 6144 }, messages: [{ role: 'system', content: sys }, ...msgs] }) });
  if (!r.ok) throw new Error('Ollama ' + r.status);
  const j = await r.json();
  let answer = String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/[*#_`]/g, '').trim().slice(0, 1500);
  if (answer.length < 2) throw new Error('empty answer');
  if (/all out|no pain|push through (the )?pain|ignore (the )?pain/i.test(answer)) answer = 'Good question! My rule: build up slowly (about 10 % more per week), take at least 1-2 rest days a week, and never ride through pain. 🙂';
  return answer;
}

// long polling (this bot must not be used by another program that also polls)
async function pollLoop() {
  if (polling) return; polling = true;
  let offset = 0, backoff = 5000;
  while (enabled()) {
    const tok = token();
    if (tok !== pollToken) { pollToken = tok; botName = null; await getBotName(); if (botName) log(`ai coach: Telegram bot @${botName} ready`); }
    try {
      const ups = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, 65000);
      for (const up of ups) { offset = up.update_id + 1; try { await handleUpdate(up); } catch (e) { log('ai coach update: ' + e.message); } }
      backoff = 5000;
    } catch (e) {
      if (!/aborted|timeout/i.test(e.message)) log('ai coach poll: ' + e.message);
      await new Promise(r => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 300000);
    }
  }
  polling = false;
}

// ---------------- analysis
const esc = s => String(s ?? '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
const J = v => { try { return typeof v === 'string' ? JSON.parse(v) : (v || null); } catch { return null; } };
const pct = (arr, from) => { const a = J(arr) || [], t = a.reduce((x, y) => x + y, 0); return t ? a.slice(from).reduce((x, y) => x + y, 0) / t : 0; };
const median = a => { const b = a.filter(x => x != null).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
const dayKey = d => new Date(d).toISOString().slice(0, 10);

async function analyse(rideId) {
  const r = await db.one('SELECT * FROM rides WHERE id=?', [rideId]);
  if (!r) return null;
  const u = await db.one('SELECT id, name, ftp, max_hr, weight_kg, coach_lang FROM users WHERE id=?', [r.user_id]);
  const hist = await db.q(`SELECT id, started_at, moving_s, distance_m, avg_power, avg_hr, max_hr, best_20m, hr_zones FROM rides
    WHERE user_id=? AND id<>? AND ended_at IS NOT NULL AND moving_s >= 120 AND started_at >= DATE_SUB(?, INTERVAL 42 DAY) AND started_at < ? ORDER BY started_at DESC`,
    [r.user_id, r.id, r.started_at, r.started_at]);
  const t0 = new Date(r.started_at).getTime(), DAY = 864e5;
  const mins = rows => rows.reduce((t, x) => t + x.moving_s, 0) / 60;
  const last7 = hist.filter(x => t0 - new Date(x.started_at) < 7 * DAY);
  const prev21 = hist.filter(x => { const d = t0 - new Date(x.started_at); return d >= 7 * DAY && d < 28 * DAY; });
  const weekMin = mins(last7) + r.moving_s / 60, prevWeekAvg = mins(prev21) / 3;
  // consecutive riding days including today
  const days = new Set(hist.map(x => dayKey(x.started_at))); let streak = 1;
  for (let i = 1; i < 14; i++) { if (days.has(dayKey(t0 - i * DAY))) streak++; else break; }
  const similar = hist.filter(x => x.avg_power && Math.abs(x.moving_s - r.moving_s) < Math.max(600, r.moving_s * 0.4)).slice(0, 8);
  const best20Before = Math.max(0, ...hist.map(x => x.best_20m || 0));
  const f = {
    name: u.name, lang: u.coach_lang || 'en', route: r.route_name, mode: r.mode,
    minutes: Math.round(r.moving_s / 60), km: +(r.distance_m / 1000).toFixed(1), kj: Math.round(r.energy_j / 1000), ascent: Math.round(r.ascent_m || 0),
    avgPower: r.avg_power ? Math.round(r.avg_power) : null, maxPower: r.max_power, wkg: r.avg_power && u.weight_kg ? +(r.avg_power / u.weight_kg).toFixed(2) : null,
    avgHr: r.avg_hr ? Math.round(r.avg_hr) : null, maxHr: r.max_hr, profileMaxHr: u.max_hr, ftp: u.ftp,
    cadence: r.avg_cadence ? Math.round(r.avg_cadence) : null,
    hrZones: (J(r.hr_zones) || []).some(x => x) ? J(r.hr_zones) : null, pwZones: (J(r.power_zones) || []).some(x => x) ? J(r.power_zones) : null,
    hardHrShare: pct(r.hr_zones, 3), hardPwShare: pct(r.power_zones, 4), z2Share: (() => { const a = J(r.hr_zones) || []; const t = a.reduce((x, y) => x + y, 0); return t ? (a[0] + a[1]) / t : null; })(),
    best20: r.best_20m ? Math.round(r.best_20m) : null, best20Before: best20Before ? Math.round(best20Before) : null,
    ridesBefore: hist.length, ridesLast7: last7.length + 1, weekMin: Math.round(weekMin), prevWeekAvgMin: Math.round(prevWeekAvg), streak,
    daysSincePrev: hist.length ? Math.floor((t0 - new Date(hist[0].started_at)) / DAY) : null,
    typicalPower: median(similar.map(x => x.avg_power)), typicalHr: median(similar.map(x => x.avg_hr)),
  };
  if (f.typicalPower) f.typicalPower = Math.round(f.typicalPower);
  if (f.typicalHr) f.typicalHr = Math.round(f.typicalHr);
  f.safety = safetyFlags(f);
  f.focus = focusOf(f);
  f.praise = praiseOf(f);
  f.next = nextRide(f);
  return { ride: r, user: u, f };
}

// Safety first: these decide how hard the coach may push. They are always shown, whatever the LLM writes.
function safetyFlags(f) {
  const out = [];
  if (f.maxHr && f.profileMaxHr && f.maxHr > f.profileMaxHr + 2) out.push('hr_above_max');
  else if (f.maxHr && f.profileMaxHr && f.maxHr >= f.profileMaxHr * 0.97) out.push('hr_near_max');
  if (f.hardHrShare > 0.35 || f.hardPwShare > 0.3) out.push('very_hard');
  if (f.prevWeekAvgMin >= 30 && f.weekMin > f.prevWeekAvgMin * 1.3) out.push('load_jump');
  if (f.prevWeekAvgMin < 30 && f.ridesBefore < 6 && f.weekMin > 150) out.push('new_and_much');
  if (f.streak >= 4) out.push('no_rest');
  if (f.cadence && f.cadence < 65 && f.avgPower && f.ftp && f.avgPower > f.ftp * 0.6) out.push('low_cadence');
  if (f.minutes >= 90) out.push('long_ride');
  return out;
}
const caution = f => f.safety.some(x => ['hr_above_max', 'hr_near_max', 'very_hard', 'load_jump', 'new_and_much', 'no_rest'].includes(x));

// what to praise (picked from the numbers, so the LLM does not invent it)
function praiseOf(f) {
  if (f.best20 && f.best20Before && f.best20 > f.best20Before) return `new best 20-minute average power: ${f.best20} W (before ${f.best20Before} W)`;
  if (f.typicalPower && f.avgPower > f.typicalPower * 1.05 && f.typicalHr && f.avgHr && f.avgHr <= f.typicalHr) return `more power (${f.avgPower} W vs usual ${f.typicalPower} W) at the same or lower heart rate - fitness is improving`;
  if (f.prevWeekAvgMin && f.weekMin > f.prevWeekAvgMin && !f.safety.includes('load_jump')) return 'more riding this week than usual, in a sensible amount';
  if (f.cadence && f.cadence >= 80 && f.cadence <= 95) return `good cadence (${f.cadence} rpm)`;
  if (f.z2Share != null && f.z2Share >= 0.6) return 'most of the ride at an easy, sustainable pace - exactly what builds fitness';
  if (f.ridesBefore < 3) return 'getting started - the first rides are the hardest step';
  return `showing up and riding ${f.minutes} minutes`;
}

// the ONE thing to work on (the LLM explains it, it does not pick it)
function focusOf(f) {
  if (f.cadence && f.cadence < 75) return 'cadence: spin faster, 80-90 rpm, with less resistance';
  if (f.z2Share != null && f.z2Share < 0.5) return 'more time at an easy pace (heart-rate zone 2, can still talk), it builds the base';
  if (f.maxPower && f.avgPower && f.maxPower > f.avgPower * 3.5) return 'steadier pacing: avoid big surges, keep the effort even';
  if (f.minutes >= 30) return 'a 5-minute easy warm-up and cool-down';
  return 'riding regularly, 2-4 times a week';
}

// next-ride suggestion: never more than ~10 % more than now, and rest first when a flag says so
function nextRide(f) {
  if (f.safety.includes('no_rest') || f.safety.includes('load_jump') || f.safety.includes('new_and_much')) return { kind: 'rest' };
  if (caution(f)) return { kind: 'easy', minutes: Math.max(20, Math.min(45, Math.round(f.minutes * 0.7 / 5) * 5)) };
  if (f.ridesBefore < 3) return { kind: 'same', minutes: Math.max(15, Math.round(f.minutes / 5) * 5) };
  if (f.z2Share != null && f.z2Share < 0.5) return { kind: 'easy', minutes: Math.max(20, Math.round(f.minutes / 5) * 5) };
  return { kind: 'build', minutes: Math.max(20, Math.round(Math.min(f.minutes * 1.1, f.minutes + 10) / 5) * 5) };
}

// ---------------- texts
const T = {
  en: {
    title: n => `🚴 <b>Ride summary – ${n}</b>`, week: 'Last 7 days', rides: 'rides', avgPrev: 'previous weeks avg', coach: 'Coach',
    zones: 'Heart-rate zones', safety: 'Take care', next: 'Next ride',
    welcome: n => `Hi ${n}! 👋 I'm ${esc(coachName())}, your Bike Journey coach. 🚴 After every ride (5 min or longer) I'll send you a short summary and a tip or two here – only to you. You can also ask me questions about your training any time.\n\nSend /stop to disconnect.`,
    help: 'I send you a summary after each ride, and you can ask me anything about your training, e.g. "How long should I rest?" Send /new to start a fresh conversation, /stop to disconnect.',
    flags: {
      hr_above_max: f => `Your heart rate reached ${f.maxHr} bpm, above the max of ${f.profileMaxHr} in your profile. If that was a real reading, update max HR in your profile; if you felt dizzy, chest pain or unwell, stop riding and talk to a doctor.`,
      hr_near_max: f => `You touched ${f.maxHr} bpm, close to your max. That is fine now and then, but not every ride.`,
      very_hard: () => 'A big part of this ride was very hard. Hard rides need easy days after them to pay off.',
      load_jump: f => `You rode ${f.weekMin} min in the last 7 days, compared with about ${f.prevWeekAvgMin} min per week before. Increase by about 10 % per week at most, or tendons and knees can get sore.`,
      new_and_much: () => 'That is a lot of riding for a fresh start. Build up slowly over a few weeks.',
      no_rest: f => `That's ${f.streak} days in a row. Your body gets stronger on rest days, so take one.`,
      low_cadence: f => `A low cadence (${f.cadence} rpm) against resistance is hard on the knees. Try less resistance and 80–90 rpm.`,
      long_ride: () => 'Long ride! Drink and eat something with carbs and protein within an hour.',
    },
    nextTxt: n => ({ rest: 'Rest day or a very easy spin of 20–30 min. 😌', easy: `Easy ride, about ${n.minutes} min, where you can talk the whole time (zone 1–2).`,
      same: `About the same as today, ${n.minutes} min at an easy pace. Make riding a habit first.`, build: `Up to ${n.minutes} min at an easy, steady pace, only a little more than today.` }[n.kind]),
    painNote: 'Pain (not just tired legs) = stop and rest.',
  },
  sv: {
    title: n => `🚴 <b>Passet – ${n}</b>`, week: 'Senaste 7 dagarna', rides: 'pass', avgPrev: 'snitt veckorna innan', coach: 'Coach',
    zones: 'Pulszoner', safety: 'Ta det försiktigt', next: 'Nästa pass',
    welcome: n => `Hej ${n}! 👋 Jag är ${esc(coachName())}, din Bike Journey-coach. 🚴 Efter varje pass (5 min eller längre) skickar jag en kort summering och ett par tips hit, bara till dig.\n\nSkicka /stop för att koppla bort.`,
    help: 'Jag skickar en summering efter varje pass. Skicka /stop för att koppla bort, eller ändra i Bike Journey → Profile → AI coach.',
    flags: {
      hr_above_max: f => `Pulsen nådde ${f.maxHr} slag/min, över maxpulsen ${f.profileMaxHr} i din profil. Var det ett riktigt värde, uppdatera maxpulsen. Kände du yrsel, bröstsmärta eller mådde dåligt: sluta cykla och prata med en läkare.`,
      hr_near_max: f => `Du var uppe i ${f.maxHr} slag/min, nära din maxpuls. Det är okej ibland, men inte varje pass.`,
      very_hard: () => 'En stor del av passet var väldigt hårt. Hårda pass behöver lugna dagar efteråt för att ge effekt.',
      load_jump: f => `Du har cyklat ${f.weekMin} min de senaste 7 dagarna, mot ungefär ${f.prevWeekAvgMin} min/vecka innan. Öka högst runt 10 % per vecka, annars kan senor och knän bli överbelastade.`,
      new_and_much: () => 'Det är mycket cykling för att precis ha börjat. Bygg upp lugnt under några veckor.',
      no_rest: f => `Nu blev det ${f.streak} dagar i rad. Kroppen blir starkare på vilodagarna, så ta en.`,
      low_cadence: f => `Låg kadens (${f.cadence} rpm) mot motstånd sliter på knäna. Prova lägre motstånd och 80–90 rpm.`,
      long_ride: () => 'Långt pass! Drick och ät något med kolhydrater och protein inom en timme.',
    },
    nextTxt: n => ({ rest: 'Vilodag eller en väldigt lugn tur på 20–30 min. 😌', easy: `Lugnt pass, ca ${n.minutes} min, där du kan prata hela tiden (zon 1–2).`,
      same: `Ungefär som idag, ${n.minutes} min i lugnt tempo. Gör cyklingen till en vana först.`, build: `Upp till ${n.minutes} min i lugnt, jämnt tempo, bara lite mer än idag.` }[n.kind]),
    painNote: 'Smärta (inte bara trötta ben) = sluta och vila.',
  },
};
const L = lang => T[lang] || T.en;
const hm = m => m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;

function factsBlock(f) {
  const l = L(f.lang), parts = [`⏱ ${hm(f.minutes)}`, `📏 ${f.km} km`];
  if (f.avgPower) parts.push(`⚡ ${f.avgPower} W${f.maxPower ? ` (max ${f.maxPower})` : ''}`);
  if (f.avgHr) parts.push(`❤️ ${f.avgHr} bpm${f.maxHr ? ` (max ${f.maxHr})` : ''}`);
  if (f.cadence) parts.push(`🔄 ${f.cadence} rpm`);
  if (f.kj) parts.push(`🔥 ${f.kj} kJ`);
  if (f.ascent > 5) parts.push(`⛰ ${f.ascent} m`);
  let s = `${l.title(esc(f.name))}${f.route ? '\n' + esc(f.route) : ''}\n${parts.join(' · ')}`;
  if (f.hrZones) { const t = f.hrZones.reduce((a, b) => a + b, 0); s += `\n${l.zones}: ${f.hrZones.map((z, i) => `Z${i + 1} ${Math.round(z / t * 100)}%`).join(' ')}`; }
  s += `\n${l.week}: ${f.ridesLast7} ${l.rides}, ${hm(f.weekMin)}${f.prevWeekAvgMin ? ` (${l.avgPrev}: ${hm(f.prevWeekAvgMin)})` : ''}`;
  return s;
}

// ---------------- LLM (local Ollama)
const SYSTEM = `You are NAME, a cheerful, kind and careful indoor-cycling coach for a family of hobby riders (all ages, not athletes).
You get the facts of ONE finished ride on a smart trainer and the rider's recent history, as JSON.
Write 3-5 short sentences of coaching, plain text only (no markdown, no lists, no headings, at most one emoji).
Rules:
- Start with the praise in "praise" (exactly that, in your own words).
- Then explain the tip in "focus" (exactly that one, in your own words, keep its numbers) and why it helps.
- Push gently. Never suggest riding more than about 10 % longer or harder than now, never "go all out", never "no pain no gain", never riding through pain.
- If "safety" is not empty, health comes first: do not suggest anything harder, say that rest/easy riding is the smart choice now.
- Do not invent numbers that are not in the facts. Do not repeat all the numbers (they are shown separately).
- Do not give medical diagnoses. Do not talk about weight loss or body shape.
- Write in LANGUAGE.SV`;

const SV_WORDS = ` Use these Swedish words: cadence = kadens (varv per minut), heart rate = puls, power = effekt (watt), zone 2 = zon 2 (lugnt tempo där du kan prata), warm-up = uppvärmning, cool-down = nedvarvning, ride/session = pass, resistance = motstånd, rest day = vilodag. Use short simple sentences and address the rider as "du".`;

async function llm(f) {
  if (!ollamaUrl()) throw new Error('OLLAMA_URL not set');
  const facts = { ...f }; delete facts.lang; delete facts.hrZones; delete facts.pwZones; delete facts.name; delete facts.next; facts.safety = f.safety.map(k => T.en.flags[k](f));
  facts.hardHrShare = Math.round(f.hardHrShare * 100) + '%'; facts.hardPwShare = Math.round(f.hardPwShare * 100) + '%';
  if (f.z2Share != null) facts.easyHrShare = Math.round(f.z2Share * 100) + '%'; delete facts.z2Share;
  const lang = f.lang === 'sv' ? 'Swedish (simple, natural Swedish)' : 'English';
  const r = await fetch(ollamaUrl() + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ model: ollamaModel(), stream: false, keep_alive: '5m', options: { temperature: 0.5, num_ctx: 4096 },
      messages: [{ role: 'system', content: SYSTEM.replace('NAME', coachName() === 'Coach' ? 'the coach' : coachName()).replace('LANGUAGE', lang).replace('SV', f.lang === 'sv' ? SV_WORDS : '') }, { role: 'user', content: `Rider: ${f.name}\nFacts: ${JSON.stringify(facts)}` }] }) });
  if (!r.ok) throw new Error('Ollama ' + r.status);
  const j = await r.json();
  let text = String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/[*#_`]/g, '').trim();
  if (text.length < 20) throw new Error('empty answer');
  if (/all out|no pain|push through (the )?pain|ignore (the )?pain|kör slut på dig/i.test(text)) throw new Error('unsafe wording, using rules');
  return text.slice(0, 1200);
}

// rule-based text when the LLM is not available
function ruleText(f) {
  const sv = f.lang === 'sv', p = [];
  if (f.best20 && f.best20Before && f.best20 > f.best20Before) p.push(sv ? `Nytt bästa 20-minuterssnitt: ${f.best20} W! 🎉` : `New best 20-minute power: ${f.best20} W! 🎉`);
  else if (f.prevWeekAvgMin && f.weekMin > f.prevWeekAvgMin) p.push(sv ? 'Bra jobbat, du har cyklat mer än vanligt den här veckan.' : 'Nice work, you have ridden more than usual this week.');
  else p.push(sv ? 'Bra jobbat med passet, varje pass räknas!' : 'Well done, every ride counts!');
  if (f.cadence && f.cadence < 75) p.push(sv ? 'Prova att trampa lite snabbare (80–90 rpm) med lägre motstånd.' : 'Try spinning a bit faster (80–90 rpm) with less resistance.');
  else if (f.z2Share != null && f.z2Share < 0.5) p.push(sv ? 'Lägg mer tid i lugnt tempo (zon 2), där du kan prata. Det bygger grundkonditionen.' : 'Spend more time at an easy pace (zone 2) where you can talk. That builds your base.');
  else p.push(sv ? 'Börja och sluta nästa pass med 5 lugna minuter.' : 'Start and finish the next ride with 5 easy minutes.');
  return p.join(' ');
}

async function compose(rideId) {
  const a = await analyse(rideId); if (!a) return null;
  const { f } = a, l = L(f.lang);
  let coachText, source = 'llm';
  try { coachText = await llm(f); } catch (e) { log(`ai coach: ride ${rideId}: ${e.message} – rule-based text`); coachText = ruleText(f); source = 'rules'; }
  let html = `${factsBlock(f)}\n\n<b>💬 ${esc(coachName() === 'Coach' ? l.coach : coachName())}</b>\n${esc(coachText)}`;
  if (f.safety.length) html += `\n\n<b>🛡 ${l.safety}</b>\n` + f.safety.map(k => '• ' + esc(l.flags[k](f))).join('\n');
  html += `\n\n<b>➡️ ${l.next}</b>\n${esc(l.nextTxt(f.next))}`;
  if (caution(f)) html += `\n<i>${esc(l.painNote)}</i>`;
  return { html, text: coachText, source, user: a.user, ride: a.ride };
}

// called when a ride ends (and by "send again")
async function afterRide(rideId, { force = false } = {}) {
  if (!enabled()) return { ok: false, error: 'AI coach is not set up' };
  const r = await db.one('SELECT r.id, r.moving_s, u.tg_chat_id, u.coach_on FROM rides r JOIN users u ON u.id=r.user_id WHERE r.id=?', [rideId]);
  if (!r) return { ok: false, error: 'Ride not found' };
  if (!r.tg_chat_id) return { ok: false, error: 'Telegram is not connected' };
  if (!force && (!r.coach_on || r.moving_s < MIN_RIDE_S)) return { ok: false, skipped: true };
  const c = await compose(rideId);
  try {
    await send(r.tg_chat_id, c.html);
    await db.q('UPDATE rides SET coach_text=?, coach_status=? WHERE id=?', [c.text, 'sent (' + c.source + ')', rideId]);
    log(`ai coach: ride ${rideId} summary sent (${c.source})`);
    return { ok: true, source: c.source };
  } catch (e) {
    await db.q('UPDATE rides SET coach_text=?, coach_status=? WHERE id=?', [c.text, String(e.message).slice(0, 250), rideId]);
    throw e;
  }
}

// ---------------- live tips during a ride (every 10 min, shown on the rider's screen)
// Same idea as the ride summary: the numbers pick ONE thing (safety first), the LLM only words it, rules are the fallback.
const LIVE_SYSTEM = `You are NAME, a cheerful, kind and careful indoor-cycling coach for a family of hobby riders (all ages, not athletes).
The rider is ON THE BIKE right now; your words are shown on their screen for a few seconds. You get the facts of their last 10 minutes and their usual riding, as JSON.
Write 1-2 short sentences, at most 30 words in total, plain text, no markdown, no emoji, no greeting, no name.
Rules:
- If "praise" is set, start with a few words of it (in your own words).
- Then give the tip in "focus": exactly that one, keep its numbers, say it as a friendly, concrete instruction for the next minutes.
- If "safety" is not empty, health comes first: tell them to ease off, never suggest anything harder.
- Never "go all out", never "no pain no gain", never riding through pain. Do not invent numbers. No medical diagnoses.
- Write natural, complete sentences in your own words (capital letter, full stop) - do not just copy the JSON text.
Example (other numbers): Great rhythm so far! Shift to a slightly lighter gear and spin towards 88 rpm for the next ten minutes.
- Write in LANGUAGE.SV`;

const LIVE = {
  en: {
    ease: 'ease off until you can talk again, zone 2–3, for the next few minutes',
    drift: n => `your heart rate is creeping up at the same power – ease off about ${n} W and take a sip of water`,
    lowCadLoad: t => `less resistance and spin faster, around ${t} rpm – easier on the knees`,
    cadUp: (c, t) => `spin a little faster: from ${c} towards ${t} rpm with a slightly lighter gear`,
    cadDown: () => 'a touch more resistance and settle around 90 rpm for steadier power',
    smooth: () => 'keep the effort even – smooth, round pedal strokes instead of surges',
    roomUp: w => `you have room for a little more: try 3 minutes at about ${w} W, then easy again`,
    keepZ2: () => 'keep this steady, easy pace – relax your shoulders and grip',
    hold: (w, c) => `hold about ${w} W at ${c} rpm and keep breathing calmly`,
    relaxCtl: c => `the trainer sets the power – keep a smooth ${c} rpm and relax your upper body`,
    praiseMore: (w, u) => `${w} W is more than your usual ${u} W`,
    praiseCad: c => `great cadence at ${c} rpm`, praiseZ2: () => 'nice steady endurance pace', praiseGeneric: m => `${m} minutes done`,
  },
  sv: {
    ease: 'sänk tempot tills du kan prata igen, zon 2–3, de närmaste minuterna',
    drift: n => `pulsen kryper uppåt vid samma effekt – sänk ungefär ${n} W och drick lite vatten`,
    lowCadLoad: t => `lägre motstånd och trampa snabbare, runt ${t} rpm – skonsammare för knäna`,
    cadUp: (c, t) => `trampa lite snabbare: från ${c} mot ${t} rpm med lite lättare motstånd`,
    cadDown: () => 'lite mer motstånd och landa runt 90 rpm för jämnare effekt',
    smooth: () => 'håll ansträngningen jämn – mjuka, runda tramptag i stället för ryck',
    roomUp: w => `du har utrymme för lite mer: prova 3 minuter på ungefär ${w} W, sedan lugnt igen`,
    keepZ2: () => 'behåll det här jämna, lugna tempot – slappna av i axlar och grepp',
    hold: (w, c) => `håll ungefär ${w} W på ${c} rpm och andas lugnt`,
    relaxCtl: c => `trainern styr effekten – håll mjukt ${c} rpm och slappna av i överkroppen`,
    praiseMore: (w, u) => `${w} W är mer än dina vanliga ${u} W`,
    praiseCad: c => `fin kadens på ${c} rpm`, praiseZ2: () => 'skönt jämnt distanstempo', praiseGeneric: m => `${m} minuter avklarade`,
  },
};

async function liveTip(s) {
  const u = await db.one('SELECT id, name, ftp, max_hr, coach_lang, live_tips FROM users WHERE id=?', [s.user.id]);
  if (!u || u.live_tips === 0) return null;
  const rows = await db.q('SELECT t, power, hr, cadence FROM samples WHERE ride_id=? AND t > ? ORDER BY t', [s.rideId, Math.round(s.t) - 600]);
  const mov = rows.filter(r => (r.power || 0) > 0 || (r.cadence || 0) > 0);
  if (mov.length < 180) return null;   // need a few minutes of actual riding
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const P = mov.map(r => r.power || 0), C = mov.map(r => r.cadence).filter(x => x > 0), H = mov.map(r => r.hr).filter(x => x > 30);
  const w = { power: Math.round(avg(P)), cadence: median(C), hr: H.length ? Math.round(avg(H)) : null, hrMax: H.length ? Math.max(...H) : null };
  const sd = Math.sqrt(avg(P.map(x => (x - w.power) ** 2)) || 0); w.cv = w.power ? sd / w.power : 0;
  const zones = [0, 0, 0, 0, 0]; for (const h of H) { const f = h / u.max_hr; zones[f < 0.6 ? 0 : f < 0.7 ? 1 : f < 0.8 ? 2 : f < 0.9 ? 3 : 4]++; }
  const zs = i => H.length ? zones.slice(i[0], i[1]).reduce((x, y) => x + y, 0) / H.length : null;
  w.easyShare = zs([0, 2]); w.hardShare = zs([3, 5]);
  const half = Math.floor(mov.length / 2), a1 = mov.slice(0, half), a2 = mov.slice(half);
  const ratio = arr => { const p = avg(arr.map(r => r.power || 0)), h = avg(arr.map(r => r.hr).filter(x => x > 30)); return p > 30 && h ? h / p : null; };
  const r1 = ratio(a1), r2 = ratio(a2); w.drift = r1 && r2 ? r2 / r1 - 1 : null;
  const hist = await db.q(`SELECT moving_s, avg_power, avg_hr, avg_cadence FROM rides WHERE user_id=? AND id<>? AND ended_at IS NOT NULL AND moving_s >= 600
    AND started_at >= DATE_SUB(NOW(), INTERVAL 42 DAY) ORDER BY started_at DESC LIMIT 15`, [u.id, s.rideId]);
  const usual = { power: median(hist.map(x => x.avg_power)), hr: median(hist.map(x => x.avg_hr)), cadence: median(hist.map(x => x.avg_cadence)), minutes: median(hist.map(x => x.moving_s / 60)) };
  for (const k in usual) if (usual[k] != null) usual[k] = Math.round(usual[k]);
  const ftp = u.ftp || 200, ctl = s.mode === 'erg' || s.mode === 'hr', minutes = Math.round(s.movingS / 60);
  const l = LIVE[u.coach_lang] || LIVE.en, cad = w.cadence ? Math.round(w.cadence) : null;
  const target = Math.max(80, Math.min(92, usual.cadence && usual.cadence >= 80 ? usual.cadence : 85));
  // safety first
  const safety = [];
  if (w.hrMax && w.hrMax >= u.max_hr * 0.97) safety.push(`heart rate reached ${w.hrMax} bpm, close to the rider's max ${u.max_hr}`);
  if (w.hardShare != null && w.hardShare > 0.4) safety.push(`${Math.round(w.hardShare * 100)}% of the last 10 minutes in heart-rate zone 4-5`);
  if (cad && cad < 65 && w.power > ftp * 0.6) safety.push(`low cadence (${cad} rpm) against high resistance`);
  if (w.drift != null && w.drift > 0.08 && w.hr > u.max_hr * 0.75) safety.push(`heart rate rose ${Math.round(w.drift * 100)}% at the same power`);
  let focus;
  if (safety.length && cad && cad < 65 && w.power > ftp * 0.6) focus = l.lowCadLoad(target);
  else if (w.drift != null && w.drift > 0.08 && w.hr > u.max_hr * 0.75) focus = l.drift(Math.max(10, Math.round(w.power * 0.1 / 5) * 5));
  else if (safety.length) focus = l.ease;
  else if (cad && cad < 75) focus = l.cadUp(cad, target);
  else if (cad && cad > 100) focus = l.cadDown();
  else if (!ctl && w.cv > 0.35) focus = l.smooth();
  else if (!ctl && w.easyShare != null && w.easyShare > 0.85 && w.power < ftp * 0.55 && minutes < (usual.minutes || 60) * 0.8) focus = l.roomUp(Math.round(ftp * 0.75 / 5) * 5);
  else if (w.easyShare != null && w.easyShare >= 0.6) focus = l.keepZ2();
  else if (ctl) focus = l.relaxCtl(cad || target);
  else focus = l.hold(w.power, cad || target);
  let praise = null;
  if (!safety.length) {
    if (usual.power && w.power > usual.power * 1.05 && (!usual.hr || !w.hr || w.hr <= usual.hr + 3)) praise = l.praiseMore(w.power, usual.power);
    else if (cad && cad >= 80 && cad <= 95) praise = l.praiseCad(cad);
    else if (w.easyShare != null && w.easyShare >= 0.6) praise = l.praiseZ2();
    else praise = l.praiseGeneric(minutes);
  }
  const rule = ((praise ? praise[0].toUpperCase() + praise.slice(1) + '. ' : '') + focus[0].toUpperCase() + focus.slice(1) + '.').replace(/\.\.$/, '.');
  if (!ollamaUrl()) return { text: rule, source: 'rules' };
  const facts = { minutes_ridden: minutes, mode: s.mode, last_10_min: { avg_power_w: w.power, ftp_w: ftp, cadence_rpm: cad, avg_hr: w.hr, max_hr_seen: w.hrMax,
      easy_hr_share: w.easyShare != null ? Math.round(w.easyShare * 100) + '%' : null, hard_hr_share: w.hardShare != null ? Math.round(w.hardShare * 100) + '%' : null },
    usual_rides: usual, praise, focus, safety };
  const lang = u.coach_lang === 'sv' ? 'Swedish (simple, natural Swedish, address the rider as "du")' : 'English';
  try {
    const r = await fetch(ollamaUrl() + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(120000),
      body: JSON.stringify({ model: ollamaModel(), stream: false, keep_alive: '15m', options: { temperature: 0.4, num_ctx: 2048, num_predict: 120 },
        messages: [{ role: 'system', content: LIVE_SYSTEM.replace('NAME', coachName() === 'Coach' ? 'the coach' : coachName()).replace('LANGUAGE', lang).replace('SV', u.coach_lang === 'sv' ? SV_WORDS + ' Svenskt exempel (andra siffror): Skönt jämnt tempo! Byt till lite lättare motstånd och trampa mot 88 rpm de närmaste tio minuterna.' : '') },
          { role: 'user', content: JSON.stringify(facts) }] }) });
    if (!r.ok) throw new Error('Ollama ' + r.status);
    const j = await r.json();
    let text = String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/[*#_`"]/g, '').replace(/\s+/g, ' ').trim();
    if (text.length < 15 || text.length > 260) throw new Error('answer length ' + text.length);
    if (/all out|no pain|push through (the )?pain|ignore (the )?pain|kör slut på dig/i.test(text)) throw new Error('unsafe wording');
    if (safety.length && /(go harder|push harder|harder|more (power|resistance|effort|watts)|increase (the |your )?(power|resistance|effort|watts|intensity)|öka (effekten|motståndet|ansträngningen|tempot)|mer (effekt|motstånd)|hårdare)/i.test(text)) throw new Error('pushes despite a safety flag');
    const lazy = x => x && text.toLowerCase().includes(x.toLowerCase().slice(0, 40));
    if (lazy(focus) && (!praise || lazy(praise)) && !/[.!?]/.test(text.slice(0, -1))) throw new Error('copied the facts');
    text = text[0].toUpperCase() + text.slice(1); if (!/[.!?]$/.test(text)) text += '.';
    return { text, source: 'llm' };
  } catch (e) { log(`ai coach: live tip for ride ${s.rideId}: ${e.message} – rule-based`); return { text: rule, source: 'rules' }; }
}

function start(logger) {
  log = logger || log;
  if (enabled()) pollLoop();
}

module.exports = { liveTip, coachName, qaAnswer, trainingContext, ensureColumns, start, enabled, linkUrl, unlink, afterRide, compose, analyse, getBotName };
