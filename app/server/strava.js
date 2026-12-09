// Strava: per-user OAuth + upload of rides as TCX (virtual rides on the trainer).
const db = require('./db');
const routes = require('./routes');

// read at use time: the admin page can change them
const cid = () => process.env.STRAVA_CLIENT_ID, secret = () => process.env.STRAVA_CLIENT_SECRET;
const enabled = () => !!(cid() && secret());

async function ensureColumns() {
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_athlete VARCHAR(64) NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_name VARCHAR(255) NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_access TEXT NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_refresh TEXT NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_expires BIGINT NULL');
  await db.q('ALTER TABLE users ADD COLUMN IF NOT EXISTS strava_auto TINYINT NOT NULL DEFAULT 1');
  await db.q('ALTER TABLE rides ADD COLUMN IF NOT EXISTS strava_id VARCHAR(64) NULL');
  await db.q('ALTER TABLE rides ADD COLUMN IF NOT EXISTS strava_status VARCHAR(255) NULL');
}

function authUrl(base, state) {
  const u = new URL('https://www.strava.com/oauth/authorize');
  u.search = new URLSearchParams({ client_id: cid(), redirect_uri: base + '/auth/strava/callback', response_type: 'code',
    approval_prompt: 'auto', scope: 'read,activity:write', state }).toString();
  return u.toString();
}

async function tokenRequest(params) {
  const r = await fetch('https://www.strava.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cid(), client_secret: secret(), ...params }) });
  const j = await r.json();
  if (!r.ok) throw new Error('Strava: ' + (j.message || r.status));
  return j;
}

async function connect(userId, code) {
  const t = await tokenRequest({ code, grant_type: 'authorization_code' });
  if (!String(t.scope || 'activity:write').includes('activity:write') && t.scope !== undefined) { /* scope echoed only sometimes */ }
  const name = t.athlete ? [t.athlete.firstname, t.athlete.lastname].filter(Boolean).join(' ') : null;
  await db.q('UPDATE users SET strava_athlete=?, strava_name=?, strava_access=?, strava_refresh=?, strava_expires=? WHERE id=?',
    [t.athlete ? String(t.athlete.id) : 'unknown', name, t.access_token, t.refresh_token, t.expires_at, userId]);
}

async function disconnect(userId) {
  const u = await db.one('SELECT strava_access FROM users WHERE id=?', [userId]);
  if (u && u.strava_access) fetch('https://www.strava.com/oauth/deauthorize', { method: 'POST', headers: { Authorization: 'Bearer ' + u.strava_access } }).catch(() => {});
  await db.q('UPDATE users SET strava_athlete=NULL, strava_name=NULL, strava_access=NULL, strava_refresh=NULL, strava_expires=NULL WHERE id=?', [userId]);
}

async function accessToken(userId) {
  const u = await db.one('SELECT strava_access, strava_refresh, strava_expires FROM users WHERE id=?', [userId]);
  if (!u || !u.strava_refresh) throw new Error('Strava is not connected');
  if (u.strava_expires && u.strava_expires * 1000 > Date.now() + 120000) return u.strava_access;
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: u.strava_refresh });
  await db.q('UPDATE users SET strava_access=?, strava_refresh=?, strava_expires=? WHERE id=?', [t.access_token, t.refresh_token, t.expires_at, userId]);
  return t.access_token;
}

const x = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

