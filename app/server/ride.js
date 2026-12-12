// Ride engine: talks to the Pi bridge, simulates the rider moving along the route, logs the ride.
const WebSocket = require('ws');
const db = require('./db');
const routes = require('./routes');

const TICK = 0.25;                 // s
const AUTO_END_S = 10 * 60;        // end ride after 10 min without power
const HR_ZONES = [0.6, 0.7, 0.8, 0.9];            // fraction of max HR -> zone boundaries (5 zones)
const PW_ZONES = [0.55, 0.75, 0.9, 1.05, 1.2, 1.5]; // fraction of FTP -> zone boundaries (7 zones)

// best average power over windows of 5, 8 and 20 minutes (samples are 1 per second)
async function computeEfforts(rideId) {
  const rows = await db.q('SELECT t, power FROM samples WHERE ride_id=? ORDER BY t', [rideId]);
  const n = rows.length ? rows[rows.length - 1].t + 1 : 0, p = new Float64Array(n);
  for (const r of rows) if (r.t < n) p[r.t] = r.power || 0;
  const best = w => { if (n < w) return null; let sum = 0, mx = 0; for (let i = 0; i < n; i++) { sum += p[i]; if (i >= w) sum -= p[i - w]; if (i >= w - 1) mx = Math.max(mx, sum / w); } return mx || null; };
  const e = { best_5m: best(300), best_8m: best(480), best_20m: best(1200) };
  await db.q('UPDATE rides SET best_5m=?, best_8m=?, best_20m=?, efforts_done=1 WHERE id=?', [e.best_5m, e.best_8m, e.best_20m, rideId]);
  return e;
}

// ---- covered sections of a journey: sorted, merged [from, to] pairs in metres
function mergeSegs(segs) {
  const a = segs.filter(x => x && x[1] - x[0] > 1).map(x => [+x[0], +x[1]]).sort((p, q) => p[0] - q[0]), out = [];
  for (const x of a) { const l = out[out.length - 1]; if (l && x[0] <= l[1] + 25) l[1] = Math.max(l[1], x[1]); else out.push(x); }
  return out;
}
const segLen = segs => segs.reduce((t, x) => t + (x[1] - x[0]), 0);
const parseSegs = v => { try { return typeof v === 'string' ? JSON.parse(v) : (v || []); } catch { return []; } };

function zoneOf(x, bounds) { let z = 0; while (z < bounds.length && x >= bounds[z]) z++; return z; }

// ---------------- bridge client (one WebSocket per bridge address, shared by the bikes on it)
class Bridge {
  constructor(url, log) {
    this.url = url; this.log = log; this.data = null; this.ws = null; this.connected = false; this.pending = new Map(); this.seq = 0;
    this.connect();
  }
  connect() {
    if (!this.url) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.on('open', () => { this.connected = true; this.log(`bridge connected (${this.url})`); if (this.onOpen) this.onOpen(); });
    ws.on('message', m => {
      try {
        const d = JSON.parse(m);
        if (d.reply && d.reply.req && this.pending.has(d.reply.req)) { this.pending.get(d.reply.req)(d.reply); this.pending.delete(d.reply.req); }
        else if (d.trainer) this.data = d;
      } catch {}
    });
    const retry = () => { if (this.ws !== ws || this.closed) return; this.connected = false; this.data = null; this.ws = null; setTimeout(() => this.connect(), 5000); };
    ws.on('close', retry);
    ws.on('error', () => { try { ws.close(); } catch {} });
  }
  close() { this.closed = true; try { this.ws && this.ws.close(); } catch {} }
  // live data of one bike on this bridge ("default" = the bridge's first bike / older bridges)
  bikeData(key) {
    const d = this.data; if (!d) return null;
    if (d.bikes) return d.bikes[key] || (key === 'default' ? d : null);
    return key === 'default' ? d : null;
  }
  send(cmd, key) { if (this.ws && this.connected) try { this.ws.send(JSON.stringify(key && key !== 'default' ? { ...cmd, bike: key } : cmd)); } catch {} }
  // request/response (scan, configure)
  request(cmd, timeoutMs = 30000) {
    return new Promise((res, rej) => {
      if (!this.ws || !this.connected) return rej(new Error('Bridge not connected'));
      const req = 'r' + (++this.seq); const t = setTimeout(() => { this.pending.delete(req); rej(new Error('Bridge did not answer')); }, timeoutMs);
      this.pending.set(req, r => { clearTimeout(t); r.error ? rej(new Error(r.error)) : res(r); });
      this.ws.send(JSON.stringify({ ...cmd, req }));
    });
  }
}

