// Home Assistant integration:
//  - BLE heart-rate strap value (sensor via HA websocket subscription)
//  - MQTT discovery sensors: per-user totals (scoreboard) + live ride sensors
const WebSocket = require('ws');
const mqtt = require('mqtt');
const db = require('./db');

class HA {
  constructor({ url, token, hrEntity, mqttUrl, hrTopic, log }) {
    this.url = url; this.token = token; this.hrEntity = hrEntity; this.log = log; this.hrTopic = hrTopic;
    this.bleHr = null; this.bleHrAt = 0;
    if (url && token) this.connectWs();
    this.connectMqtt(mqttUrl);
  }

  // (re)connect MQTT – called again when the admin page changes the broker or the heart-rate topic
  setHrTopics(topics) {   // one MQTT heart-rate topic per bike
    const next = new Set((topics || []).filter(Boolean)), old = this.hrTopics || new Set();
    this.hrTopics = next;
    if (this.mq && this.mq.connected) { for (const t of next) if (!old.has(t)) this.mq.subscribe(t); for (const t of old) if (!next.has(t)) this.mq.unsubscribe(t); }
  }
  getHr(topic) { const v = (this.hrVals || {})[topic]; return v && Date.now() - v.t < 5000 ? v.bpm : null; }
  connectMqtt(mqttUrl, hrTopic) {
    if (hrTopic !== undefined) this.hrTopic = hrTopic;
    if (this.mq) { try { this.mq.end(true); } catch {} this.mq = null; }
    if (!mqttUrl) return;
    this.mq = mqtt.connect(mqttUrl, { clientId: 'bike-journey-' + Math.random().toString(16).slice(2, 8), reconnectPeriod: 5000 });
    this.mq.on('message', (t, m) => {
      if (this.hrTopics && this.hrTopics.has(t)) { const v = parseFloat(m.toString()); if (isFinite(v) && v > 30) { this.hrVals = this.hrVals || {}; this.hrVals[t] = { bpm: Math.round(v), t: Date.now() }; } }
      if (t === this.hrTopic) this.setHr({ state: m.toString() });
    });
    this.mq.on('connect', () => { this.log('mqtt connected'); if (this.hrTopic) this.mq.subscribe(this.hrTopic); for (const t of (this.hrTopics || [])) this.mq.subscribe(t); this.announced = new Set(); this.publishAll().catch(e => this.log('mqtt publish ' + e.message)); });
    this.mq.on('error', e => this.log('mqtt error ' + e.message));
  }

  getBleHr() { return Date.now() - this.bleHrAt < 5000 ? this.bleHr : null; }

