// Route building: geocoding (Nominatim), cycling routes with elevation (BRouter), resampling + grade lookup.
const db = require('./db');

const STEP = 30;                       // metres between stored route points
const UA = 'bike-journey/0.1 (self-hosted indoor cycling app)';

const PRESETS = [
  {
    key: 'vatternrundan', name: 'Vätternrundan', profile: 'bike', trackFile: 'vatternrundan.json',
    description: 'The classic loop around lake Vättern via the depot towns: Motala – Gränna – Jönköping – Hjo – Karlsborg – Askersund – Motala.',
    stops: [['Motala', 58.5370, 15.0365], ['Ödeshög', 58.2283, 14.6529], ['Gränna', 58.0260, 14.4610],
            ['Jönköping', 57.7826, 14.1618], ['Fagerhult', 57.9980, 14.1192], ['Hjo', 58.3040, 14.2860], ['Karlsborg', 58.5340, 14.5070],
            ['Boviken', 58.6813, 14.6618], ['Askersund', 58.8800, 14.9030], ['Medevi', 58.6739, 14.9626], ['Motala', 58.5370, 15.0365]],
  },
  {
    key: 'kiruna-boden', name: 'Kiruna – Boden', profile: 'roads',
    description: 'Through the far north: from Kiruna via Gällivare down to Boden.',
    stops: [['Kiruna', 67.8558, 20.2253], ['Gällivare', 67.1339, 20.6528], ['Boden', 65.8252, 21.6886]],
  },
];

function hav(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Nominatim usage policy: max 1 request per second, cache results, no flood of auto-complete requests
const geoCache = new Map(); let geoLast = Promise.resolve(), geoAt = 0;
async function geocode(text) {
  const k = text.trim().toLowerCase(); if (!k) return [];
  const hit = geoCache.get(k); if (hit && Date.now() - hit.t < 7 * 864e5) return hit.v;
  const turn = geoLast.then(async () => { const wait = geoAt + 1100 - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait)); geoAt = Date.now(); });
  geoLast = turn.catch(() => {}); await turn;
  const v = await geocodeNow(text);
  geoCache.set(k, { t: Date.now(), v }); if (geoCache.size > 500) geoCache.delete(geoCache.keys().next().value);
  return v;
}
async function geocodeNow(text) {
  const u = 'https://nominatim.openstreetmap.org/search?format=json&limit=6&addressdetails=1&q=' + encodeURIComponent(text);
  const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'sv,en' } });
  if (!r.ok) throw new Error('Geocoding failed: ' + r.status);
  return (await r.json()).map(x => {
    const a = x.address || {};
    const town = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality || a.county || '';
    const street = a.road ? (a.road + (a.house_number ? ' ' + a.house_number : '')) : '';
    const first = x.name && x.name !== a.house_number ? x.name : street;
    const label = [first, town && town !== first ? town : '', !town && a.country ? a.country : ''].filter(Boolean).join(', ') || x.display_name.split(',').slice(0, 2).join(',');
    return { name: x.display_name, label, place: town || first || label, country: a.country || '', lat: +x.lat, lon: +x.lon };
  });
}