// ---------------- weather (Open-Meteo, no key)
async function weatherAt(lat, lon) {
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
            `&current=temperature_2m,wind_speed_10m,wind_direction_10m,weather_code&wind_speed_unit=ms`;
  const r = await fetch(u); if (!r.ok) throw new Error('weather ' + r.status);
  const c = (await r.json()).current;
  return { temp: c.temperature_2m, wind_ms: c.wind_speed_10m, wind_from: c.wind_direction_10m, code: c.weather_code, at: Date.now(), lat, lon };
}

const mapOf = u => { try { return Object.assign({ route: '#2bb3ff', done: '#3ccf7a', pitch: 30, zoom: 16.6, rider: 100 }, typeof u.map_colors === 'string' ? JSON.parse(u.map_colors) : (u.map_colors || {})); } catch { return null; } };

class RideEngine {
  // bikes: rows from the bikes table; getHr(topic): heart rate received over MQTT for a topic
  constructor({ log, getHr, onEnd, onEmit, sendToUser, makeTip }) {
    this.log = log; this.getHr = getHr || (() => null); this.onEnd = onEnd || (() => {});
    this.sendToUser = sendToUser || (() => {});
    this.makeTip = makeTip || null;   // coach tip every 10 min of riding (aicoach.liveTip)
    this.phone = new Map();      // user id -> latest sensor values sent by that rider's phone (Web Bluetooth)
    this.bridges = new Map();    // url -> Bridge
    this.bikes = [];             // [{ id, name, bridge_url, bridge_key, hr_topic, ... }]
    this.sessions = new Map();   // bike id -> session
    this.listeners = new Set();
    setInterval(() => this.tick().catch(e => this.log('tick error ' + e.stack)), TICK * 1000);
    setInterval(() => this.flushAll().catch(e => this.log('flush error ' + e.message)), 10000);
    setInterval(() => { for (const s of [...this.sessions.values()]) this.checkLead(s).catch(e => this.log('lead check ' + e.message)); }, 20000);
    setInterval(() => { for (const s of [...this.sessions.values()]) this.checkTip(s); }, 30000);
  }

