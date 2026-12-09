// The rider's phone as the bridge: Bluetooth sensors connected in the browser (Web Bluetooth – Chrome on Android,
// desktop Chrome/Edge). Heart-rate straps, cadence sensors and trainers (FTMS with control, or Cycling Power read-only).
// Values go to the server over the page's WebSocket; trainer commands from the server come back the same way.
(function () {
  const U = n => '0000' + n.toString(16).padStart(4, '0') + '-0000-1000-8000-00805f9b34fb';
  const SVC = { hr: U(0x180d), ftms: U(0x1826), cps: U(0x1818), csc: U(0x1816) };
  const CH = { hrm: U(0x2a37), bike: U(0x2ad2), cp: U(0x2ad9), cpm: U(0x2a63), csc: U(0x2a5b) };
  const STALE = 3000;
  const supported = !!(navigator.bluetooth && window.isSecureContext);

  class Crank {   // cadence from crank revolutions + event time (1/1024 s)
    constructor() { this.last = null; this.rpm = 0; this.tChange = 0; }
    update(revs, evt) {
      const now = Date.now();
      if (this.last) {
        const dr = (revs - this.last[0]) & 0xffff, dt = ((evt - this.last[1]) & 0xffff) / 1024;
        if (dr && dt > 0) { if (dr < 20) this.rpm = dr / dt * 60; this.tChange = now; }
      }
      if (now - this.tChange > 3000) this.rpm = 0;
      this.last = [revs, evt];
      return Math.round(this.rpm);
    }
  }

  // kind -> { device, name, state: 'connecting'|'connected'|'lost', values, t }
  const conns = {};
  const listeners = new Set();
  const changed = () => listeners.forEach(f => { try { f(status()); } catch {} });
  let cp = null, cpQueue = Promise.resolve(), wind = 0, sender = null;

  const val = (kind, k) => { const c = conns[kind]; return c && c.state === 'connected' && Date.now() - (c.t || 0) < STALE ? c.values[k] ?? null : null; };
  function values() {
    const tr = conns.trainer, trOk = !!(tr && tr.state === 'connected' && Date.now() - (tr.t || 0) < STALE);
    return {
      hr: val('hr', 'hr'), power: trOk ? tr.values.power ?? null : null, speed: trOk ? tr.values.speed ?? null : null,
      cadence: val('cadence', 'cadence') ?? (trOk ? tr.values.cadence ?? null : null),
      trainer: trOk, control: trOk && !!cp,
    };
  }
  function status() {
    const out = {};
    for (const k of ['trainer', 'hr', 'cadence']) { const c = conns[k]; out[k] = c ? { name: c.name, state: c.state, kind: c.kindName || '' } : null; }
    return { supported, ...out, values: values() };
  }

  // ---- parsers
  function parseHr(dv) { const f = dv.getUint8(0); return f & 1 ? dv.getUint16(1, true) : dv.getUint8(1); }
  function parseFtms(dv) {   // Indoor Bike Data 0x2AD2
    const f = dv.getUint16(0, true); let o = 2; const out = {};
    if (!(f & 0x0001)) { out.speed = dv.getUint16(o, true) / 100; o += 2; }
    if (f & 0x0002) o += 2;
    if (f & 0x0004) { out.cadence = Math.round(dv.getUint16(o, true) / 2); o += 2; }
    if (f & 0x0008) o += 2;
    if (f & 0x0010) o += 3;
    if (f & 0x0020) o += 2;
    if (f & 0x0040) { out.power = dv.getInt16(o, true); o += 2; }
    return out;
  }
  function parseCps(dv, crank) {   // Cycling Power Measurement 0x2A63
    const f = dv.getUint16(0, true); const out = { power: dv.getInt16(2, true) }; let o = 4;
    if (f & 0x01) o += 1; if (f & 0x04) o += 2; if (f & 0x10) o += 6;
    if (f & 0x20) out.cadence = crank.update(dv.getUint16(o, true), dv.getUint16(o + 2, true));
    return out;
  }
  function parseCsc(dv, crank) {   // CSC Measurement 0x2A5B
    const f = dv.getUint8(0); let o = 1;
    if (f & 0x01) o += 6;
    if (!(f & 0x02)) return null;
    return { cadence: crank.update(dv.getUint16(o, true), dv.getUint16(o + 2, true)) };
  }

  // ---- connect one sensor (needs a tap: the browser shows its device picker)
  async function connect(kind) {
    if (!supported) throw new Error('This browser has no Bluetooth – use Chrome on Android (or Chrome/Edge on a computer)');
    const filters = kind === 'hr' ? [{ services: [SVC.hr] }] : kind === 'cadence' ? [{ services: [SVC.csc] }] : [{ services: [SVC.ftms] }, { services: [SVC.cps] }];
    const device = await navigator.bluetooth.requestDevice({ filters, optionalServices: [SVC.hr, SVC.ftms, SVC.cps, SVC.csc] });
    disconnect(kind);
    const c = conns[kind] = { device, name: device.name || 'Sensor', state: 'connecting', values: {}, t: 0, tries: 0 };
    device.addEventListener('gattserverdisconnected', () => { if (conns[kind] !== c) return; c.state = 'lost'; if (kind === 'trainer') cp = null; changed(); retry(kind, c); });
    changed();
    await setup(kind, c);
  }
  async function setup(kind, c) {
    const gatt = await c.device.gatt.connect();
    const crank = new Crank();
    const on = (ch, fn) => { ch.addEventListener('characteristicvaluechanged', e => { const v = fn(e.target.value); if (v) { Object.assign(c.values, v); c.t = Date.now(); } }); return ch.startNotifications(); };
    if (kind === 'hr') {
      await on(await (await gatt.getPrimaryService(SVC.hr)).getCharacteristic(CH.hrm), dv => ({ hr: parseHr(dv) }));
    } else if (kind === 'cadence') {
      await on(await (await gatt.getPrimaryService(SVC.csc)).getCharacteristic(CH.csc), dv => parseCsc(dv, crank));
    } else {
      let ftms = null; try { ftms = await gatt.getPrimaryService(SVC.ftms); } catch {}
      if (ftms) {
        c.kindName = 'FTMS';
        await on(await ftms.getCharacteristic(CH.bike), parseFtms);
        try {   // take control of the trainer (resistance / ERG)
          const ctl = await ftms.getCharacteristic(CH.cp);
          await ctl.startNotifications();
          await ctl.writeValueWithResponse(new Uint8Array([0x00]));
          await ctl.writeValueWithResponse(new Uint8Array([0x07]));
          cp = ctl;
        } catch (e) { console.warn('FTMS control not available', e); cp = null; }
      } else {
        c.kindName = 'power only';
        await on(await (await gatt.getPrimaryService(SVC.cps)).getCharacteristic(CH.cpm), dv => parseCps(dv, crank));
      }
    }
    c.state = 'connected'; c.tries = 0; changed();
  }
  async function retry(kind, c) {   // reconnecting a device chosen earlier needs no tap
    while (conns[kind] === c && c.state === 'lost' && c.tries < 20) {
      c.tries++;
      await new Promise(r => setTimeout(r, Math.min(15000, 2000 * c.tries)));
      if (conns[kind] !== c) return;
      try { await setup(kind, c); return; } catch {}
    }
  }
  function disconnect(kind) {
    const c = conns[kind]; if (!c) return;
    delete conns[kind]; if (kind === 'trainer') cp = null;
    try { c.device.gatt.disconnect(); } catch {}
    changed();
  }

  // ---- trainer commands from the server: { cmd: 'grade', value } | { cmd: 'erg', watts } | { cmd: 'wind', speed_ms }
  function control(m) {
    if (m.cmd === 'wind') { wind = +m.speed_ms || 0; return; }
    if (!cp) return;
    let msg = null;
    if (m.cmd === 'erg') { const w = Math.max(0, Math.min(2000, Math.round(+m.watts || 0))); msg = new Uint8Array([0x05, w & 255, (w >> 8) & 255]); }
    else if (m.cmd === 'grade') {
      const dv = new DataView(new ArrayBuffer(7)); dv.setUint8(0, 0x11);
      dv.setInt16(1, Math.round(wind * 1000), true); dv.setInt16(3, Math.round(Math.max(-40, Math.min(40, +m.value || 0)) * 100), true);
      dv.setUint8(5, 40); dv.setUint8(6, 51); msg = new Uint8Array(dv.buffer);
    }
    if (!msg) return;
    const ctl = cp;
    cpQueue = cpQueue.then(() => ctl.writeValueWithResponse(msg)).catch(e => console.warn('FTMS write failed', e));   // one GATT write at a time
  }

  // send the values to the server every second while something is connected
  setInterval(() => {
    if (!sender || !Object.keys(conns).length) return;
    const v = values();
    sender({ type: 'phone', ...v, devices: Object.values(conns).map(c => c.name) });
  }, 1000);

  window.BJPhone = {
    supported, connect, disconnect, control, status, values,
    setSender(fn) { sender = fn; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    busy: () => Object.values(conns).some(c => c.state !== 'lost'),   // don't auto-reload the page while sensors are connected
  };
})();