// Local BRouter (world data, ferry-free profiles bj-roads / bj-bike) with brouter.de as fallback.
const localUrl = () => (process.env.BROUTER_URL || '').replace(/\/+$/, '');   // e.g. http://127.0.0.1:17777 (admin page or .env)
const LOCAL_PROFILES = { roads: 'bj-roads', bike: 'bj-bike', fastbike: 'bj-bike', 'car-eco': 'bj-roads' };
const PUBLIC_PROFILES = { roads: 'car-eco', bike: 'fastbike', fastbike: 'fastbike', 'car-eco': 'car-eco' };
let localOk = null, localCheckedAt = 0;
async function localAvailable() {
  if (!localUrl()) return false;
  if (Date.now() - localCheckedAt < 60000 && localOk !== null) return localOk;
  localCheckedAt = Date.now();
  try { const r = await fetch(localUrl() + '/brouter/profile', { signal: AbortSignal.timeout(3000) }); localOk = true; } catch { localOk = false; }
  return localOk;
}
async function brouterRequest(base, prof, a, b) {
  const u = `${base}?lonlats=${a[1]},${a[0]}|${b[1]},${b[0]}&profile=${prof}&alternativeidx=0&format=geojson`;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 620000);
  try {
    const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    const txt = await r.text();
    if (!r.ok) throw new Error('Routing failed: ' + txt.slice(0, 200));
    const j = JSON.parse(txt);
    return j.features[0].geometry.coordinates.map(c => [c[1], c[0], c[2] ?? 0]);
  } finally { clearTimeout(t); }
}
// Local: 1) no ferries at all, 2) ferries allowed but very expensive (shortest crossings win).
async function brouterLeg(a, b, profile = 'roads') {
  if (await localAvailable()) {
    const prof = LOCAL_PROFILES[profile] || 'bj-roads';
    // the "-ferry" profiles make ferries very expensive: land routes win whenever they exist,
    // and islands (Gotland, …) still work with the shortest crossing - without a slow failed search first
    try { return await brouterRequest(localUrl() + '/brouter', prof + '-ferry', a, b); } catch {}
    try { return await brouterRequest(localUrl() + '/brouter', prof, a, b); } catch {}
    // very long routes can hit the local memory limit: try the public server as a last resort
  }
  return brouterRequest('https://brouter.de/brouter', PUBLIC_PROFILES[profile] || 'car-eco', a, b);
}

// great-circle interpolation, used to split long legs into routable chunks
function interp(a, b, f) {
  const r = Math.PI / 180, la1 = a[0] * r, lo1 = a[1] * r, la2 = b[0] * r, lo2 = b[1] * r;
  const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
  if (d === 0) return a;
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
  const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
  const z = A * Math.sin(la1) + B * Math.sin(la2);
  return [Math.atan2(z, Math.hypot(x, y)) / r, Math.atan2(y, x) / r];
}
const CHUNK = 180000;   // max straight-line metres per routing request

// Build an evenly spaced, elevation-smoothed point list from waypoints [[lat,lon], ...].
// Long legs are split; where no road exists (sea) a straight "ferry" segment is used.
async function buildRoute(waypoints, profile, progress = () => {}) {
  // densify (public server only - the local server can route a whole leg at once, which avoids sea points)
  // bike-friendly routing explores many small roads: split long legs so every request stays fast
  const local = await localAvailable();
  const chunk = profile === 'bike' || profile === 'fastbike' ? 150000 : local ? 400000 : CHUNK;
  const dense = [], isUser = [];
  for (let i = 0; i < waypoints.length; i++) {
    if (i > 0) {
      const a = waypoints[i - 1], b = waypoints[i], n = Math.ceil(hav(a, b) / chunk);
      for (let k = 1; k < n; k++) { dense.push(interp(a, b, k / n)); isUser.push(false); }
    }
    dense.push(waypoints[i]); isUser.push(true);
  }
  let raw = [], ferries = []; const wpIdx = [0];
  let i = 0, legsDone = 0;
  const legsTotal = dense.length - 1;
  while (i < dense.length - 1) {
    progress(`${legsDone}/${legsTotal}`);
    let leg = null, next = i + 1;
    try { leg = await brouterLeg(dense[i], dense[next], profile); }
    catch (e) {
      // intermediate point probably in the sea: try skipping it
      if (!isUser[next] && next + 1 < dense.length) {
        try { leg = await brouterLeg(dense[i], dense[next + 1], profile); next = next + 1; } catch {}
      }
    }
    if (!leg) {   // ferry: straight line at sea level
      const a = dense[i], b = dense[next], n = Math.max(2, Math.ceil(hav(a, b) / 500));
      leg = []; for (let k = 0; k <= n; k++) { const p = interp(a, b, k / n); leg.push([p[0], p[1], 0]); }
      ferries.push([raw.length ? raw.length - 1 : 0, null]);
    }
    const startIdx = raw.length ? raw.length - 1 : 0;
    raw = raw.concat(raw.length ? leg.slice(1) : leg);
    if (ferries.length && ferries[ferries.length - 1][1] === null) ferries[ferries.length - 1] = [startIdx, raw.length - 1];
    for (let k = i + 1; k <= next; k++) if (isUser[k]) wpIdx.push(raw.length - 1);
    legsDone += next - i; i = next;
  }
  progress(`${legsTotal}/${legsTotal}`);
  const cum = [0];
  for (let k = 1; k < raw.length; k++) cum.push(cum[k - 1] + hav(raw[k - 1], raw[k]));
  const total = cum[cum.length - 1];
  const step = Math.max(30, Math.ceil(total / 20000));     // keep at most ~20 000 points
  const pts = [];
  let j = 0;
  for (let d = 0; d <= total; d += step) {
    while (j < raw.length - 2 && cum[j + 1] < d) j++;
    const seg = cum[j + 1] - cum[j] || 1, f = Math.min(1, Math.max(0, (d - cum[j]) / seg));
    const a = raw[j], b = raw[j + 1] || a;
    pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
  }
  const W = Math.max(1, Math.round(90 / step)), ele = pts.map(p => p[2]);
  const sm = ele.map((_, k) => {
    let s = 0, n = 0;
    for (let q = Math.max(0, k - W); q <= Math.min(ele.length - 1, k + W); q++) { s += ele[q]; n++; }
    return s / n;
  });
  let ascent = 0;
  for (let k = 1; k < sm.length; k++) if (sm[k] > sm[k - 1]) ascent += sm[k] - sm[k - 1];
  const points = pts.map((p, k) => [+p[0].toFixed(5), +p[1].toFixed(5), +sm[k].toFixed(1)]);
  return { points, step, distance_m: total, ascent_m: ascent, wpDist: wpIdx.map(k => cum[k]), ferries: ferries.map(f => [Math.round(cum[f[0]]), Math.round(cum[f[1]])]) };
}

