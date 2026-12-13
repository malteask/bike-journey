// Bike Journey server: Express API + OIDC login (Authentik) + WebSocket live feed.
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { Issuer, generators } = require('openid-client');
const { WebSocketServer } = require('ws');
const db = require('./db');
const routes = require('./routes');
const { RideEngine, computeEfforts, parseSegs } = require('./ride');
const { HA } = require('./ha');
const strava = require('./strava');
const aicoach = require('./aicoach');
const config = require('./config');
const { execFile } = require('child_process');

const env = (k, d) => process.env[k] ?? d;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const BASE = env('BASE_URL', 'http://localhost:8790');
const SECRET = env('SESSION_SECRET', 'dev-secret-change-me');
const TV_KEY = env('TV_KEY', 'tv');
const DEV_LOGIN = env('DEV_LOGIN', '') === '1';
// AUTH_MODE: 'oidc' (any OpenID Connect provider) or 'profiles' (pick/create a rider on a trusted LAN, optional APP_PIN)
const AUTH_MODE = env('AUTH_MODE', env('OIDC_ISSUER') ? 'oidc' : 'profiles');
const appPin = () => env('APP_PIN', '');
const ADMINS = env('ADMIN_USERS', '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const isAdmin = u => !!(u && (u.is_admin || ADMINS.includes(String(u.username).toLowerCase())));

const AVATAR_TYPES = ['human', 'duck', 'yeti', 'robot', 'penguin'];
const COLORS = ['#e53935', '#1e88e5', '#43a047', '#fdd835', '#8e24aa', '#fb8c00', '#00acc1', '#212121', '#ffffff', '#ec407a'];
const defaultAvatar = () => ({ type: 'human', jersey: COLORS[Math.floor(Math.random() * 6)], shorts: '#212121', helmet: '#ffffff', skin: '#f1c27d' });

const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const wsToken = uid => { const exp = Date.now() + 12 * 3600e3; return `${uid}.${exp}.${sign(uid + '.' + exp)}`; };
const checkWsToken = t => { const [u, e, s] = String(t || '').split('.'); return u && +e > Date.now() && sign(u + '.' + e) === s ? +u : null; };

const hex = (v, d) => /^#[0-9a-fA-F]{6}$/.test(String(v)) ? String(v) : d;
const MAP_DEFAULTS = { route: '#2bb3ff', done: '#3ccf7a', pitch: 30, zoom: 16.6, rider: 100 };
const mapPrefs = u => { let m = {}; try { m = typeof u.map_colors === 'string' ? JSON.parse(u.map_colors) : (u.map_colors || {}); } catch {} return Object.assign({}, MAP_DEFAULTS, m || {}); };
const SECRET_COLS = ['strava_access', 'strava_refresh', 'strava_expires', 'sub', 'tg_chat_id', 'tg_link_code', 'tg_link_exp'];
const publicUser = u => { const o = { ...u }; try { o.map_colors = mapPrefs(u); } catch { o.map_colors = mapPrefs({}); } for (const k of SECRET_COLS) delete o[k]; o.strava_connected = !!u.strava_refresh; o.telegram_connected = !!u.tg_chat_id; return o; };
const parseUser = u => u && ({ ...u, avatar: typeof u.avatar === 'string' ? JSON.parse(u.avatar) : (u.avatar || defaultAvatar()) });

async function main() {
  await db.init({ host: env('DB_HOST', '127.0.0.1'), port: +env('DB_PORT', 3306), user: env('DB_USER'), password: env('DB_PASSWORD'), database: env('DB_NAME', 'bike_journey') });
  await strava.ensureColumns();
  await aicoach.ensureColumns();
  await config.load();   // admin-page settings override .env
  log('database ready' + (strava.enabled() ? ' (Strava enabled)' : ''));
  aicoach.start(log);
  config.onChange(ch => { if (ch.includes('TELEGRAM_BOT_TOKEN')) aicoach.start(log); });

  const ha = new HA({ url: env('HA_URL'), token: env('HA_TOKEN'), hrEntity: env('HA_HR_ENTITY', ''), mqttUrl: env('MQTT_URL'), log });
  const userSockets = new Map();   // user id -> open WebSockets (to send trainer commands to a phone acting as the bridge)
  const engine = new RideEngine({
    log, getHr: topic => ha.getHr(topic),
    makeTip: s => aicoach.liveTip(s),
    sendToUser: (uid, msg) => { for (const w of userSockets.get(uid) || []) if (w.readyState === 1) w.send(JSON.stringify(msg)); },
    onEnd: async s => {
      try { const u = await db.one('SELECT strava_refresh, strava_auto FROM users WHERE id=?', [s.user.id]);
        if (strava.enabled() && u && u.strava_refresh && u.strava_auto && s.rideDist > 100) strava.upload(s.rideId, log).catch(e => log('strava auto upload ' + e.message));
      } catch (e) { log('strava ' + e.message); }
      try { const u = parseUser(await db.one('SELECT * FROM users WHERE id=?', [s.user.id])); await ha.publishUser(u); } catch (e) { log('ha publish ' + e.message); }
      aicoach.afterRide(s.rideId).catch(e => log(`ai coach: ride ${s.rideId}: ${e.message}`));
    },
  });
  // keep the Home Assistant scoreboard live: totals of everyone riding right now, every 30 s (rides are saved every 10 s)
  setInterval(() => { for (const s of engine.sessions.values()) ha.publishUser(s.user).catch(e => log('ha publish ' + e.message)); }, 30000);
  // bikes: the first start creates "Bike 1" from BRIDGE_URL / HR_MQTT_TOPIC (older single-bike setups)
  async function loadBikes() {
    let rows = await db.q('SELECT * FROM bikes ORDER BY sort, id');
    if (!rows.length) {
      await db.q('INSERT INTO bikes (name, bridge_url, bridge_key, hr_topic) VALUES (?,?,?,?)', ['Bike 1', env('BRIDGE_URL', 'ws://127.0.0.1:8765'), 'default', env('HR_MQTT_TOPIC') || null]);
      rows = await db.q('SELECT * FROM bikes ORDER BY sort, id');
    }
    engine.setBikes(rows); ha.setHrTopics(rows.map(b => b.hr_topic));
    return rows;
  }
  await loadBikes();
  routes.ensurePresets(log);
  await engine.resume();
  config.onChange(changed => {
    if (changed.includes('MQTT_URL')) ha.connectMqtt(env('MQTT_URL'));
    if (changed.includes('BROUTER_URL')) routes.resetLocal();
    if (changed.length) log('settings changed: ' + changed.join(', '));
  });
  engine.subscribe(e => ha.publishLive(e));
  routes.ensurePresets(log);

  let oidc = null;
  async function getOidc() {
    if (oidc) return oidc;
    const issuer = await Issuer.discover(env('OIDC_ISSUER'));
    oidc = new issuer.Client({ client_id: env('OIDC_CLIENT_ID'), client_secret: env('OIDC_CLIENT_SECRET'), redirect_uris: [BASE + '/auth/callback'], response_types: ['code'] });
    return oidc;
  }

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/routes/gpx', express.text({ type: '*/*', limit: '15mb' }));
  app.use(cookieSession({ name: 'bj', keys: [SECRET], maxAge: 30 * 24 * 3600e3, sameSite: 'lax', httpOnly: true }));

  const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => { log('api error', req.path, e.message); res.status(400).json({ error: e.message }); });
  // ---------- auth
  app.get('/auth/login', async (req, res, next) => {
    try {
      if (DEV_LOGIN) return res.redirect('/auth/dev');
      if (AUTH_MODE !== 'oidc') { req.session.uid = null; return res.redirect('/'); }   // profiles mode: back to the rider picker
      const c = await getOidc();
      const verifier = generators.codeVerifier(), state = generators.state();
      req.session.oidc = { verifier, state };
      const extra = req.query.switch ? { prompt: 'login' } : {};   // another rider on this device: don't reuse the provider's session
      res.redirect(c.authorizationUrl({ scope: 'openid profile email', code_challenge: generators.codeChallenge(verifier), code_challenge_method: 'S256', state, ...extra }));
    } catch (e) { next(e); }
  });
  app.get('/auth/callback', async (req, res, next) => {
    try {
      const c = await getOidc();
      const o = req.session.oidc || {};
      const ts = await c.callback(BASE + '/auth/callback', c.callbackParams(req), { code_verifier: o.verifier, state: o.state });
      const cl = ts.claims();
      await loginUser(req, cl.sub, cl.preferred_username || cl.email || cl.sub, cl.name || cl.preferred_username || 'Rider', cl.email);
      delete req.session.oidc;
      res.redirect('/');
    } catch (e) { log('oidc callback error', e.message); res.status(400).send('Login failed: ' + e.message + ' <a href="/auth/login">Try again</a>'); }
  });
  if (DEV_LOGIN) app.get('/auth/dev', async (req, res) => {
    const n = req.query.u || 'tester';
    await loginUser(req, 'dev-' + n, n, n.charAt(0).toUpperCase() + n.slice(1), null); res.redirect('/');
  });
  // ---------- Strava
  app.get('/auth/strava', async (req, res) => {
    if (!req.session.uid) return res.redirect('/auth/login');
    if (!strava.enabled()) return res.status(400).send('Strava is not configured');
    const st = req.session.uid + '.' + Date.now(); req.session.strava_state = st + '.' + sign(st);
    res.redirect(strava.authUrl(BASE, req.session.strava_state));
  });
  app.get('/auth/strava/callback', async (req, res) => {
    try {
      if (!req.session.uid || req.query.state !== req.session.strava_state) throw new Error('state mismatch – try again');
      if (req.query.error) throw new Error(req.query.error);
      if (!String(req.query.scope || '').includes('activity:write')) throw new Error('please allow "Upload your activities" on the Strava page');
      await strava.connect(req.session.uid, req.query.code);
      delete req.session.strava_state;
      res.redirect('/#profile');
    } catch (e) { res.status(400).send(`Strava connection failed: ${String(e.message).replace(/[<>]/g, '')} <a href="/#profile">Back</a>`); }
  });
  // log out the current rider on this device (other remembered riders stay available)
  app.get('/auth/logout', (req, res) => {
    const uid = req.session.uid;
    req.session.accounts = (req.session.accounts || []).filter(a => a.u !== uid);
    req.session.uid = null; res.redirect('/');
  });
  app.get('/api/accounts', wrap(async (req, res) => res.json(await accountList(req))));
  app.post('/api/accounts/switch', wrap(async (req, res) => {
    const a = (req.session.accounts || []).find(x => x.u === +req.body.id);
    if (!a || Date.now() - a.t >= switchMaxMs()) return res.json({ login: true });   // too old: log in again
    req.session.uid = a.u; await db.q('UPDATE users SET last_seen=NOW() WHERE id=?', [a.u]);
    res.json({ ok: true });
  }));
  app.post('/api/accounts/forget', wrap(async (req, res) => {
    req.session.accounts = (req.session.accounts || []).filter(a => a.u !== +req.body.id);
    if (req.session.uid === +req.body.id) req.session.uid = null;
    res.json({ ok: true });
  }));

  // ---------- profiles mode (no identity provider): list riders, log in as one, create a new one
  app.get('/api/auth', (req, res) => res.json({ mode: AUTH_MODE, pin: !!appPin(), app_name: env('APP_NAME', 'Bike Journey'), base: BASE }));
  const pinOk = p => !appPin() || String(p || '') === appPin();
  app.get('/api/profiles', wrap(async (req, res) => {
    if (AUTH_MODE !== 'profiles') return res.status(404).json({ error: 'not available' });
    res.json((await db.q('SELECT id, name, avatar FROM users ORDER BY last_seen DESC, name')).map(u => ({ id: u.id, name: u.name, avatar: parseUser(u).avatar })));
  }));
  app.post('/api/profiles/login', wrap(async (req, res) => {
    if (AUTH_MODE !== 'profiles') return res.status(404).json({ error: 'not available' });
    if (!pinOk(req.body.pin)) return res.status(403).json({ error: 'Wrong PIN' });
    if (req.body.new_name) {
      const name = String(req.body.new_name).trim().slice(0, 60);
      if (name.length < 2) throw new Error('Type a name');
      await loginUser(req, 'profile:' + crypto.randomBytes(8).toString('hex'), name.toLowerCase().replace(/[^a-z0-9]+/g, '.'), name, null);
    } else {
      const u = await db.one('SELECT id FROM users WHERE id=?', [+req.body.id]); if (!u) throw new Error('Unknown rider');
      req.session.uid = u.id; rememberAccount(req, u.id); await db.q('UPDATE users SET last_seen=NOW() WHERE id=?', [u.id]);
    }
    res.json({ ok: true });
  }));

  async function loginUser(req, sub, username, name, email) {
    let u = await db.one('SELECT * FROM users WHERE sub=?', [sub]);
    if (!u) {
      const firstAdmin = AUTH_MODE === 'profiles' && !(await db.one('SELECT id FROM users WHERE is_admin=1 LIMIT 1'));
      const r = await db.q('INSERT INTO users (sub, username, name, email, avatar, is_admin) VALUES (?,?,?,?,?,?)', [sub, username, name, email, JSON.stringify(defaultAvatar()), firstAdmin ? 1 : 0]);
      u = await db.one('SELECT * FROM users WHERE id=?', [r.insertId]);
      log('new user', username);
      ha.publishUser(parseUser(u)).catch(() => {});
    } else {
      await db.q('UPDATE users SET username=?, name=?, email=?, last_seen=NOW() WHERE id=?', [username, name, email, u.id]);
    }
    req.session.uid = u.id;
    rememberAccount(req, u.id);
  }
  // ---- several riders on one device (shared tablet at the bike): the cookie remembers who logged in here and when
  const switchMaxMs = () => Math.max(1, +env('SWITCH_MAX_DAYS', 7)) * 86400e3;
  function rememberAccount(req, uid) {
    const acc = (req.session.accounts || []).filter(a => a.u !== uid);
    acc.unshift({ u: uid, t: Date.now() });
    req.session.accounts = acc.slice(0, 8);
  }
  async function accountList(req) {
    const acc = req.session.accounts || [];
    if (!acc.length) return [];
    const rows = await db.q('SELECT id, name, avatar FROM users WHERE id IN (?)', [acc.map(a => a.u)]);
    return acc.map(a => { const u = rows.find(r => r.id === a.u); return u && { id: u.id, name: u.name, avatar: parseUser(u).avatar,
      current: u.id === req.session.uid, ready: Date.now() - a.t < switchMaxMs() }; }).filter(Boolean);
  }

  const auth = async (req, res, next) => {
    if (!req.session.uid) return res.status(401).json({ error: 'login required' });
    const u = parseUser(await db.one('SELECT * FROM users WHERE id=?', [req.session.uid]));
    if (!u) { req.session.uid = null; return res.status(401).json({ error: 'login required' }); }
    if (!(req.session.accounts || []).some(a => a.u === u.id)) rememberAccount(req, u.id);   // sessions from before this feature
    req.user = u; next();
  };

  // ---------- API
  app.get('/api/me', auth, wrap(async (req, res) => res.json({ ...publicUser(req.user),
    fav_bike: ((await db.one('SELECT bike_id FROM rides WHERE user_id=? AND bike_id IS NOT NULL ORDER BY id DESC LIMIT 1', [req.user.id])) || {}).bike_id || null,   /* last bike = favourite */ auth_mode: AUTH_MODE, cast_enabled: !!castEnabled, cast_fav: userCast(req.user) || castDefault(), strava_enabled: strava.enabled(), coach_enabled: aicoach.enabled(), coach_name: aicoach.coachName(), is_admin: isAdmin(req.user), ws_token: wsToken(req.user.id), avatar_types: AVATAR_TYPES, colors: COLORS, tv_url: `${BASE}/tv?key=${TV_KEY}` })));
  app.put('/api/me', auth, wrap(async (req, res) => {
    const b = req.body, u = req.user;
    const av = b.avatar && AVATAR_TYPES.includes(b.avatar.type) ? JSON.stringify({
      type: b.avatar.type, jersey: String(b.avatar.jersey || '#e53935').slice(0, 9), shorts: String(b.avatar.shorts || '#212121').slice(0, 9),
      helmet: String(b.avatar.helmet || '#ffffff').slice(0, 9), skin: String(b.avatar.skin || '#f1c27d').slice(0, 9),
      bike: b.avatar.bike ? { frame: hex(b.avatar.bike.frame, '#111111'), accent: hex(b.avatar.bike.accent, '#d32f2f'), stripe: hex(b.avatar.bike.stripe, '#fafafa'),
        text: String(b.avatar.bike.text ?? 'LeBike').replace(/[<>]/g, '').slice(0, 14) } : (u.avatar.bike || undefined) }) : JSON.stringify(u.avatar);
    const num = (v, d, lo, hi) => { const n = +v; return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
    await db.q('UPDATE users SET avatar=?, weight_kg=?, ftp=?, max_hr=?, hr_source=?, hill_feel=? WHERE id=?', [av,
      num(b.weight_kg, u.weight_kg, 25, 200), num(b.ftp, u.ftp, 50, 600), num(b.max_hr, u.max_hr, 120, 230),
      ['auto', 'ant', 'ble'].includes(b.hr_source) ? b.hr_source : u.hr_source, num(b.hill_feel, u.hill_feel, 0, 100), u.id]);
    if (b.strava_auto !== undefined) await db.q('UPDATE users SET strava_auto=? WHERE id=?', [b.strava_auto ? 1 : 0, u.id]);
    if (b.coach_on !== undefined) await db.q('UPDATE users SET coach_on=? WHERE id=?', [b.coach_on ? 1 : 0, u.id]);
    if (b.live_tips !== undefined) await db.q('UPDATE users SET live_tips=? WHERE id=?', [b.live_tips ? 1 : 0, u.id]);
    if (['en', 'sv'].includes(b.coach_lang)) await db.q('UPDATE users SET coach_lang=? WHERE id=?', [b.coach_lang, u.id]);
    if (b.map_colors) {
      const m = b.map_colors, cur = publicUser(u).map_colors, n = (v, d, lo, hi) => isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : d;
      await db.q('UPDATE users SET map_colors=? WHERE id=?', [JSON.stringify({ route: hex(m.route, cur.route), done: hex(m.done, cur.done),
        pitch: n(m.pitch, cur.pitch, 0, 70), zoom: n(m.zoom, cur.zoom, 13, 18.5), rider: n(m.rider, cur.rider, 30, 150) }), u.id]);
    }
    res.json(publicUser(parseUser(await db.one('SELECT * FROM users WHERE id=?', [u.id]))));
  }));

  app.get('/api/geocode', auth, wrap(async (req, res) => res.json(await routes.geocode(String(req.query.q || '').slice(0, 200)))));

  app.get('/api/routes', auth, wrap(async (req, res) => {
    const rs = await db.q("SELECT r.id, r.name, r.description, r.distance_m, r.ascent_m, r.start_name, r.end_name, r.preset, r.created_at, r.status, r.error, r.created_by, u.name AS creator FROM routes r LEFT JOIN users u ON u.id=r.created_by WHERE r.status<>'failed' OR r.created_by=? ORDER BY r.preset IS NULL, r.name", [req.user.id]);
    const js = await db.q('SELECT j.id, j.route_id, j.user_id, j.distance_m, j.status, j.completed_at, j.last_ride_at, u.name, u.avatar FROM journeys j JOIN users u ON u.id=j.user_id');
    for (const r of rs) {
      r.riders = js.filter(j => j.route_id === r.id).map(j => ({ ...j, avatar: parseUser(j).avatar, mine: j.user_id === req.user.id }));
      const others = r.riders.filter(x => x.user_id !== req.user.id).length;
      r.can_delete = isAdmin(req.user) || (r.created_by === req.user.id && others === 0);
    }
    res.json(rs);
  }));
  app.get('/api/routes/:id', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT * FROM routes WHERE id=?', [+req.params.id]);
    if (!r) return res.status(404).json({ error: 'not found' });
    r.points = JSON.parse(r.points); r.stops = typeof r.stops === 'string' ? JSON.parse(r.stops) : (r.stops || []);
    r.ferries = typeof r.ferries === 'string' ? JSON.parse(r.ferries) : (r.ferries || []);
    if (r.status !== 'ready') { r.riders = []; return res.json(r); }
    const js = await db.q('SELECT j.id, j.user_id, j.distance_m, j.position_m, j.covered, j.status, j.completed_at, u.name, u.avatar FROM journeys j JOIN users u ON u.id=j.user_id WHERE j.route_id=?', [r.id]);
    const route = await routes.load(r.id);
    r.riders = js.map(j => ({ ...j, covered: parseSegs(j.covered), avatar: parseUser(j).avatar, mine: j.user_id === req.user.id, pos: routes.at(route, j.position_m ?? j.distance_m) }));
    res.json(r);
  }));
  app.post('/api/routes', auth, wrap(async (req, res) => {
    const wps = (req.body.waypoints || []).filter(w => isFinite(w.lat) && isFinite(w.lon));
    if (wps.length < 2) throw new Error('Pick at least a start and a destination');
    if (wps.length > 12) throw new Error('Too many stops (max 12)');
    const short = w => String(w.place || w.label || w.name).split(',')[0].trim();
    const name = String(req.body.name || `${short(wps[0])} – ${short(wps[wps.length - 1])}`).slice(0, 120);
    const id = await routes.createRoute({ name, description: req.body.description ? String(req.body.description).slice(0, 500) : null,
      profile: req.body.profile === 'roads' ? 'roads' : 'bike', names: wps.map(short),
      waypoints: wps.map(w => [+w.lat, +w.lon]), start_name: short(wps[0]), end_name: short(wps[wps.length - 1]), created_by: req.user.id, log });
    const ins = await db.q('INSERT IGNORE INTO journeys (user_id, route_id) VALUES (?,?)', [req.user.id, id]);
    res.json({ id, journey_id: ins.insertId });
  }));

  app.delete('/api/routes/:id', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT id, name, created_by, preset FROM routes WHERE id=?', [+req.params.id]);
    if (!r) return res.status(404).json({ error: 'not found' });
    const others = await db.one('SELECT COUNT(*) n FROM journeys WHERE route_id=? AND user_id<>?', [r.id, req.user.id]);
    if (!isAdmin(req.user) && !(r.created_by === req.user.id && others.n === 0))
      throw new Error(r.created_by === req.user.id ? 'Others have joined this route, so only an admin can remove it' : 'Only the creator or an admin can remove this route');
    if ([...engine.sessions.values()].some(x => x.route && x.route.id === r.id)) throw new Error('Someone is riding this route right now');
    await db.q('UPDATE rides r JOIN journeys j ON j.id=r.journey_id SET r.route_name=COALESCE(r.route_name, ?), r.journey_id=NULL WHERE j.route_id=?', [r.name, r.id]);
    await db.q('DELETE FROM journeys WHERE route_id=?', [r.id]);
    await db.q('DELETE FROM routes WHERE id=?', [r.id]);
    if (r.preset) await db.setSetting('deleted_preset:' + r.preset, new Date().toISOString());
    log(`route ${r.id} "${r.name}" deleted by ${req.user.username}`);
    res.json({ ok: true });
  }));
  app.post('/api/routes/gpx', auth, wrap(async (req, res) => {
    const { track, name } = routes.parseGpx(String(req.body || ''));
    if (track.length < 2) throw new Error('No track points found in that file');
    const nm = String(req.query.name || name || 'Imported route').slice(0, 120);
    const id = await routes.createTrackRoute({ name: nm, track, stops: [], created_by: req.user.id, log });
    const ins = await db.q('INSERT IGNORE INTO journeys (user_id, route_id) VALUES (?,?)', [req.user.id, id]);
    res.json({ id, journey_id: ins.insertId });
  }));
  app.get('/api/journeys', auth, wrap(async (req, res) => {
    res.json(await db.q(`SELECT j.*, r.name AS route_name, r.distance_m AS total_m, r.start_name, r.end_name, r.status AS route_status, r.error AS route_error,
      (SELECT COUNT(*) FROM journeys j2 WHERE j2.route_id=j.route_id) AS riders
      FROM journeys j JOIN routes r ON r.id=j.route_id WHERE j.user_id=? ORDER BY j.status='completed', j.last_ride_at DESC, j.started_at DESC`, [req.user.id]));
  }));
  app.get('/api/journeys/:id', auth, wrap(async (req, res) => {
    const j = await db.one('SELECT * FROM journeys WHERE id=? AND user_id=?', [+req.params.id, req.user.id]);
    if (!j) return res.status(404).json({ error: 'not found' });
    const r = await db.one('SELECT * FROM routes WHERE id=?', [j.route_id]);
    r.points = JSON.parse(r.points); r.stops = typeof r.stops === 'string' ? JSON.parse(r.stops) : (r.stops || []);
    r.ferries = typeof r.ferries === 'string' ? JSON.parse(r.ferries) : (r.ferries || []);
    if (r.status !== 'ready') return res.json({ journey: j, route: { ...r, riders: [] }, rides: [] });
    const route = await routes.load(r.id);
    const js = await db.q('SELECT j.user_id, j.distance_m, j.position_m, j.covered, j.status, j.completed_at, u.name, u.avatar FROM journeys j JOIN users u ON u.id=j.user_id WHERE j.route_id=?', [r.id]);
    r.riders = js.map(x => ({ ...x, covered: parseSegs(x.covered), avatar: parseUser(x).avatar, mine: x.user_id === req.user.id, pos: routes.at(route, x.position_m ?? x.distance_m) }));
    j.covered = parseSegs(j.covered);
    const rides = await db.q('SELECT id, started_at, moving_s, distance_m, energy_j, avg_power, max_power, avg_hr, ascent_m, start_m FROM rides WHERE journey_id=? ORDER BY started_at DESC', [j.id]);
    const othersN = r.riders.filter(x => !x.mine).length;
    r.can_delete = isAdmin(req.user) || (r.created_by === req.user.id && othersN === 0);
    res.json({ journey: j, route: r, rides });
  }));
  app.post('/api/journeys', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT id FROM routes WHERE id=?', [+req.body.route_id]);
    if (!r) throw new Error('Route not found');
    await db.q('INSERT IGNORE INTO journeys (user_id, route_id) VALUES (?,?)', [req.user.id, r.id]);
    res.json(await db.one('SELECT * FROM journeys WHERE user_id=? AND route_id=?', [req.user.id, r.id]));
  }));
  app.delete('/api/journeys/:id', auth, wrap(async (req, res) => {
    await db.q('DELETE FROM journeys WHERE id=? AND user_id=?', [+req.params.id, req.user.id]); res.json({ ok: true });
  }));
  app.post('/api/journeys/:id/restart', auth, wrap(async (req, res) => {
    await db.q("UPDATE journeys SET distance_m=0, position_m=0, covered=JSON_ARRAY(), status='active', completed_at=NULL, started_at=NOW() WHERE id=? AND user_id=?", [+req.params.id, req.user.id]); res.json({ ok: true });
  }));

  app.get('/api/live', auth, (req, res) => res.json(engine.live(req.user.id)));
  app.post('/api/ride/start', auth, wrap(async (req, res) => res.json(await engine.start(req.user, { bikeId: req.body.bike_id || null, journeyId: req.body.journey_id || null, mode: req.body.mode || 'sim', target: req.body.target || null,
    startM: req.body.start_m != null && req.body.start_m !== '' ? +req.body.start_m : null }))));
  app.post('/api/ride/jump', auth, wrap(async (req, res) => { await engine.jump(req.user, +req.body.to_m); res.json({ ok: true }); }));
  app.post('/api/ride/stop', auth, wrap(async (req, res) => {
    let s = engine.sessionOf(req.user);
    if (!s && req.body.bike_id && isAdmin(req.user)) s = engine.sessions.get(+req.body.bike_id);   // admins can stop someone else's ride
    if (!s) return res.json({ ok: true });
    res.json(await engine.stop(s.user.id === req.user.id ? 'user' : `stopped by ${req.user.username}`, s));
  }));
  app.post('/api/ride/mode', auth, wrap(async (req, res) => { engine.setMode(req.user, req.body.mode, req.body.target ? +req.body.target : null); res.json({ ok: true }); }));

  app.post('/api/ride/hillfeel', auth, wrap(async (req, res) => {
    const v = Math.max(0, Math.min(100, +req.body.value || 0));
    await db.q('UPDATE users SET hill_feel=? WHERE id=?', [v, req.user.id]);
    engine.setHillFeel(req.user, v);
    res.json({ ok: true });
  }));
  // FTP suggestion: 95 % of the best 20-minute power in the last 90 days (rougher: 90 % of best 8 min)
  app.get('/api/suggestions', auth, wrap(async (req, res) => {
    const id = req.user.id;
    for (const r of await db.q('SELECT id FROM rides WHERE user_id=? AND efforts_done=0 AND ended_at IS NOT NULL AND moving_s >= 300', [id])) await computeEfforts(r.id);
    const b20 = await db.one('SELECT best_20m v, started_at FROM rides WHERE user_id=? AND started_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) AND best_20m IS NOT NULL ORDER BY best_20m DESC LIMIT 1', [id]);
    const b8 = await db.one('SELECT best_8m v, started_at FROM rides WHERE user_id=? AND started_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) AND best_8m IS NOT NULL ORDER BY best_8m DESC LIMIT 1', [id]);
    const hr = await db.one('SELECT MAX(max_hr) v FROM rides WHERE user_id=? AND started_at >= DATE_SUB(NOW(), INTERVAL 180 DAY)', [id]);
    let ftp = null;
    if (b20 && b20.v) ftp = { value: Math.round(b20.v * 0.95), basis: `95 % of your best 20 minutes (${Math.round(b20.v)} W)`, date: b20.started_at, confidence: 'good' };
    else if (b8 && b8.v) ftp = { value: Math.round(b8.v * 0.9), basis: `90 % of your best 8 minutes (${Math.round(b8.v)} W) – ride 20+ minutes hard for a better estimate`, date: b8.started_at, confidence: 'rough' };
    const maxHr = hr && hr.v && hr.v > req.user.max_hr ? { value: hr.v, basis: 'the highest heart rate seen in your rides' } : null;
    res.json({ ftp: ftp && Math.abs(ftp.value - req.user.ftp) >= Math.max(5, req.user.ftp * 0.03) ? ftp : null, ftp_estimate: ftp, max_hr: maxHr, current_ftp: req.user.ftp });
  }));
  // ---------- Chromecast: show the TV view on a TV (manual button, never automatic).
  // Devices are discovered with `catt scan` (needs host networking for mDNS); each user's last choice is their favourite.
  const castDefault = () => env('CAST_DEVICE', '') ? { ip: env('CAST_DEVICE'), name: env('CAST_NAME', env('CAST_DEVICE')) } : null;
  const castTvUrl = bikeId => `${env('CAST_BASE_URL', BASE)}/tv?key=${encodeURIComponent(TV_KEY)}${bikeId ? '&bike=' + bikeId : ''}`;
  const AUDIO_ONLY = /(home mini|nest mini|nest audio|chromecast audio|cast group|home max|google home$|speaker|citation|soundbar)/i;
  let castEnabled = null, scanCache = { at: 0, list: [] };
  const run = (cmd, args, timeout) => new Promise((res, rej) => execFile(cmd, args, { timeout }, (e, out, err) => e ? rej(new Error(((err || '') + (e.message || '')).trim().split('\n').pop())) : res(out)));
  const catt = (dev, args) => run('catt', ['-d', dev, ...args], 45000);
  run('catt', ['--version'], 10000).then(() => { castEnabled = true; }).catch(() => { castEnabled = false; });
  async function castScan(force) {
    if (!force && Date.now() - scanCache.at < 60000) return scanCache.list;
    const out = await run('catt', ['scan'], 30000);
    const list = out.split('\n').map(l => l.match(/^(\S+) - (.+?) - (.+)$/)).filter(Boolean)
      .map(m => ({ ip: m[1], name: m[2].trim(), model: m[3].trim() }))
      .map(d => ({ ...d, video: !AUDIO_ONLY.test(d.model + ' ' + d.name) }));
    scanCache = { at: Date.now(), list };
    return list;
  }
  const userCast = u => { try { return typeof u.cast_device === 'string' ? JSON.parse(u.cast_device) : u.cast_device; } catch { return null; } };
  app.get('/api/cast/devices', auth, wrap(async (req, res) => {
    if (!castEnabled) throw new Error('Casting is not available on this server');
    res.json({ devices: await castScan(req.query.refresh === '1'), favourite: userCast(req.user) });
  }));
  app.post('/api/cast', auth, wrap(async (req, res) => {
    if (!castEnabled) throw new Error('Casting is not available on this server');
    const dev = req.body.device && req.body.device.ip ? { ip: String(req.body.device.ip).slice(0, 64), name: String(req.body.device.name || req.body.device.ip).slice(0, 120) }
      : userCast(req.user) || castDefault();
    if (!dev) throw new Error('Pick a device first');
    if (req.body.action === 'stop') await catt(dev.ip, ['stop']);
    else {
      const mine = engine.sessionOf(req.user);
      await catt(dev.ip, ['cast_site', castTvUrl(req.body.bike_id || (mine && mine.bike.id) || (engine.bikes.length > 1 ? engine.bikes[0].id : null))]);
      await db.q('UPDATE users SET cast_device=? WHERE id=?', [JSON.stringify(dev), req.user.id]);   // remember as favourite
    }
    log(`cast ${req.body.action === 'stop' ? 'stop' : 'start'} on ${dev.name} by ${req.user.username}`);
    res.json({ ok: true, device: dev });
  }));
  // ---------- admin
  const adminOnly = (req, res, next) => isAdmin(req.user) ? next() : res.status(403).json({ error: 'Admins only' });
  app.get('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
    res.json({ settings: config.describe(), auth_mode: AUTH_MODE, oidc: AUTH_MODE === 'oidc' ? env('OIDC_ISSUER') : null, base_url: BASE,
      status: { routing: env('BROUTER_URL') ? await routes.localAvailable() : null, mqtt: !!(ha.mq && ha.mq.connected), strava: strava.enabled(), cast: !!castEnabled } });
  }));
  app.put('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
    const changes = {};
    for (const [k, v] of Object.entries(req.body || {})) if (v !== '__keep__') changes[k] = v;
    const changed = await config.save(changes);
    log(`admin ${req.user.username} saved settings: ${changed.join(', ') || 'no changes'}`);
    res.json({ ok: true, changed });
  }));
  app.get('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    const rows = await db.q(`SELECT u.id, u.username, u.name, u.email, u.avatar, u.is_admin, u.last_seen, u.created_at, u.strava_athlete IS NOT NULL strava,
      (SELECT COUNT(*) FROM rides r WHERE r.user_id=u.id) rides, (SELECT COALESCE(SUM(distance_m),0) FROM rides r WHERE r.user_id=u.id) distance_m FROM users u ORDER BY u.name`);
    res.json(rows.map(u => ({ ...u, avatar: parseUser(u).avatar, admin: isAdmin(u), env_admin: ADMINS.includes(String(u.username).toLowerCase()) })));
  }));
  app.post('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
    if (AUTH_MODE !== 'profiles') throw new Error('Riders are created by logging in with your identity provider');
    const name = String(req.body.name || '').trim().slice(0, 60); if (name.length < 2) throw new Error('Type a name');
    const r = await db.q('INSERT INTO users (sub, username, name, avatar) VALUES (?,?,?,?)', ['profile:' + crypto.randomBytes(8).toString('hex'), name.toLowerCase().replace(/[^a-z0-9]+/g, '.'), name, JSON.stringify(defaultAvatar())]);
    res.json({ id: r.insertId });
  }));
  app.put('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = +req.params.id, b = req.body;
    if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 60); if (n.length < 2) throw new Error('Name too short'); await db.q('UPDATE users SET name=? WHERE id=?', [n, id]); }
    if (b.is_admin !== undefined) {
      if (id === req.user.id && !b.is_admin) throw new Error("You can't remove your own admin rights");
      await db.q('UPDATE users SET is_admin=? WHERE id=?', [b.is_admin ? 1 : 0, id]);
    }
    res.json({ ok: true });
  }));
  app.delete('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = +req.params.id;
    if (id === req.user.id) throw new Error("You can't delete yourself");
    if ([...engine.sessions.values()].some(x => x.user.id === id)) throw new Error('That rider is riding right now');
    await db.q('DELETE s FROM samples s JOIN rides r ON r.id=s.ride_id WHERE r.user_id=?', [id]);
    await db.q('DELETE FROM rides WHERE user_id=?', [id]);
    await db.q('DELETE FROM journeys WHERE user_id=?', [id]);
    await db.q('DELETE FROM users WHERE id=?', [id]);
    log(`admin ${req.user.username} deleted user ${id}`);
    res.json({ ok: true });
  }));
  // ---------- bikes (trainer + heart rate on a bridge)
  app.get('/api/bikes', auth, (req, res) => res.json(engine.bikes.map(b => engine.bikeStatus(b))));
  const bikeRow = async id => db.one('SELECT * FROM bikes WHERE id=?', [id]);
  const reloadBikes = async () => { await loadBikes(); engine.emit(); };
  app.get('/api/admin/bikes', auth, adminOnly, wrap(async (req, res) => {
    const rows = await db.q('SELECT * FROM bikes ORDER BY sort, id');
    res.json(rows.map(b => ({ ...b, status: engine.bikeStatus(engine.bikeById(b.id) || b) })));
  }));
  const cleanBike = (b, cur = {}) => ({
    name: String(b.name ?? cur.name ?? 'Bike').trim().slice(0, 80) || 'Bike',
    bridge_url: String(b.bridge_url ?? cur.bridge_url ?? '').trim().slice(0, 255) || null,
    ant_fe: b.ant_fe === undefined ? cur.ant_fe ?? null : (+b.ant_fe || null),
    ant_hr: b.ant_hr === undefined ? cur.ant_hr ?? null : (+b.ant_hr || null),
    ble_trainer: b.ble_trainer === undefined ? cur.ble_trainer ?? null : (String(b.ble_trainer || '').slice(0, 64) || null),
    ble_hr: b.ble_hr === undefined ? cur.ble_hr ?? null : (String(b.ble_hr || '').slice(0, 64) || null),
    hr_topic: b.hr_topic === undefined ? cur.hr_topic ?? null : (String(b.hr_topic || '').trim().slice(0, 255) || null),
    cadence: b.cadence === undefined ? cur.cadence ?? null : (/^(ant:(121|122):\d+|ble:[0-9A-Fa-f:-]{6,40})$/.test(String(b.cadence || '')) ? String(b.cadence) : null),
  });
  app.post('/api/admin/bikes', auth, adminOnly, wrap(async (req, res) => {
    const b = cleanBike(req.body || {});
    const n = (await db.one('SELECT COUNT(*) n FROM bikes')).n;
    const r = await db.q('INSERT INTO bikes (name, bridge_url, ant_fe, ant_hr, ble_trainer, ble_hr, hr_topic, cadence, sort) VALUES (?,?,?,?,?,?,?,?,?)',
      [b.name, b.bridge_url, b.ant_fe, b.ant_hr, b.ble_trainer, b.ble_hr, b.hr_topic, b.cadence, n]);
    await db.q("UPDATE bikes SET bridge_key=? WHERE id=?", ['bike' + r.insertId, r.insertId]);
    await reloadBikes(); log(`admin ${req.user.username} added bike ${b.name}`);
    res.json({ id: r.insertId });
  }));
  app.put('/api/admin/bikes/:id', auth, adminOnly, wrap(async (req, res) => {
    const cur = await bikeRow(+req.params.id); if (!cur) throw new Error('Unknown bike');
    const b = cleanBike(req.body || {}, cur);
    await db.q('UPDATE bikes SET name=?, bridge_url=?, ant_fe=?, ant_hr=?, ble_trainer=?, ble_hr=?, hr_topic=?, cadence=? WHERE id=?',
      [b.name, b.bridge_url, b.ant_fe, b.ant_hr, b.ble_trainer, b.ble_hr, b.hr_topic, b.cadence, cur.id]);
    await reloadBikes(); res.json({ ok: true });
  }));
  app.delete('/api/admin/bikes/:id', auth, adminOnly, wrap(async (req, res) => {
    const id = +req.params.id;
    if (engine.sessions.has(id)) throw new Error('Someone is riding that bike');
    if ((await db.one('SELECT COUNT(*) n FROM bikes')).n <= 1) throw new Error('Keep at least one bike');
    await db.q('DELETE FROM bikes WHERE id=?', [id]); await reloadBikes(); res.json({ ok: true });
  }));
  // scan for trainers and heart-rate devices on a bridge (pauses that bridge for ~15 s)
  app.post('/api/admin/bridge-scan', auth, adminOnly, wrap(async (req, res) => {
    const url = String(req.body.bridge_url || '').trim();
    if ([...engine.sessions.values()].some(x => x.bike.bridge_url === url)) throw new Error('Someone is riding on this bridge – scan when nobody rides');
    let br = engine.bridges.get(url), temp = null;
    if (!br) { temp = br = new (require('./ride').Bridge)(url, log); for (let i = 0; i < 25 && !br.connected; i++) await new Promise(r => setTimeout(r, 200)); }
    try { res.json(await br.request({ cmd: 'scan', seconds: 15 }, 45000)); }
    finally { if (temp) temp.close(); }
  }));
  app.post('/api/admin/test-bridge', auth, adminOnly, wrap(async (req, res) => {
    const url = String(req.body.url || '').replace(/^ws/, 'http').replace(/\/+$/, '') + '/health';
    try { const r = await fetch(url, { signal: AbortSignal.timeout(4000) }); const j = await r.json(); res.json({ ok: true, trainer: j.trainer.connected, hr: j.hr.connected }); }
    catch (e) { res.json({ ok: false, error: e.message }); }
  }));
  // AI coach: link the rider's own Telegram chat, unlink, send a ride's summary (again)
  app.post('/api/telegram/link', auth, wrap(async (req, res) => res.json({ url: await aicoach.linkUrl(req.user.id) })));
  app.delete('/api/telegram', auth, wrap(async (req, res) => { await aicoach.unlink(req.user.id); res.json({ ok: true }); }));
  app.post('/api/rides/:id/coach', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT id FROM rides WHERE id=? AND user_id=?', [+req.params.id, req.user.id]);
    if (!r) return res.status(404).json({ error: 'Ride not found' });
    res.json(await aicoach.afterRide(r.id, { force: true }));
  }));
  app.delete('/api/strava', auth, wrap(async (req, res) => { await strava.disconnect(req.user.id); res.json({ ok: true }); }));
  app.post('/api/rides/:id/strava', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT id, user_id FROM rides WHERE id=?', [+req.params.id]);
    if (!r || r.user_id !== req.user.id) throw new Error('Ride not found');
    res.json(await strava.upload(r.id, log));
  }));
  app.get('/api/stats/me', auth, wrap(async (req, res) => {
    const id = req.user.id;
    const totals = await db.one('SELECT COUNT(*) rides, COALESCE(SUM(distance_m),0) distance_m, COALESCE(SUM(energy_j),0) energy_j, COALESCE(SUM(moving_s),0) moving_s, COALESCE(SUM(ascent_m),0) ascent_m, MAX(max_power) max_power FROM rides WHERE user_id=?', [id]);
    const rides = await db.q(`SELECT r.*, COALESCE(ro.name, r.route_name) AS route_name FROM rides r LEFT JOIN journeys j ON j.id=r.journey_id LEFT JOIN routes ro ON ro.id=j.route_id
      WHERE r.user_id=? ORDER BY r.started_at DESC LIMIT 50`, [id]);
    const weeks = await db.q(`SELECT YEARWEEK(started_at, 3) wk, MIN(DATE(started_at)) day, SUM(distance_m) distance_m, SUM(energy_j) energy_j, SUM(moving_s) moving_s
      FROM rides WHERE user_id=? AND started_at >= DATE_SUB(NOW(), INTERVAL 12 WEEK) GROUP BY wk ORDER BY wk`, [id]);
    const hz = [0, 0, 0, 0, 0], pz = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rides) {
      const h = typeof r.hr_zones === 'string' ? JSON.parse(r.hr_zones) : r.hr_zones, p = typeof r.power_zones === 'string' ? JSON.parse(r.power_zones) : r.power_zones;
      (h || []).forEach((v, i) => hz[i] += v); (p || []).forEach((v, i) => pz[i] += v);
    }
    // max + median over every second ridden (histograms keep the result small); standing still (0) is left out
    const dist = async (expr, cond) => {
      const h = await db.q(`SELECT ${expr} v, COUNT(*) n FROM samples s JOIN rides r ON r.id=s.ride_id WHERE r.user_id=? AND ${cond} GROUP BY v ORDER BY v`, [id]);
      const tot = h.reduce((a, x) => a + x.n, 0); if (!tot) return { max: null, median: null };
      let acc = 0, med = null; for (const x of h) { acc += x.n; if (acc >= tot / 2) { med = +x.v; break; } }
      return { max: +h[h.length - 1].v, median: med };
    };
    const sensors = { power: await dist('s.power', 's.power > 0'), hr: await dist('s.hr', 's.hr > 30'), speed: await dist('ROUND(s.speed, 1)', 's.speed > 0.5'), cadence: await dist('s.cadence', 's.cadence > 0') };
    res.json({ totals, rides, weeks, hr_zones: hz, power_zones: pz, ftp: req.user.ftp, max_hr: req.user.max_hr, sensors });
  }));
  app.get('/api/rides/:id', auth, wrap(async (req, res) => {
    const r = await db.one('SELECT * FROM rides WHERE id=?', [+req.params.id]);
    if (!r) return res.status(404).json({ error: 'not found' });
    r.samples = await db.q('SELECT t, power, hr, cadence, speed, grade FROM samples WHERE ride_id=? ORDER BY t', [r.id]);
    res.json(r);
  }));
  app.get('/api/scoreboard', auth, wrap(async (req, res) => {
    const p = req.query.period;
    const where = p === 'week' ? 'AND r.started_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)' : p === 'month' ? 'AND r.started_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)' : '';
    const rows = await db.q(`SELECT u.id, u.name, u.avatar, COUNT(r.id) rides, COALESCE(SUM(r.distance_m),0) distance_m, COALESCE(SUM(r.energy_j),0) energy_j,
      COALESCE(SUM(r.moving_s),0) moving_s, COALESCE(SUM(r.ascent_m),0) ascent_m, MAX(r.max_power) max_power,
      (SELECT COUNT(*) FROM journeys j WHERE j.user_id=u.id AND j.status='completed') journeys_done
      FROM users u LEFT JOIN rides r ON r.user_id=u.id ${where} GROUP BY u.id ORDER BY distance_m DESC`);
    res.json(rows.map(r => ({ ...r, avatar: parseUser(r).avatar })));
  }));

  // ---------- map tiles through a local cache: every device asks this server, OpenStreetMap only sees one request per tile
  // (tile usage policy: cache, max 2 parallel downloads, a clear User-Agent). TILE_URL can point at another provider.
  const TILE_DIR = env('TILE_CACHE', path.join(__dirname, '../tilecache'));
  const TILE_URL = () => env('TILE_URL', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  const TILE_TTL = 30 * 864e5, tileWait = [], tileJobs = new Map(); let tileActive = 0;
  const tileSlot = () => new Promise(r => { if (tileActive < 2) { tileActive++; r(); } else tileWait.push(r); });
  const tileFree = () => { const n = tileWait.shift(); if (n) n(); else tileActive--; };
  const fsp = require('fs').promises;
  app.get('/tiles/:z/:x/:y.png', wrap(async (req, res) => {
    const z = +req.params.z, x = +req.params.x, y = +req.params.y;
    if (![z, x, y].every(Number.isInteger) || z < 0 || z > 19 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return res.status(404).end();
    const file = path.join(TILE_DIR, String(z), String(x), y + '.png');
    let st = null; try { st = await fsp.stat(file); } catch {}
    const send = () => res.set('Cache-Control', 'public, max-age=604800').type('png').sendFile(file);
    if (st && Date.now() - st.mtimeMs < TILE_TTL) return send();
    const key = `${z}/${x}/${y}`;
    let job = tileJobs.get(key);
    if (!job) {
      job = (async () => {
        await tileSlot();
        try {
          const r = await fetch(TILE_URL().replace('{z}', z).replace('{x}', x).replace('{y}', y), { headers: { 'User-Agent': 'BikeJourney/1.0 (self-hosted tile cache)' }, signal: AbortSignal.timeout(20000) });
          if (!r.ok) throw new Error('tile ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer());
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(file + '.tmp', buf); await fsp.rename(file + '.tmp', file);
        } finally { tileFree(); }
      })().finally(() => tileJobs.delete(key));
      tileJobs.set(key, job);
    }
    try { await job; return send(); }
    catch (e) { if (st) return send(); if (!/tile 404/.test(e.message)) log('tile ' + key + ': ' + e.message); return res.status(502).end(); }   // stale tile beats no tile
  }));

  // ---------- static
  app.use('/vendor/leaflet', express.static(path.join(__dirname, '../node_modules/leaflet/dist')));
  app.use('/vendor/maplibre', express.static(path.join(__dirname, '../node_modules/maplibre-gl/dist')));
  app.use('/vendor/chart', express.static(path.join(__dirname, '../node_modules/chart.js/dist')));
  // TV (Chromecast) endpoints: read-only, protected by the TV key instead of a login
  const tvAuth = (req, res, next) => req.query.key === TV_KEY ? next() : res.status(403).json({ error: 'forbidden' });
  app.get('/api/tv/route/:id', tvAuth, wrap(async (req, res) => {
    const r = await db.one('SELECT id, name, distance_m, points, step FROM routes WHERE id=?', [+req.params.id]);
    if (!r) return res.status(404).json({ error: 'not found' });
    r.points = JSON.parse(r.points);
    const route = await routes.load(r.id);
    const js = await db.q('SELECT j.user_id, j.distance_m, j.position_m, u.name, u.avatar FROM journeys j JOIN users u ON u.id=j.user_id WHERE j.route_id=?', [r.id]);
    r.riders = js.map(j => ({ ...j, avatar: parseUser(j).avatar, pos: routes.at(route, j.position_m ?? j.distance_m) }));
    res.json(r);
  }));
  app.get('/api/tv/scoreboard', tvAuth, wrap(async (req, res) => {
    const rows = await db.q(`SELECT u.name, u.avatar, COALESCE(SUM(r.distance_m),0) distance_m, COALESCE(SUM(r.energy_j),0) energy_j
      FROM users u LEFT JOIN rides r ON r.user_id=u.id AND r.started_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) GROUP BY u.id ORDER BY distance_m DESC LIMIT 8`);
    res.json(rows.map(r => ({ ...r, avatar: parseUser(r).avatar })));
  }));
  app.get('/tv', (req, res) => req.query.key === TV_KEY ? res.sendFile(path.join(__dirname, '../public/tv.html')) : res.status(403).send('Forbidden'));
  app.use(express.static(path.join(__dirname, '../public'), { setHeaders: res => res.setHeader('Cache-Control', 'no-cache') }));
  const BUILD = String(Date.now());
  app.get('/healthz', (req, res) => res.json({ ok: true, bridges: [...engine.bridges.values()].map(b => b.connected), build: BUILD }));
  app.use((err, req, res, next) => { log('error', err.message); res.status(500).send('Error: ' + err.message); });

  // ---------- WebSocket live feed (/ws?token=... or ?tv=KEY)
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const u = new URL(req.url, 'http://x');
    const uid = checkWsToken(u.searchParams.get('token'));
    const ok = uid || u.searchParams.get('tv') === TV_KEY;
    if (!ok) return ws.close(4001, 'unauthorized');
    const bikeId = u.searchParams.get('bike') || null;
    let last = 0;
    const off = engine.subscribe(e => {
      const n = Date.now(); if (n - last < 240) return; last = n;
      if (ws.readyState === 1) ws.send(JSON.stringify(e.snapshot(uid || null, bikeId)));
    });
    ws.send(JSON.stringify(engine.snapshot(uid || null, bikeId)));
    if (uid) {   // a rider's page: may send sensor values from the phone's Bluetooth
      if (!userSockets.has(uid)) userSockets.set(uid, new Set());
      userSockets.get(uid).add(ws);
      ws.on('message', raw => { try { const m = JSON.parse(raw); if (m && m.type === 'phone') engine.phoneIn(uid, m); } catch {} });
    }
    ws.on('close', () => { off(); if (uid && userSockets.has(uid)) userSockets.get(uid).delete(ws); });
  });
  const shutdown = async sig => { log(`${sig}: saving the active ride`); try { await engine.flushAll(); } catch (e) { log('flush on exit ' + e.message); } process.exit(0); };
  process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT'));
  const port = +env('PORT', 8790);
  server.listen(port, () => log(`listening on :${port} (${BASE})`));
}

main().catch(e => { console.error(e); process.exit(1); });