  // ----- bikes & bridges
  setBikes(rows) {
    this.bikes = rows.map(r => ({ ...r, bridge_key: r.bridge_key || 'default' }));
    const urls = new Set(this.bikes.map(b => b.bridge_url).filter(Boolean));
    for (const [u, br] of this.bridges) if (!urls.has(u)) { br.close(); this.bridges.delete(u); }
    for (const u of urls) if (!this.bridges.has(u)) {
      const br = new Bridge(u, this.log); br.onOpen = () => this.pushConfig(u).catch(() => {}); this.bridges.set(u, br);
    }
    for (const u of urls) this.pushConfig(u).catch(() => {});
  }
  // tell a bridge which trainer / heart-rate device belongs to which of its bikes (saved by the bridge)
  async pushConfig(url) {
    const br = this.bridges.get(url); if (!br || !br.connected) return;
    const bikes = this.bikes.filter(b => b.bridge_url === url && b.bridge_key !== 'default-legacy');
    if (!bikes.length || bikes.every(b => b.bridge_key === 'default' && !b.ant_fe && !b.ant_hr && !b.ble_trainer && !b.ble_hr && !b.cadence)) return;   // nothing assigned: leave the bridge as it is
    await br.request({ cmd: 'configure', bikes: bikes.map(b => ({ id: b.bridge_key, fe: b.ant_fe || 0, hr: b.ant_hr || 0,
      ble_trainer: b.ble_trainer || (bikes.length > 1 ? 'off' : 'auto'), ble_hr: b.ble_hr || (bikes.length > 1 ? 'off' : 'auto'), cad: b.cadence || null })) }, 10000);
  }
  bikeById(id) {
    if (+id < 0) { const s = this.sessions.get(+id); return s ? s.bike : null; }   // a phone "bike" exists while its ride runs
    return this.bikes.find(b => b.id === +id) || null;
  }
  // ---- the rider's phone as the bridge: Bluetooth sensors in the browser send their values over the WebSocket
  phoneBike(user) { return { id: -user.id, name: '📱 ' + (user.name || 'Phone').split(' ')[0] + "'s phone", phone: true, uid: user.id, bridge_url: null }; }
  phoneIn(uid, m) {
    const num = (v, lo, hi) => (v == null || !isFinite(+v) || +v < lo || +v > hi) ? null : +v;
    this.phone.set(uid, { t: Date.now(), power: num(m.power, 0, 3000), cadence: num(m.cadence, 0, 250), hr: num(m.hr, 25, 250), speed: num(m.speed, 0, 120),
      trainer: !!m.trainer, control: !!m.control, devices: Array.isArray(m.devices) ? m.devices.slice(0, 6).map(x => String(x).slice(0, 60)) : [] });
  }
  phoneData(uid) {
    const p = this.phone.get(uid); if (!p || Date.now() - p.t > 4000) return null;
    return { trainer: { connected: p.trainer, power: p.power, cadence: p.cadence, speed_kmh: p.speed },
      hr: { connected: p.hr != null, bpm: p.hr }, cadence: { connected: p.cadence != null && !p.trainer, rpm: p.cadence }, control: p.control, devices: p.devices };
  }
  bridgeOf(bike) { return bike && !bike.phone && this.bridges.get(bike.bridge_url); }
  dataOf(bike) { if (bike && bike.phone) return this.phoneData(bike.uid); const br = this.bridgeOf(bike); return br ? br.bikeData(bike.bridge_key) : null; }
  send(bike, cmd) {
    if (bike && bike.phone) return this.sendToUser(bike.uid, { type: 'control', ...cmd });   // the phone drives an FTMS trainer
    const br = this.bridgeOf(bike); if (br) br.send(cmd, bike.bridge_key);
  }
  sessionOf(user) { for (const s of this.sessions.values()) if (s.user.id === user.id) return s; return null; }
  // kept for older callers: "the" session = the first one
  get s() { return this.sessions.values().next().value || null; }

  bikeStatus(bike) {
    const d = this.dataOf(bike), br = this.bridgeOf(bike), s = this.sessions.get(bike.id);
    return { id: bike.id, name: bike.name, bridge: !!(br && br.connected), trainer: !!(d && d.trainer.connected), hr_ant: !!(d && d.hr.connected),
      hr_mqtt: bike.hr_topic ? this.getHr(bike.hr_topic) : null, trainer_device: d && d.trainer.device, hr_device: d && d.hr.device,
      cadence_sensor: bike.cadence ? !!(d && d.cadence && d.cadence.connected) : null, cadence_rpm: d && d.cadence ? d.cadence.rpm : null,
      rider: s ? { id: s.user.id, name: s.user.name } : null };
  }