// Elevation for arbitrary points. EU-DEM 25 m (OpenTopoData, Europe) is far better than the 90 m global models
// (Romeleklint: EU-DEM 14.6 % vs 9.6 % smoothed DEM-90; Strava says 16 %). Outside Europe -> Open-Meteo (Copernicus 90 m).
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function openMeteo(chunk) {
  const u = `https://api.open-meteo.com/v1/elevation?latitude=${chunk.map(p => p[0].toFixed(5)).join(',')}&longitude=${chunk.map(p => p[1].toFixed(5)).join(',')}`;
  for (let a = 0; a < 25; a++) {   // free tier: per-minute limit counts every point -> wait and retry
    try { const r = await fetch(u); if (r.ok) return (await r.json()).elevation; await sleep(r.status === 429 ? 61000 : 3000); } catch { await sleep(3000); }
  }
  throw new Error('Elevation service unavailable – try again later');
}
async function euDem(chunk) {
  const u = 'https://api.opentopodata.org/v1/eudem25m?locations=' + chunk.map(p => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join('|');
  for (let a = 0; a < 6; a++) {
    try { const r = await fetch(u, { headers: { 'User-Agent': UA } }); if (r.ok) { const j = await r.json(); return j.results.map(x => x.elevation); } await sleep(r.status === 429 ? 5000 : 2000); }
    catch { await sleep(2000); }
  }
  return chunk.map(() => null);
}
async function elevations(latlons, onProgress = () => {}) {
  const out = []; let eu = 0;
  for (let i = 0; i < latlons.length; i += 100) {
    const chunk = latlons.slice(i, i + 100);
    let e = await euDem(chunk);
    await sleep(1100);   // public API: max 1 request per second
    const miss = e.map((v, k) => v == null || !isFinite(v) ? k : -1).filter(k => k >= 0);
    if (miss.length) { const f = await openMeteo(miss.map(k => chunk[k])); miss.forEach((k, n) => e[k] = f[n]); }
    eu += chunk.length - miss.length;
    out.push(...e);
    onProgress(Math.min(latlons.length, i + 100), latlons.length);
  }
  out.euShare = latlons.length ? eu / latlons.length : 0;
  return out;
}

// Smooth an elevation profile: light smoothing for 25 m data, heavier for 90 m data
function smoothEle(ele, step, euShare) {
  const W = Math.max(1, Math.round((euShare > 0.8 ? 60 : 250) / step));
  return ele.map((_, k) => { let s2 = 0, n = 0; for (let q = Math.max(0, k - W); q <= Math.min(ele.length - 1, k + W); q++) { s2 += ele[q]; n++; } return s2 / n; });
}

// Replace the elevation of an existing route with EU-DEM 25 m data (keeps geometry, stops and journeys)
async function reElevate(id, log = () => {}) {
  const r = await db.one('SELECT points, step, name FROM routes WHERE id=?', [id]);
  const P = JSON.parse(r.points);
  const el = await elevations(P.map(p => [p[0], p[1]]));
  const sm = smoothEle(el, r.step, el.euShare);
  let ascent = 0; for (let k = 1; k < sm.length; k++) if (sm[k] > sm[k - 1]) ascent += sm[k] - sm[k - 1];
  await db.q('UPDATE routes SET points=?, ascent_m=? WHERE id=?', [JSON.stringify(P.map((p, k) => [p[0], p[1], +sm[k].toFixed(1)])), ascent, id]);
  cache.delete(id);
  log(`route ${id} "${r.name}" re-elevated (${Math.round(el.euShare * 100)} % EU-DEM 25 m), ascent ${Math.round(ascent)} m`);
}

// Build a route from an existing track (GPX / official course): resample, add elevation, place stops.
async function buildFromTrack(track, stops = [], progress = () => {}) {
  const cum = [0];
  for (let k = 1; k < track.length; k++) cum.push(cum[k - 1] + hav(track[k - 1], track[k]));
  const total = cum[cum.length - 1];
  if (total < 500) throw new Error('The track is too short');
  const step = Math.max(30, Math.ceil(total / 20000));
  const pts = []; let j = 0;
  for (let d = 0; d <= total; d += step) {
    while (j < track.length - 2 && cum[j + 1] < d) j++;
    const seg = cum[j + 1] - cum[j] || 1, f = Math.min(1, Math.max(0, (d - cum[j]) / seg)), a = track[j], b = track[j + 1] || a;
    pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a.length > 2 && b.length > 2 ? a[2] + (b[2] - a[2]) * f : null]);
  }
  const hasEle = track.length > 1 && track.every(t => t.length > 2 && isFinite(t[2]));
  let ele;
  if (hasEle) {   // GPX with real elevation (Strava, Garmin, Komoot): much more accurate than the DEM
    ele = pts.map(p => p[2]);
  } else {
  progress('elevation');
  ele = await elevations(pts.map(p => [p[0], p[1]]), (a, b) => progress(`elevation ${a}/${b}`));
  }
  const sm = smoothEle(ele, step, hasEle ? 1 : ele.euShare);
  let ascent = 0; for (let k = 1; k < sm.length; k++) if (sm[k] > sm[k - 1]) ascent += sm[k] - sm[k - 1];
  // stops: nearest point along the track, searching forward so loops work
  let from = 0; const placed = [];
  for (const st of stops) {
    let best = -1, bd = Infinity;
    for (let i = from; i < pts.length; i++) { const d = hav([st.lat, st.lon], pts[i]); if (d < bd) { bd = d; best = i; } }
    if (best >= 0 && bd < 5000) { placed.push({ name: st.name, d: Math.round(best * step) }); from = best; }
  }
  return { points: pts.map((p, k) => [+p[0].toFixed(5), +p[1].toFixed(5), +sm[k].toFixed(1)]), step, distance_m: total, ascent_m: ascent, stops: placed };
}