  connectWs() {
    const ws = new WebSocket(this.url.replace(/^http/, 'ws') + '/api/websocket');
    let id = 1;
    ws.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
      else if (m.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: id++, type: 'subscribe_trigger', trigger: { platform: 'state', entity_id: this.hrEntity } }));
        ws.send(JSON.stringify({ id: id++, type: 'get_states' }));
        this.log('HA websocket connected');
      } else if (m.type === 'event' && m.event && m.event.variables) {
        const st = m.event.variables.trigger.to_state; this.setHr(st);
      } else if (m.type === 'result' && Array.isArray(m.result)) {
        this.setHr(m.result.find(e => e.entity_id === this.hrEntity));
      }
    });
    ws.on('close', () => setTimeout(() => this.connectWs(), 10000));
    ws.on('error', e => { this.log('HA ws error ' + e.message); try { ws.close(); } catch {} });
  }
  setHr(st) {
    if (!st) return;
    const v = parseFloat(st.state);
    if (isFinite(v) && v > 30) { this.bleHr = Math.round(v); this.bleHrAt = Date.now(); }
  }

  // ---------- MQTT discovery
  pub(topic, payload, retain = true) { if (this.mq && this.mq.connected) this.mq.publish(topic, typeof payload === 'string' ? payload : JSON.stringify(payload), { retain }); }

  sensorCfg(uid, name, stateTopic, unit, devClass, stateClass, icon, device) {
    const c = { name, unique_id: uid, object_id: uid, state_topic: stateTopic, device };
    if (unit) c.unit_of_measurement = unit; if (devClass) c.device_class = devClass; if (stateClass) c.state_class = stateClass; if (icon) c.icon = icon;
    return c;
  }

  async publishUser(u) {
    if (!this.mq) return;
    const t = await db.one(`SELECT COALESCE(SUM(distance_m),0) d, COALESCE(SUM(energy_j),0) e, COALESCE(SUM(moving_s),0) s, COUNT(*) n,
      COALESCE(SUM(CASE WHEN started_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN distance_m END),0) wd FROM rides WHERE user_id=?`, [u.id]);
    const slug = u.username.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const dev = { identifiers: ['bike_journey_user_' + slug], name: `Bike Journey ${u.name}`, manufacturer: 'Bike Journey', model: 'Rider' };
    const base = `bike_journey/user/${slug}`;
    const defs = [
      ['total_distance', 'Total distance', 'km', 'distance', 'total_increasing', 'mdi:bike', (t.d / 1000).toFixed(2)],
      ['week_distance', 'Distance last 7 days', 'km', 'distance', 'measurement', 'mdi:calendar-week', (t.wd / 1000).toFixed(2)],
      ['total_energy', 'Total energy generated', 'kWh', 'energy', 'total_increasing', 'mdi:lightning-bolt', (t.e / 3.6e6).toFixed(4)],
      ['total_time', 'Total ride time', 'h', 'duration', 'total_increasing', 'mdi:timer-outline', (t.s / 3600).toFixed(2)],
      ['rides', 'Rides', null, null, 'total_increasing', 'mdi:counter', String(t.n)],
    ];
    for (const [k, name, unit, dc, sc, icon, val] of defs) {
      const uid = `bike_journey_${slug}_${k}`;
      if (!this.announced.has(uid)) {
        this.pub(`homeassistant/sensor/${uid}/config`, this.sensorCfg(uid, name, `${base}/${k}`, unit, dc, sc, icon, dev));
        this.announced.add(uid);
      }
      this.pub(`${base}/${k}`, val);
    }
  }

  async publishAll() {
    const users = await db.q('SELECT * FROM users');
    for (const u of users) await this.publishUser(u);
    this.liveAnnounced = new Set();
    this.publishLive(null, true);
  }

  liveKeys(bike, first) {   // the first bike keeps the original ids (bike_journey/live/..., sensor.bike_journey_*)
    const slug = first ? '' : '_' + String(bike.name || bike.id).toLowerCase().replace(/[^a-z0-9]+/g, '_');
    return { prefix: first ? 'bike_journey/live' : `bike_journey/live/bike${bike.id}`, uid: `bike_journey_live${slug}`,
      dev: { identifiers: [first ? 'bike_journey_live' : `bike_journey_live_bike${bike.id}`], name: first ? 'Bike Journey' : `Bike Journey – ${bike.name}`, manufacturer: 'Bike Journey', model: 'Live ride' } };
  }
  announceLive(bike, first) {
    const k = this.liveKeys(bike, first);
    if (this.liveAnnounced && this.liveAnnounced.has(k.uid)) return k;
    const live = [['rider', 'Current rider', null, null, null, 'mdi:account'], ['power', 'Power', 'W', 'power', 'measurement', null],
      ['heart_rate', 'Heart rate', 'bpm', null, 'measurement', 'mdi:heart-pulse'], ['speed', 'Speed', 'km/h', 'speed', 'measurement', null],
      ['cadence', 'Cadence', 'rpm', null, 'measurement', 'mdi:rotate-right'], ['grade', 'Grade', '%', null, 'measurement', 'mdi:slope-uphill'],
      ['journey', 'Journey', null, null, null, 'mdi:map-marker-path'], ['journey_progress', 'Journey progress', '%', null, 'measurement', 'mdi:percent']];
    for (const [key, name, unit, dc, sc, icon] of live) {
      const uid = `${k.uid}_${key}`;
      this.pub(`homeassistant/sensor/${uid}/config`, this.sensorCfg(uid, name, `${k.prefix}/${key}`, unit, dc, sc, icon, k.dev));
    }
    (this.liveAnnounced = this.liveAnnounced || new Set()).add(k.uid);
    return k;
  }

  // engine: the RideEngine (all bikes and their sessions)
  publishLive(engine, force = false) {
    if (!this.mq || !this.mq.connected) return;
    const now = Date.now();
    if (!force && now - (this.lastLive || 0) < 2000) return;
    this.lastLive = now;
    const bikes = engine ? engine.bikes : (this.lastBikes || []);
    this.lastBikes = bikes;
    bikes.forEach((bike, i) => {
      const k = this.announceLive(bike, i === 0);
      const sess = engine && engine.sessions.get(bike.id), s = sess && engine.sessionSnap(sess);
      const v = s ? {
        rider: s.user.name, power: s.power ?? 0, heart_rate: s.hr ?? 'unknown', speed: s.speed_kmh.toFixed(1),
        cadence: s.cadence ?? 0, grade: s.grade.toFixed(1),
        journey: s.journey ? s.journey.route_name : 'Free ride',
        journey_progress: s.journey ? (s.journey.covered_m / s.journey.total_m * 100).toFixed(1) : 0,
      } : { rider: 'Nobody', power: 0, heart_rate: 'unknown', speed: 0, cadence: 0, grade: 0, journey: 'None', journey_progress: 0 };
      for (const [key, val] of Object.entries(v)) this.pub(`${k.prefix}/${key}`, String(val), false);
    });
  }
}

module.exports = { HA };