  // ----- public API
  async start(user, { bikeId, journeyId, mode = 'sim', target = null, startM = null }) {
    const bike = bikeId === 'phone' ? this.phoneBike(user) : bikeId ? this.bikeById(bikeId) : (this.bikes.length === 1 ? this.bikes[0] : null);
    if (!bike) throw new Error(this.bikes.length ? 'Pick which bike you are on' : 'No bike is set up – add one on the admin page');
    const busy = this.sessions.get(bike.id);
    if (busy && busy.user.id !== user.id) throw new Error(`${busy.user.name} is riding ${bike.name} right now`);
    const mine = this.sessionOf(user); if (mine) await this.stop('restart', mine);
    let journey = null, route = null;
    if (journeyId) {
      journey = await db.one('SELECT * FROM journeys WHERE id=? AND user_id=?', [journeyId, user.id]);
      if (!journey) throw new Error('Journey not found');
      if (journey.status === 'completed') throw new Error('That journey is already completed');
      route = await routes.load(journey.route_id);
      if (!route || !route.points.length) throw new Error('The route is still being built – try again in a minute');
      journey.covered = mergeSegs(parseSegs(journey.covered));
    }
    const now = new Date();
    const res = await db.q('INSERT INTO rides (user_id, journey_id, mode, started_at, route_name, bike_id) VALUES (?,?,?,?,?,?)', [user.id, journey ? journey.id : null, mode, now, route ? route.name : null, bike.phone ? null : bike.id]);
    const s = {
      user, bike, journey, route, mode, target, rideId: res.insertId, startedAt: now,
      dist: 0, startDist: 0, segStart: 0, covered: journey ? journey.covered : [], rideDist: 0,
      v: 0, t: 0, movingS: 0, energy: 0, ascent: 0, lastEle: null, idleS: 0,
      sumP: 0, nP: 0, maxP: 0, sumHr: 0, nHr: 0, maxHr: 0, sumCad: 0, nCad: 0,
      hrZones: [0, 0, 0, 0, 0], pwZones: [0, 0, 0, 0, 0, 0, 0],
      samples: [], secAcc: 0, lastCmd: 0, lastGradeSent: null, ergTarget: target || 120, hrAdjustAt: 0,
      weather: null, weatherBusy: false, grade: 0, trainerGrade: 0, power: 0, hr: null, hrSrc: null, cadence: null,
      completed: false,
    };
    this.sessions.set(bike.id, s);
    if (route) {   // where to start: the chosen km, else where the rider left off
      const pos = startM != null ? +startM : (journey.position_m != null ? journey.position_m : journey.distance_m);
      const d = Math.max(0, Math.min(route.distance_m - 10, isFinite(pos) ? pos : 0));
      Object.assign(s, { dist: d, startDist: d, segStart: d });
      await db.q('UPDATE rides SET start_m=? WHERE id=?', [d, s.rideId]);
    }
    if (mode === 'erg') this.send(bike, { cmd: 'erg', watts: s.ergTarget });
    this.send(bike, { cmd: 'user', weight_kg: user.weight_kg, bike_kg: 9 });
    this.log(`ride ${res.insertId} started by ${user.username} on ${bike.name} (${mode}, journey ${journey ? journey.id : '-'})`);
    this.emit();
    return this.snapshot(user.id);
  }

  setMode(user, mode, target) {
    const s = this.sessionOf(user); if (!s) throw new Error('You are not riding');
    s.mode = mode; s.target = target;
    if (mode === 'erg') { s.ergTarget = target || s.ergTarget; this.send(s.bike, { cmd: 'erg', watts: s.ergTarget }); }
    if (mode === 'hr') s.ergTarget = Math.max(60, s.power || 100);
    s.lastGradeSent = null;
    this.emit();
  }

  setHillFeel(user, v) { const s = this.sessionOf(user); if (s) { s.user.hill_feel = v; s.lastGradeSent = null; } }

  // skip to another point of the route (e.g. past a section already ridden)
  async jump(user, toM) {
    const s = this.sessionOf(user);
    if (!s) throw new Error('You are not riding');
    if (!s.route) throw new Error('Free rides have no route');
    s.covered = mergeSegs(s.covered.concat([[s.segStart, s.dist]]));
    const d = Math.max(0, Math.min(s.route.distance_m - 10, +toM));
    s.dist = d; s.segStart = d; s.lastEle = null; s.lastGradeSent = null;
    this.log(`ride ${s.rideId}: ${user.username} jumped to ${(d / 1000).toFixed(2)} km`);
    await this.flush(s); this.emit();
  }

  // scoreboard (distance): tell the rider when they take first place during this ride
  async checkLead(s) {
    const periods = [['last 7 days', 'r.started_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'], ['last 30 days', 'r.started_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)'], ['all time', '1=1']];
    // every overtake counts: the rider moves up a place (rank = 1 + riders ahead) and we name who was passed
    const ups = [];
    s.lead = s.lead || {};
    for (const [label, cond] of periods) {
      const rows = await db.q(`SELECT r.user_id, u.name, SUM(r.distance_m) d FROM rides r JOIN users u ON u.id=r.user_id WHERE ${cond} AND r.id<>? GROUP BY r.user_id, u.name`, [s.rideId]);
      const mine = +((rows.find(r => r.user_id === s.user.id) || {}).d || 0) + s.rideDist;
      const ahead = rows.filter(r => r.user_id !== s.user.id && +r.d > mine);
      const now = { rank: ahead.length + 1, ahead: new Set(ahead.map(r => r.user_id)) };
      const before = s.lead[label]; s.lead[label] = now;
      if (!before || typeof before !== 'object') continue;   // first check of the ride = starting point
      const passedRows = rows.filter(r => before.ahead.has(r.user_id) && !now.ahead.has(r.user_id) && +r.d > 0).sort((a, b) => b.d - a.d);
      if (now.rank < before.rank && passedRows.length) ups.push({ label, rank: now.rank, passed: passedRows[0].name });
    }
    if (!ups.length) return;
    const best = Math.min(...ups.map(u => u.rank)), top = ups.filter(u => u.rank === best);
    s.notice = { id: Date.now(), kind: 'lead', rank: best, periods: top.map(u => u.label), passed: top[0].passed };
    this.log(`ride ${s.rideId}: ${s.user.username} moved up to #${best} (${s.notice.periods.join(', ')}), passing ${s.notice.passed}`);
    this.emit();
  }