async function saveTrackRoute(id, r, log = () => {}, name = '') {
  await db.q("UPDATE routes SET distance_m=?, ascent_m=?, points=?, stops=?, step=?, ferries='[]', status='ready', error=NULL WHERE id=?",
    [r.distance_m, r.ascent_m, JSON.stringify(r.points), JSON.stringify(r.stops), r.step, id]);
  cache.delete(id);
  log(`route ${id} ${name} ready from track: ${(r.distance_m / 1000).toFixed(1)} km`);
}

async function createTrackRoute({ name, description, track, stops, created_by, preset, start_name, end_name, log = () => {}, wait = false }) {
  const res = await db.q("INSERT INTO routes (name, description, created_by, preset, distance_m, ascent_m, start_name, end_name, points, stops, status, step, profile) VALUES (?,?,?,?,0,0,?,?,'[]','[]','building',30,'track')",
    [name, description || null, created_by || null, preset || null, start_name || null, end_name || null]);
  const id = res.insertId;
  const job = buildFromTrack(track, stops).then(r => saveTrackRoute(id, r, log, name))
    .catch(async e => { await db.q("UPDATE routes SET status='failed', error=? WHERE id=?", [String(e.message).slice(0, 500), id]); log(`route ${id} failed: ${e.message}`); });
  if (wait) await job;
  return id;
}