async function buildTcx(ride) {
  const samples = await db.q('SELECT t, power, hr, cadence, speed, dist FROM samples WHERE ride_id=? ORDER BY t', [ride.id]);
  if (!samples.length) throw new Error('This ride has no data');
  let route = null;
  if (ride.journey_id) { const j = await db.one('SELECT route_id FROM journeys WHERE id=?', [ride.journey_id]); if (j) route = await routes.load(j.route_id); }
  const t0 = new Date(ride.started_at).getTime(), d0 = samples[0].dist || 0;
  const pts = samples.map(s => {
    const time = new Date(t0 + s.t * 1000).toISOString();
    const pos = route ? routes.at(route, s.dist || 0) : null;
    return `<Trackpoint><Time>${time}</Time>${pos ? `<Position><LatitudeDegrees>${pos.lat.toFixed(6)}</LatitudeDegrees><LongitudeDegrees>${pos.lon.toFixed(6)}</LongitudeDegrees></Position><AltitudeMeters>${pos.ele.toFixed(1)}</AltitudeMeters>` : ''}` +
      `<DistanceMeters>${Math.max(0, (s.dist || 0) - d0).toFixed(1)}</DistanceMeters>${s.hr ? `<HeartRateBpm><Value>${s.hr}</Value></HeartRateBpm>` : ''}${s.cadence != null ? `<Cadence>${s.cadence}</Cadence>` : ''}` +
      `<Extensions><TPX xmlns="http://www.garmin.com/xmlschemas/ActivityExtension/v2"><Speed>${((s.speed || 0) / 3.6).toFixed(2)}</Speed><Watts>${s.power || 0}</Watts></TPX></Extensions></Trackpoint>`;
  }).join('');
  const start = new Date(t0).toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
<Activities><Activity Sport="Biking"><Id>${start}</Id><Lap StartTime="${start}"><TotalTimeSeconds>${samples[samples.length - 1].t}</TotalTimeSeconds>
<DistanceMeters>${(ride.distance_m || 0).toFixed(1)}</DistanceMeters><Calories>${Math.round((ride.energy_j || 0) / 1000)}</Calories>${ride.max_hr ? `<MaximumHeartRateBpm><Value>${ride.max_hr}</Value></MaximumHeartRateBpm>` : ''}
<Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod><Track>${pts}</Track></Lap>
<Creator xsi:type="Device_t" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><Name>Bike Journey</Name></Creator></Activity></Activities></TrainingCenterDatabase>`;
}

async function upload(rideId, log = () => {}) {
  const ride = await db.one('SELECT r.*, COALESCE(ro.name, r.route_name) route FROM rides r LEFT JOIN journeys j ON j.id=r.journey_id LEFT JOIN routes ro ON ro.id=j.route_id WHERE r.id=?', [rideId]);
  if (!ride) throw new Error('Ride not found');
  if (ride.strava_id) return { activity_id: ride.strava_id, already: true };
  const token = await accessToken(ride.user_id);
  const tcx = await buildTcx(ride);
  const name = ride.route ? `${ride.route} – Bike Journey` : 'Bike Journey – free ride';
  const desc = `Indoor ride on the Tacx Bushido${ride.route ? ' along ' + ride.route : ''}. ${Math.round((ride.energy_j || 0) / 1000)} kJ.`;
  const fd = new FormData();
  fd.append('file', new Blob([tcx], { type: 'application/xml' }), `bike-journey-${ride.id}.tcx`);
  fd.append('data_type', 'tcx'); fd.append('name', name); fd.append('description', desc);
  fd.append('trainer', '1'); fd.append('external_id', `bike-journey-${ride.id}`);
  const r = await fetch('https://www.strava.com/api/v3/uploads', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd });
  const j = await r.json();
  if (!r.ok) throw new Error('Strava upload: ' + (j.message || r.status) + (j.errors ? ' ' + JSON.stringify(j.errors) : ''));
  await db.q('UPDATE rides SET strava_status=? WHERE id=?', ['processing', ride.id]);
  // poll until Strava has processed the file
  for (let i = 0; i < 20; i++) {
    await new Promise(res => setTimeout(res, 3000));
    const s = await (await fetch('https://www.strava.com/api/v3/uploads/' + j.id, { headers: { Authorization: 'Bearer ' + token } })).json();
    if (s.error) { await db.q('UPDATE rides SET strava_status=? WHERE id=?', [String(s.error).slice(0, 250), ride.id]); throw new Error('Strava: ' + s.error); }
    if (s.activity_id) {
      await db.q('UPDATE rides SET strava_id=?, strava_status=? WHERE id=?', [String(s.activity_id), 'uploaded', ride.id]);
      fetch('https://www.strava.com/api/v3/activities/' + s.activity_id, { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sport_type: 'VirtualRide', trainer: true }) }).catch(() => {});
      log(`ride ${ride.id} uploaded to Strava as ${s.activity_id}`);
      return { activity_id: String(s.activity_id) };
    }
  }
  return { processing: true };
}

module.exports = { enabled, ensureColumns, authUrl, connect, disconnect, upload, buildTcx };