  // every 10 minutes of riding the coach looks at the last 10 minutes and gives one short tip (worded by the local LLM)
  checkTip(s) {
    if (!this.makeTip || s.tipBusy) return;
    if (s.nextTipAt == null) s.nextTipAt = Math.max(600, Math.ceil((s.movingS + 1) / 600) * 600);   // also after a restart: wait for the next full 10 min
    if (s.movingS < s.nextTipAt) return;
    s.nextTipAt += 600; s.tipBusy = true;
    this.makeTip(s).then(t => { if (t && t.text && this.sessions.get(s.bike.id) === s) { s.tip = { id: Date.now(), text: t.text }; this.log(`ride ${s.rideId}: coach tip (${t.source})`); this.emit(); } })
      .catch(e => this.log('coach tip ' + e.message)).finally(() => { s.tipBusy = false; });
  }

  coveredNow(s) { return mergeSegs(s.covered.concat([[s.segStart, s.dist]])); }

  async stop(reason = 'user', sess = null) {
    const s = sess; if (!s) return null;
    this.sessions.delete(s.bike.id);
    this.send(s.bike, { cmd: 'grade', value: 0 });
    await this.flush(s, true);
    this.log(`ride ${s.rideId} ended (${reason}): ${(s.rideDist / 1000).toFixed(2)} km, ${(s.energy / 1000).toFixed(0)} kJ`);
    if (s.rideDist < 50 && s.movingS < 30) {      // nothing happened - drop the empty ride
      await db.q('DELETE FROM samples WHERE ride_id=?', [s.rideId]);
      await db.q('DELETE FROM rides WHERE id=?', [s.rideId]);
    }
    try { await computeEfforts(s.rideId); } catch (e) { this.log('efforts ' + e.message); }
    this.emit();
    this.onEnd(s);
    return { rideId: s.rideId, distance_m: s.rideDist, energy_j: s.energy, completed: s.completed };
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) try { fn(this); } catch {} }

  sessionSnap(s) {
    const pos = s.route ? routes.at(s.route, s.dist) : null;
    return {
      user: { id: s.user.id, name: s.user.name, avatar: s.user.avatar, map: mapOf(s.user) }, bike: { id: s.bike.id, name: s.bike.name },
      notice: s.notice || null, tip: s.tip || null,
      ride_id: s.rideId, mode: s.mode, target: s.target,
      started_at: s.startedAt, moving_s: Math.round(s.movingS), ride_km: s.rideDist / 1000,
      power: s.power, hr: s.hr, hr_source: s.hrSrc, cadence: s.cadence, speed_kmh: s.v * 3.6,
      grade: s.grade, trainer_grade: s.trainerGrade, erg_target: (s.mode === 'erg' || s.mode === 'hr') ? Math.round(s.ergTarget) : null,
      energy_kj: s.energy / 1000, ascent_m: s.ascent,
      avg_power: s.nP ? s.sumP / s.nP : null,
      hr_zones: s.hrZones, power_zones: s.pwZones,
      journey: s.journey ? { id: s.journey.id, route_id: s.route.id, route_name: s.route.name,
        distance_m: s.dist, covered_m: segLen(this.coveredNow(s)), covered: this.coveredNow(s), covered_prev: s.covered, seg_start: s.segStart, total_m: s.route.distance_m, completed: s.completed } : null,
      pos, ele: pos ? pos.ele : null, ferry: s.route ? routes.inFerry(s.route, s.dist) : false, next_stop: s.route ? routes.nextStop(s.route, s.dist) : null,
      hr_zone_now: s.hr ? zoneOf(s.hr / s.user.max_hr, HR_ZONES) : null,
      weather: s.weather ? { temp: s.weather.temp, wind_ms: s.weather.wind_ms, wind_from: s.weather.wind_from, code: s.weather.code, headwind_ms: s.headwind || 0 } : null,
    };
  }

  // forUser: that rider's own session becomes "session" (else the first one) – older clients only know one
  snapshot(forUser = null, bikeId = null) {
    const sessions = [...this.sessions.values()].map(s => this.sessionSnap(s));
    const pick = (bikeId && sessions.find(x => x.bike.id === +bikeId)) || (forUser && sessions.find(x => x.user.id === forUser)) || sessions[0] || null;
    const bikes = this.bikes.map(b => this.bikeStatus(b));
    const myBike = pick ? bikes.find(b => b.id === pick.bike.id) : bikes[0];
    return {
      bikes, sessions, session: pick,
      bridge: myBike ? { connected: myBike.bridge, trainer: myBike.trainer, hr_ant: myBike.hr_ant } : { connected: false, trainer: false, hr_ant: false },
      ble_hr: myBike ? myBike.hr_mqtt : null,
    };
  }
  live(forUser) { return this.snapshot(forUser); }

  // ----- simulation
  async tick() {
    if (!this.sessions.size) { if (Math.random() < 0.25) this.emit(); return; }   // ~1 Hz idle updates
    for (const s of [...this.sessions.values()]) await this.tickOne(s);
    this.emit();
  }

  async tickOne(s) {
    const b = this.dataOf(s.bike);
    const tr = b && b.trainer.connected ? b.trainer : null;
    const p = tr && tr.power != null ? tr.power : 0;
    s.power = p;
    const cad = b && b.cadence && b.cadence.connected ? b.cadence.rpm : null;   // a cadence sensor wins over the trainer's estimate
    s.cadence = cad != null ? cad : (tr ? tr.cadence : null); s.cadSrc = cad != null ? 'sensor' : (tr ? 'trainer' : null);

    // heart rate: per-user preference; auto = ANT+/Bluetooth via the bridge first, then MQTT (e.g. ESPHome strap)
    const ant = b && b.hr.connected ? b.hr.bpm : null, ble = s.bike.hr_topic ? this.getHr(s.bike.hr_topic) : null;
    const pref = s.user.hr_source;
    if (pref === 'ant') { s.hr = ant; s.hrSrc = ant ? 'ant' : null; }
    else if (pref === 'ble') { s.hr = ble; s.hrSrc = ble ? 'ble' : null; }
    else { s.hr = ant || ble || null; s.hrSrc = ant ? 'ant' : (ble ? 'ble' : null); }
    if (s.bike.phone && s.hr != null) s.hrSrc = 'phone';
    // sensors the rider connected on their phone win (their own strap / cadence sensor on any bike)
    const ph = s.bike.phone ? null : this.phoneData(s.user.id);
    if (ph && ph.hr.connected) { s.hr = ph.hr.bpm; s.hrSrc = 'phone'; }
    if (ph && ph.cadence.connected) { s.cadence = ph.cadence.rpm; s.cadSrc = 'phone'; }

    // physics
    const m = s.user.weight_kg + 9, g = 9.81, crr = 0.004, cda = 0.32, rho = 1.2, eff = 0.97;
    s.grade = s.route ? routes.grade(s.route, s.dist) : 0;
    let headwind = 0;
    if (s.route && s.weather) {
      const brg = routes.bearing(s.route, s.dist);
      headwind = 0.6 * s.weather.wind_ms * Math.cos((s.weather.wind_from - brg) * Math.PI / 180);
    }
    s.headwind = headwind;
    const th = Math.atan(s.grade / 100), va = s.v + headwind;
    const fRes = m * g * (crr * Math.cos(th) + Math.sin(th)) + 0.5 * rho * cda * va * Math.abs(va);
    const fDrive = p * eff / Math.max(s.v, 1.0);
    s.v = Math.max(0, s.v + (fDrive - fRes) / (m + 1.5) * TICK);
    if (p === 0 && s.v < 0.3) s.v = 0;
    const dd = s.v * TICK;
    s.dist += dd; s.rideDist += dd;
    if (s.route) {
      const ele = routes.at(s.route, s.dist).ele;
      if (s.lastEle != null && ele > s.lastEle) s.ascent += ele - s.lastEle;
      s.lastEle = ele;
      if (s.dist >= s.route.distance_m) { s.dist = s.route.distance_m; s.v = 0; s.atFinish = true; }
      if (!s.completed && (s.route.distance_m - segLen(this.coveredNow(s)) < 100)) {
        s.completed = true;
        const cov = this.coveredNow(s);
        await db.q("UPDATE journeys SET status='completed', completed_at=NOW(), distance_m=?, covered=?, position_m=? WHERE id=?", [segLen(cov), JSON.stringify(cov), s.dist, s.journey.id]);
        this.log(`journey ${s.journey.id} completed by ${s.user.username}`);
        s.mode = 'free';
      }
    }
    s.t += TICK;
    if (p > 0 || s.v > 0.5) { s.movingS += TICK; s.idleS = 0; } else s.idleS += TICK;
    s.energy += p * TICK;

    // trainer control
    const now = Date.now();
    if (s.mode === 'sim' || s.mode === 'free') {
      const tg = s.mode === 'sim' ? +(Math.max(-5, s.grade) * s.user.hill_feel / 100).toFixed(1) : 0;
      s.trainerGrade = tg;
      if (s.lastGradeSent === null || Math.abs(tg - s.lastGradeSent) >= 0.2 || now - s.lastCmd > 5000) {
        this.send(s.bike, { cmd: 'grade', value: tg }); s.lastGradeSent = tg; s.lastCmd = now;
      }
    } else if (s.mode === 'hr' && s.hr && now > s.hrAdjustAt) {
      const targetHr = s.target || Math.round(s.user.max_hr * 0.65);
      const step = Math.max(-8, Math.min(8, (targetHr - s.hr) * 1.2));
      s.ergTarget = Math.max(50, Math.min(400, s.ergTarget + step));
      this.send(s.bike, { cmd: 'erg', watts: Math.round(s.ergTarget) }); s.hrAdjustAt = now + 5000;
    } else if (s.mode === 'erg' && now - s.lastCmd > 5000) {
      this.send(s.bike, { cmd: 'erg', watts: Math.round(s.ergTarget) }); s.lastCmd = now;
    }

    // weather refresh every 10 min or 15 km
    if (s.route && !s.weatherBusy) {
      const pos = routes.at(s.route, s.dist);
      const w = s.weather;
      const far = w && (Math.abs(w.lat - pos.lat) > 0.13 || Math.abs(w.lon - pos.lon) > 0.25);
      if (!w || far || now - w.at > 600000) {
        s.weatherBusy = true;
        weatherAt(pos.lat, pos.lon).then(x => { s.weather = x; }).catch(() => {}).finally(() => { s.weatherBusy = false; });
      }
    }

    // once per second: stats + sample
    s.secAcc += TICK;
    if (s.secAcc >= 1) {
      s.secAcc -= 1;
      if (p > 0) { s.sumP += p; s.nP++; s.maxP = Math.max(s.maxP, p);
        s.pwZones[zoneOf(p / s.user.ftp, PW_ZONES)]++; }
      if (s.hr) { s.sumHr += s.hr; s.nHr++; s.maxHr = Math.max(s.maxHr, s.hr);
        if (p > 0) s.hrZones[zoneOf(s.hr / s.user.max_hr, HR_ZONES)]++; }
      if (s.cadence) { s.sumCad += s.cadence; s.nCad++; }
      s.samples.push([s.rideId, Math.round(s.t), p, s.hr, s.cadence, +(s.v * 3.6).toFixed(2), +s.grade.toFixed(2), +s.dist.toFixed(1)]);
    }
    if (s.idleS > AUTO_END_S) await this.stop('idle', s);
    else if ((s.completed || s.atFinish) && s.idleS > 60) await this.stop(s.completed ? 'journey completed' : 'finish reached', s);
  }

  async flushAll() {
    for (const s of [...this.sessions.values()]) await this.flush(s);
    await this.saveActive();
  }
  async saveActive() {
    const keep = ['rideId', 'mode', 'target', 'dist', 'startDist', 'segStart', 'covered', 'atFinish', 'rideDist', 'v', 't', 'movingS', 'energy', 'ascent', 'lastEle', 'sumP', 'nP', 'maxP', 'sumHr', 'nHr', 'maxHr', 'sumCad', 'nCad', 'hrZones', 'pwZones', 'ergTarget', 'completed'];
    const list = [...this.sessions.values()].map(s => {
      const o = { userId: s.user.id, bikeId: s.bike.id, journeyId: s.journey ? s.journey.id : null, startedAt: s.startedAt, savedAt: Date.now() };
      for (const k of keep) o[k] = s[k];
      return o;
    });
    await db.setSetting('active_sessions', JSON.stringify(list));
  }

  async flush(s, final = false) {
    if (!s) return;
    if (s.samples.length) {
      const rows = s.samples.splice(0);
      await db.q('INSERT IGNORE INTO samples (ride_id,t,power,hr,cadence,speed,grade,dist) VALUES ?', [rows]);
    }
    await db.q(`UPDATE rides SET ended_at=?, moving_s=?, distance_m=?, energy_j=?, ascent_m=?, avg_power=?, max_power=?,
      avg_hr=?, max_hr=?, avg_cadence=?, hr_zones=?, power_zones=?, mode=? WHERE id=?`,
      [final ? new Date() : null, Math.round(s.movingS), s.rideDist, s.energy, s.ascent,
       s.nP ? s.sumP / s.nP : null, s.maxP || null, s.nHr ? s.sumHr / s.nHr : null, s.maxHr || null,
       s.nCad ? s.sumCad / s.nCad : null, JSON.stringify(s.hrZones), JSON.stringify(s.pwZones), s.mode, s.rideId]);
    if (s.journey) { const cov = this.coveredNow(s); await db.q('UPDATE journeys SET distance_m=?, covered=?, position_m=?, last_ride_at=NOW() WHERE id=?', [segLen(cov), JSON.stringify(cov), s.dist, s.journey.id]); }
    if (final) await this.saveActive();
  }

  // After a restart: continue rides that were running less than 10 minutes ago
  async resume() {
    let list = [];
    try { list = JSON.parse((await db.getSetting('active_sessions')) || '[]'); } catch {}
    try { const old = await db.getSetting('active_session'); if (old) { const o = JSON.parse(old); if (o && o.rideId) list.push(o); } await db.setSetting('active_session', ''); } catch {}
    for (const o of list) {
      try {
        const ride = await db.one('SELECT id FROM rides WHERE id=?', [o.rideId]);
        if (!ride || Date.now() - o.savedAt > 10 * 60000) continue;
        const user = await db.one('SELECT * FROM users WHERE id=?', [o.userId]); if (!user) continue;
        const bike = o.bikeId < 0 ? this.phoneBike(user) : (this.bikeById(o.bikeId) || this.bikes[0]); if (!bike || this.sessions.has(bike.id)) continue;
        if (typeof user.avatar === 'string') user.avatar = JSON.parse(user.avatar);
        const journey = o.journeyId ? await db.one('SELECT * FROM journeys WHERE id=?', [o.journeyId]) : null;
        const route = journey ? await routes.load(journey.route_id) : null;
        this.sessions.set(bike.id, Object.assign({ user, bike, journey, route, startedAt: new Date(o.startedAt), samples: [], secAcc: 0, lastCmd: 0, lastGradeSent: null, hrAdjustAt: 0,
          weather: null, weatherBusy: false, grade: 0, trainerGrade: 0, power: 0, hr: null, hrSrc: null, cadence: null, idleS: 0 }, o, { bike }));
        await db.q('UPDATE rides SET ended_at=NULL WHERE id=?', [o.rideId]);
        this.log(`ride ${o.rideId} resumed after restart (${user.username} on ${bike.name})`);
      } catch (e) { this.log('resume failed ' + e.message); }
    }
    await this.saveActive();
  }
}

module.exports = { Bridge, mergeSegs, segLen, parseSegs, computeEfforts, RideEngine, HR_ZONES, PW_ZONES };