function parseGpx(text) {
  const pts = [];
  const re = /<(trkpt|rtept)\s+([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g; let m;
  while ((m = re.exec(text))) {
    const la = /lat\s*=\s*["']([-0-9.]+)["']/.exec(m[2]), lo = /lon\s*=\s*["']([-0-9.]+)["']/.exec(m[2]);
    const el = m[4] ? /<ele>\s*([-0-9.]+)\s*<\/ele>/.exec(m[4]) : null;
    if (la && lo) pts.push(el ? [+la[1], +lo[1], +el[1]] : [+la[1], +lo[1]]);
  }
  const name = (/<name>\s*(?:<!\[CDATA\[)?([^<\]]{1,120})/.exec(text) || [])[1];
  return { track: pts, name: name ? name.trim() : null };
}

// Creates the route row right away (status 'building') and builds it in the background.
async function createRoute({ name, description, waypoints, names, start_name, end_name, created_by, preset, profile, wait = false, log = () => {} }) {
  const res = await db.q(
    "INSERT INTO routes (name, description, created_by, preset, distance_m, ascent_m, start_name, end_name, points, stops, status, step, waypoints, profile) VALUES (?,?,?,?,0,0,?,?,'[]','[]','building',30,?,?)",
    [name, description || null, created_by || null, preset || null, start_name || null, end_name || null,
     JSON.stringify(waypoints.map((w, i) => ({ lat: w[0], lon: w[1], name: (names || [])[i] || null }))), profile || 'roads']);
  const id = res.insertId;
  const job = buildInto(id, { name, waypoints, names, profile, log });
  if (wait) await job;
  return id;
}

// (Re)build the geometry of an existing route row. Journeys keep their distance.
async function rebuildRoute(id, { waypoints, names, profile, log = () => {} }) {
  await db.q("UPDATE routes SET status='building', error=NULL, waypoints=?, profile=? WHERE id=?",
    [JSON.stringify(waypoints.map((w, i) => ({ lat: w[0], lon: w[1], name: (names || [])[i] || null }))), profile || 'roads', id]);
  cache.delete(id);
  const r = await db.one('SELECT name FROM routes WHERE id=?', [id]);
  return buildInto(id, { name: r.name, waypoints, names, profile, log });
}

function buildInto(id, { name, waypoints, names, profile, log }) {
  return (async () => {
    try {
      const r = await buildRoute(waypoints, profile, p => db.q('UPDATE routes SET error=? WHERE id=?', ['building ' + p, id]).catch(() => {}));
      const stops = (names || []).map((n, i) => ({ name: n, d: Math.round(r.wpDist[i] || 0) }));
      await db.q("UPDATE routes SET distance_m=?, ascent_m=?, points=?, stops=?, step=?, ferries=?, status='ready', error=NULL WHERE id=?",
        [r.distance_m, r.ascent_m, JSON.stringify(r.points), JSON.stringify(stops), r.step, JSON.stringify(r.ferries), id]);
      cache.delete(id);
      log(`route ${id} "${name}" ready: ${(r.distance_m / 1000).toFixed(0)} km, ${r.ferries.length} ferry legs`);
      reElevate(id, log).catch(e => log(`route ${id} re-elevate failed: ${e.message}`));   // swap BRouter's 90 m elevation for EU-DEM 25 m
    } catch (e) {
      await db.q("UPDATE routes SET status='failed', error=? WHERE id=?", [String(e.message).slice(0, 500), id]);
      log(`route ${id} failed: ${e.message}`);
    }
  })();
}

// routes that were being built when the app stopped: build them again from their saved waypoints
async function resumeBuilding(log) {
  for (const r of await db.q("SELECT id, name, waypoints, profile FROM routes WHERE status='building' AND waypoints IS NOT NULL")) {
    const w = typeof r.waypoints === 'string' ? JSON.parse(r.waypoints) : r.waypoints;
    log(`resuming build of route ${r.id} "${r.name}"`);
    rebuildRoute(r.id, { waypoints: w.map(x => [x.lat, x.lon]), names: w.map(x => x.name), profile: r.profile, log });
  }
}

async function ensurePresets(log) {
  await resumeBuilding(log);
  for (const p of PRESETS) {
    const ex = await db.one('SELECT id FROM routes WHERE preset=?', [p.key]);
    if (ex || await db.getSetting('deleted_preset:' + p.key)) continue;   // an admin deleted it: don't bring it back
    try {
      let t = null; try { if (p.trackFile) t = require('./presets/' + p.trackFile); } catch { t = null; }   // optional local file
      if (t) {
        const id = await createTrackRoute({ name: p.name, description: p.description, preset: p.key, track: t.track, stops: t.stops,
          start_name: t.stops[0].name, end_name: t.stops[t.stops.length - 1].name, log, wait: true });
        log(`preset route ${p.key} created from track (id ${id})`);
        continue;
      }
      const id = await createRoute({ wait: true, log,
        name: p.name, description: p.description, preset: p.key, profile: p.profile, names: p.stops.map(s => s[0]),
        waypoints: p.stops.map(s => [s[1], s[2]]), start_name: p.stops[0][0], end_name: p.stops[p.stops.length - 1][0],
      });
      log(`preset route ${p.key} created (id ${id})`);
    } catch (e) { log(`preset route ${p.key} failed: ${e.message}`); }
  }
}

// ---- runtime lookup on a loaded route
const cache = new Map();
async function load(routeId) {
  if (cache.has(routeId)) return cache.get(routeId);
  const r = await db.one('SELECT * FROM routes WHERE id=?', [routeId]);
  if (!r) return null;
  const stops = typeof r.stops === 'string' ? JSON.parse(r.stops) : (r.stops || []);
  const route = { id: r.id, name: r.name, distance_m: r.distance_m, ascent_m: r.ascent_m, points: JSON.parse(r.points), stops, step: r.step || 30,
    ferries: typeof r.ferries === 'string' ? JSON.parse(r.ferries) : (r.ferries || []) };
  if (r.status === 'ready') cache.set(routeId, route);
  return route;
}

function at(route, d) {
  const p = route.points, n = p.length;
  const x = Math.max(0, Math.min(d, route.distance_m)) / (route.step || STEP);
  const i = Math.min(n - 2, Math.floor(x)), f = Math.min(1, x - i);
  const a = p[i], b = p[i + 1] || a;
  return { lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, ele: a[2] + (b[2] - a[2]) * f };
}

function inFerry(route, d) { return (route.ferries || []).some(f => d >= f[0] && d <= f[1]); }
function grade(route, d) {
  if (inFerry(route, d)) return 0;
  const h = Math.max(45, (route.step || STEP) * 1.5);
  const a = at(route, d - h), b = at(route, d + h);
  const span = Math.min(d + h, route.distance_m) - Math.max(d - h, 0);
  if (span < 10) return 0;
  return Math.max(-20, Math.min(20, (b.ele - a.ele) / span * 100));
}

function bearing(route, d) {
  const a = at(route, d), b = at(route, d + 60), r = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

// next named stop ahead of distance d
function nextStop(route, d) {
  const s = (route.stops || []).find(x => x.d > d + 50);
  return s ? { name: s.name, km: (s.d - d) / 1000 } : null;
}

function resetLocal() { localOk = null; localCheckedAt = 0; }
module.exports = { resetLocal, localAvailable, reElevate, elevations, buildFromTrack, saveTrackRoute, createTrackRoute, parseGpx, rebuildRoute, nextStop, inFerry, geocode, createRoute, ensurePresets, load, at, grade, bearing, STEP, PRESETS };
