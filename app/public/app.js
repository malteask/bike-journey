// Bike Journey front-end (vanilla JS SPA)
(() => {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const km = m => (m / 1000).toFixed(m < 10000 ? 2 : m < 100000 ? 1 : 0);
  const hm = s => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`; };
  const clock = s => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const fmtKwh = j => { const v = j / 3.6e6; return v < 0.1 ? (v * 1000).toFixed(0) + ' Wh' : v.toFixed(2) + ' kWh'; };
  const date = d => new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const HRZ = ['Z1 Recovery', 'Z2 Endurance', 'Z3 Tempo', 'Z4 Threshold', 'Z5 Max'];
  const PWZ = ['Z1 Recovery', 'Z2 Endurance', 'Z3 Tempo', 'Z4 Threshold', 'Z5 VO2max', 'Z6 Anaerobic', 'Z7 Sprint'];
  const ZCOL = ['#8aa4b8', '#3ccf7a', '#ffc23d', '#ff8a3d', '#ff4d4d', '#d14dff', '#8b5cff'];
  const MODES = { sim: 'Hills', erg: 'Fixed power', hr: 'Heart rate', free: 'Free ride' };
  const tiles = map => L.tileLayer('/tiles/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', className: 'darktiles' }).addTo(map);
  // keep the rider below the HUD: centre the map a bit above the rider
  const follow = (map, ll, frac = 0.18) => { const p = map.project(ll).subtract([0, map.getSize().y * frac]); map.panTo(map.unproject(p), { animate: true, duration: 0.25 }); };

  let me = null, live = null, view = null, cleanup = [];

  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (r.status === 401) { showLogin(); throw new Error('login required'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  const chip = (av, name, extra = '') => `<span class="chip">${BJAvatar.riderSVG(av, 0.8, 0, 34)}${esc(name)}${extra}</span>`;
  const pinIcon = (av, name, isMe, size = 70) => L.divIcon({ className: 'rider-pin' + (isMe ? ' me' : ''), html: `${BJAvatar.riderSVG(av, 0.8, 0, size)}<div class="lbl">${esc(name)}</div>`, iconSize: [size, size * 0.7], iconAnchor: [size / 2, size * 0.66] });

  function modal(html, onMount) {
    const m = $('#modal');
    m.innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
    m.querySelector('.modal-bg').addEventListener('click', e => { if (e.target.classList.contains('modal-bg')) closeModal(); });
    if (onMount) onMount(m.querySelector('.modal'));
  }
  function closeModal() { $('#modal').innerHTML = ''; }

  async function showLogin() {
    $('#hdr').classList.add('hidden');
    let a = { mode: 'oidc' }; try { a = await (await fetch('/api/auth')).json(); } catch {}
    if (a.mode !== 'profiles') {
      const acc = await (await fetch('/api/accounts')).json().catch(() => []);
      $('#main').innerHTML = `<div class="login card"><img src="icon.svg" width="72" alt=""><h1>${esc(a.app_name || 'Bike Journey')}</h1>
        <p class="muted">Ride the world from your living room.</p>
        ${acc.length ? `<div class="profiles" style="margin-bottom:14px">${acc.map(u => `<button class="profile" data-sw="${u.id}">${BJAvatar.riderSVG(u.avatar, 0.8, 0, 110)}<b>${esc(u.name)}</b>${u.ready ? '' : '<span class="muted" style="font-size:12px">log in again</span>'}</button>`).join('')}</div>` : ''}
        <a class="btn primary big" href="/auth/login${acc.length ? '?switch=1' : ''}">${acc.length ? 'Log in as someone else' : 'Log in'}</a></div>`;
      document.querySelectorAll('[data-sw]').forEach(b => b.onclick = async () => {
        const r = await (await fetch('/api/accounts/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: +b.dataset.sw }) })).json();
        location.href = r.login ? '/auth/login?switch=1' : '/';
      });
      return;
    }
    // profiles mode: pick who you are (trusted home network), optional PIN
    const list = await (await fetch('/api/profiles')).json().catch(() => []);
    $('#main').innerHTML = `<div class="login card" style="max-width:640px"><img src="icon.svg" width="64" alt=""><h1>Who's riding?</h1>
      ${a.pin ? '<p><input id="pin" type="password" inputmode="numeric" placeholder="PIN" style="width:140px;text-align:center"></p>' : ''}
      <div class="profiles">${(Array.isArray(list) ? list : []).map(u => `<button class="profile" data-id="${u.id}">${BJAvatar.riderSVG(u.avatar, 0.8, 0, 120)}<b>${esc(u.name)}</b></button>`).join('')}</div>
      <div class="row" style="justify-content:center;margin-top:14px"><input id="newname" placeholder="New rider – your name" maxlength="60"><button class="btn primary" id="create">Add rider</button></div>
      <p class="err" id="lerr"></p></div>`;
    const go = async body => {
      const pin = $('#pin') ? $('#pin').value : '';
      const r = await fetch('/api/profiles/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, pin }) });
      if (r.ok) location.reload(); else $('#lerr').textContent = (await r.json().catch(() => ({}))).error || 'Login failed';
    };
    document.querySelectorAll('.profile').forEach(b => b.onclick = () => go({ id: +b.dataset.id }));
    $('#create').onclick = () => go({ new_name: $('#newname').value });
  }

  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(me.ws_token)}`);
    BJPhone.setSender(m => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); });
    ws.onmessage = e => {
      const d = JSON.parse(e.data);
      if (d.type === 'control') { BJPhone.control(d); return; }   // trainer command for an FTMS trainer connected to this phone
      const prevRiding = !!(live && live.session);
      live = d;
      const riding = !!live.session;
      $('#liveDot').classList.toggle('hidden', !riding);
      if (view && view.onLive) view.onLive(live, prevRiding !== riding);
    };
    ws.onclose = () => setTimeout(connectWs, 3000);
  }

  // ---------------- router
  const views = {};
  function go() {
    if (!me) return;   // still booting
    const [v, arg] = (location.hash || '#home').slice(1).split('/');
    cleanup.forEach(f => { try { f(); } catch {} }); cleanup = [];
    document.querySelectorAll('nav a').forEach(a => a.classList.toggle('active', a.dataset.v === v || (v === 'journey' && a.dataset.v === 'home')));
    view = null; closeModal();
    (views[v] || views.home)(arg);
  }
  window.addEventListener('hashchange', go);

  const segsOf = v => { try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a : (typeof v === 'number' && v > 0 ? [[0, v]] : []); } catch { return []; } };
  // first point of the route that has not been ridden yet
  const firstGap = (segs, total) => { let d = 0; for (const x of segs.slice().sort((a, b) => a[0] - b[0])) { if (x[0] > d + 50) return d; d = Math.max(d, x[1]); } return d < total - 50 ? d : null; };

  // static overview map in an element
  function overviewMap(el, points, doneM, opts = {}, step = 30) {
    const mp = L.map(el, { zoomControl: !!opts.interactive, dragging: !!opts.interactive, scrollWheelZoom: !!opts.interactive, doubleClickZoom: !!opts.interactive,
      boxZoom: false, keyboard: false, touchZoom: !!opts.interactive, attributionControl: !!opts.interactive });
    tiles(mp);
    const ll = points.map(p => [p[0], p[1]]);
    const col = me.map_colors || { route: '#2bb3ff', done: '#3ccf7a' };
    const line = L.polyline(ll, { color: col.route, weight: opts.interactive ? 5 : 3.5, opacity: .85 }).addTo(mp);
    for (const [a, b] of segsOf(doneM)) {
      const i0 = Math.floor(a / step), i1 = Math.min(ll.length, Math.ceil(b / step) + 1);
      if (i1 - i0 > 1) L.polyline(ll.slice(i0, i1), { color: col.done, weight: opts.interactive ? 6 : 4.5 }).addTo(mp);
    }
    mp.fitBounds(line.getBounds(), { padding: [opts.interactive ? 30 : 14, opts.interactive ? 30 : 14] });
    return mp;
  }

  // elevation chart for a whole route with a position marker
  function elevationChart(canvas, route, posM, others = [], hoverD = null, covered = null) {
    const pts = route.points, ctx = canvas.getContext('2d'), S = route.step || 30;
    const dpr = window.devicePixelRatio || 1, W = canvas.clientWidth * dpr, H = canvas.clientHeight * dpr;
    canvas.width = W; canvas.height = H;
    let lo = Infinity, hi = -Infinity; for (const p of pts) { lo = Math.min(lo, p[2]); hi = Math.max(hi, p[2]); }
    lo = Math.floor(lo / 50) * 50; hi = Math.max(lo + 100, Math.ceil(hi / 50) * 50);
    const L0 = 46 * dpr, B = 22 * dpr, T = 8 * dpr;
    const x = d => L0 + d / route.distance_m * (W - L0 - 6 * dpr), y = e => T + (1 - (e - lo) / (hi - lo)) * (H - B - T);
    ctx.font = `${11 * dpr}px system-ui`; ctx.fillStyle = '#93a4b1'; ctx.strokeStyle = '#2c3a45'; ctx.lineWidth = 1;
    for (let k = 0; k <= 3; k++) { const e = lo + (hi - lo) * k / 3, yy = y(e); ctx.beginPath(); ctx.moveTo(L0, yy); ctx.lineTo(W, yy); ctx.stroke(); ctx.fillText(Math.round(e) + ' m', 2, yy + 4 * dpr); }
    const stepKm = route.distance_m > 300000 ? 100 : route.distance_m > 100000 ? 50 : route.distance_m > 30000 ? 10 : 5;
    for (let d = 0; d <= route.distance_m; d += stepKm * 1000) ctx.fillText(d / 1000 + ' km', x(d) - 8 * dpr, H - 5 * dpr);
    const path = (from, to) => { ctx.beginPath(); ctx.moveTo(x(from * S), H - B); for (let i = from; i <= to; i++) ctx.lineTo(x(i * S), y(pts[i][2])); ctx.lineTo(x(to * S), H - B); ctx.closePath(); };
    path(0, pts.length - 1); ctx.fillStyle = 'rgba(147,164,177,.18)'; ctx.fill();
    ctx.beginPath(); for (let i = 0; i < pts.length; i++) ctx[i ? 'lineTo' : 'moveTo'](x(i * S), y(pts[i][2])); ctx.strokeStyle = '#93a4b1'; ctx.lineWidth = 1.2 * dpr; ctx.stroke();
    const n = Math.min(pts.length - 1, Math.floor(posM / S));
    for (const [a, b] of (covered || [[0, posM]])) { const i0 = Math.floor(a / S), i1 = Math.min(pts.length - 1, Math.ceil(b / S)); if (i1 > i0) { path(i0, i1); ctx.fillStyle = 'rgba(60,207,122,.35)'; ctx.fill(); } }
    for (const o of others) { ctx.fillStyle = '#2bb3ff'; const oi = Math.min(pts.length - 1, Math.floor(o / S)); ctx.beginPath(); ctx.arc(x(o), y(pts[oi][2]), 3.5 * dpr, 0, 7); ctx.fill(); }
    const px = x(posM); ctx.strokeStyle = '#e8eef2'; ctx.lineWidth = 1.5 * dpr; ctx.beginPath(); ctx.moveTo(px, T); ctx.lineTo(px, H - B); ctx.stroke();
    ctx.fillStyle = '#e8eef2'; ctx.beginPath(); ctx.arc(px, y(pts[n][2]), 5 * dpr, 0, 7); ctx.fill();
    if (hoverD != null) {
      const hi2 = Math.min(pts.length - 1, Math.round(hoverD / S)), hx = x(hoverD), hy = y(pts[hi2][2]);
      ctx.setLineDash([4 * dpr, 4 * dpr]); ctx.strokeStyle = '#ffc23d'; ctx.lineWidth = 1.2 * dpr; ctx.beginPath(); ctx.moveTo(hx, T); ctx.lineTo(hx, H - B); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#ffc23d'; ctx.beginPath(); ctx.arc(hx, hy, 5 * dpr, 0, 7); ctx.fill();
    }
    return { dAt: clientX => { const r = canvas.getBoundingClientRect(); const xx = (clientX - r.left) * dpr; return Math.max(0, Math.min(route.distance_m, (xx - L0) / (W - L0 - 6 * dpr) * route.distance_m)); },
      xAt: d => x(d) / dpr };
  }
  // elevation + grade (over ±50 m) at distance d
  function pointInfo(route, d) {
    const S = route.step || 30, p = route.points, i = Math.min(p.length - 1, Math.round(d / S)), k = Math.max(1, Math.round(50 / S));
    const a = Math.max(0, i - k), b = Math.min(p.length - 1, i + k);
    return { lat: p[i][0], lon: p[i][1], ele: p[i][2], grade: b > a ? (p[b][2] - p[a][2]) / ((b - a) * S) * 100 : 0 };
  }

  // ---------------- start a ride (the "who is riding" moment)
  async function startRide(journeyId, routeName, sp = null) {
    const l = await api('/api/live').catch(() => live);
    const sessions = l.sessions || (l.session ? [l.session] : []), bikes = l.bikes || [];
    if (sessions.some(x => x.user.id === me.id)) { location.hash = '#ride'; return; }
    const free = bikes.filter(b => !b.rider), phoneOk = BJPhone.supported;
    if (!bikes.length && !phoneOk) return modal(`<h2>No bike set up yet</h2><p class="muted">An admin adds the bike (trainer + heart rate) on the Admin page.</p>
        <div class="row">${me.is_admin ? '<a class="btn primary" href="#admin">Admin</a>' : ''}<button class="btn" id="c">Close</button></div>`, m => { m.querySelector('#c').onclick = closeModal; });
    if (!free.length && !phoneOk) {
      const who = sessions.map(x => esc(x.user.name)).join(' and ');
      return modal(`<h2>${who} ${sessions.length > 1 ? 'are' : 'is'} riding right now</h2><p class="muted">${bikes.length > 1 ? 'All bikes are in use' : 'There is only one bike'} – you can watch the ride live.</p>
        <div class="row"><a class="btn primary" href="#ride">Watch live</a><button class="btn" id="c">Close</button></div>`, m => { m.querySelector('#c').onclick = closeModal; });
    }
    // one bike: no choice; several: the rider's last bike is the favourite (then one that is awake)
    let lastPhone = false; try { lastPhone = localStorage.getItem('bj_last_bike') === 'phone'; } catch {}
    let bikeId = !free.length || (phoneOk && lastPhone) ? 'phone' : (free.find(b => b.id === me.fav_bike) || free.find(b => b.trainer) || free[0]).id;
    const bikeInfo = b => `Trainer: ${b.trainer ? '<b style="color:var(--ok)">awake</b>' : b.bridge ? 'asleep – it wakes up when you start pedalling' : '<span class="err">bridge offline</span>'} ·
        Heart rate: ${b.hr_ant ? 'found (ANT+/Bluetooth)' : b.hr_mqtt ? 'strap (MQTT)' : 'not found yet'}`;
    modal(`<h2>${journeyId ? 'Ride ' + esc(routeName) : 'Free ride'}</h2>
      <p class="muted">Riding as <b>${esc(me.name)}</b>. Everything you ride now is logged for you.</p>
      ${bikes.length > 1 || (phoneOk && bikeId === 'phone' && bikes.length) ? `<h3>Which bike?</h3><div class="modes" id="bikes">${bikes.map(b => `<button class="btn ${b.id === bikeId ? 'on' : ''}" data-b="${b.id}" ${b.rider ? 'disabled' : ''}>
        ${b.trainer ? '🟢' : '⚪'} ${esc(b.name)}${b.id === me.fav_bike ? ' ★' : ''}${b.rider ? ` <span class="muted">· ${esc(b.rider.name)}</span>` : ''}</button>`).join('')}${phoneOk ? `<button class="btn ${bikeId === 'phone' ? 'on' : ''}" data-b="phone">📱 This phone</button>` : ''}</div>` : ''}
      ${journeyId && sp ? `<h3>Start from</h3><div class="startopts">
        <label><input type="radio" name="sp" value="${sp.posM}" ${sp.startM == null ? 'checked' : ''}> Where I left off <span class="muted">(km ${km(sp.posM)})</span></label>
        ${sp.posM > 0 ? `<label><input type="radio" name="sp" value="0"> From the start <span class="muted">(km 0)</span></label>` : ''}
        ${sp.gap != null && sp.gap > 50 && Math.abs(sp.gap - sp.posM) > 50 ? `<label><input type="radio" name="sp" value="${sp.gap}"> First part I haven't ridden <span class="muted">(km ${km(sp.gap)})</span></label>` : ''}
        <label><input type="radio" name="sp" value="custom" ${sp.startM != null ? 'checked' : ''}> From km <input type="number" id="spkm" step="0.1" min="0" max="${(sp.total / 1000).toFixed(1)}" value="${sp.startM != null ? (sp.startM / 1000).toFixed(1) : ''}" style="width:90px"></label></div>` : ''}
      <h3>Mode</h3>
      <div class="modes" id="modes">${Object.entries(MODES).map(([k, v]) => `<button class="btn ${k === 'sim' ? 'on' : ''}" data-m="${k}">${v}</button>`).join('')}</div>
      <div id="modeopt" class="row" style="margin-top:10px"></div>
      <p class="muted" id="modehelp"></p>
      <p class="muted" style="font-size:13px" id="bikeinfo"></p>
      ${phoneOk ? '<div id="phonepanel"></div>' : ''}
      <div class="row"><button class="btn primary big" id="go">▶ Start now</button>${phoneOk ? `<button class="btn" id="phonetoggle" title="Connect a heart-rate strap, cadence sensor or trainer with this phone's Bluetooth">📱 Phone sensors</button>` : ''}<button class="btn" id="cancel">Cancel</button><span class="err" id="e"></span></div>`, m => {
      let mode = 'sim';
      const help = { sim: 'The trainer gets heavier uphill and lighter downhill, following the real road.', erg: 'The trainer holds a fixed power no matter how fast you pedal.',
        hr: 'The trainer adjusts the power slowly to keep your heart rate at the target – perfect for zone 2 while watching TV.', free: 'No hills. Just pedal.' };
      const setMode = k => {
        mode = k; m.querySelectorAll('#modes .btn').forEach(b => b.classList.toggle('on', b.dataset.m === k));
        m.querySelector('#modehelp').textContent = help[k];
        m.querySelector('#modeopt').innerHTML = k === 'erg' ? `Target power <input id="tgt" type="number" value="130" min="50" max="400" style="width:90px"> W` :
          k === 'hr' ? `Target heart rate <input id="tgt" type="number" value="${Math.round(me.max_hr * 0.65)}" min="90" max="200" style="width:90px"> bpm <span class="muted">(zone 2 ≈ ${Math.round(me.max_hr * 0.6)}–${Math.round(me.max_hr * 0.7)})</span>` : '';
      };
      setMode('sim');
      m.querySelectorAll('#modes .btn').forEach(b => b.onclick = () => setMode(b.dataset.m));
      const pp = m.querySelector('#phonepanel'); let ppShown = false;
      const showPhone = () => { if (!pp || ppShown) return; ppShown = true; phonePanel(pp, bikeId === 'phone'); const t = m.querySelector('#phonetoggle'); if (t) t.remove(); };
      const setBike = id => { bikeId = id; m.querySelectorAll('#bikes .btn').forEach(b => b.classList.toggle('on', String(b.dataset.b) === String(id)));
        m.querySelector('#bikeinfo').innerHTML = id === 'phone' ? 'This phone is the bridge: connect your trainer (or power meter) and heart-rate strap below.' : bikeInfo(bikes.find(b => b.id === id));
        if (id === 'phone') { ppShown = false; if (pp) pp.innerHTML = ''; showPhone(); } };
      m.querySelectorAll('#bikes .btn').forEach(b => b.onclick = () => setBike(b.dataset.b === 'phone' ? 'phone' : +b.dataset.b)); setBike(bikeId);
      const pt = m.querySelector('#phonetoggle'); if (pt) pt.onclick = () => showPhone();
      m.querySelector('#cancel').onclick = closeModal;
      const spk = m.querySelector('#spkm'); if (spk) spk.onfocus = () => { m.querySelector('input[name=sp][value=custom]').checked = true; };
      m.querySelector('#go').onclick = async () => {
        const t = m.querySelector('#tgt');
        let startM = null; const spSel = m.querySelector('input[name=sp]:checked');
        if (spSel) startM = spSel.value === 'custom' ? Math.round(+m.querySelector('#spkm').value * 1000) : +spSel.value;
        try {
          await api('/api/ride/start', { method: 'POST', body: { bike_id: bikeId, journey_id: journeyId || null, mode, target: t ? +t.value : null, start_m: startM } });
          if (bikeId !== 'phone') me.fav_bike = bikeId;
          try { localStorage.setItem('bj_last_bike', bikeId === 'phone' ? 'phone' : 'bike'); } catch {}
          closeModal(); location.hash = '#ride'; go();
        } catch (e) { m.querySelector('#e').textContent = e.message; }
      };
    });
  }

  // ---- phone sensors (Web Bluetooth): connect / disconnect + live status. primary = the phone is the bike (show the trainer row)
  function phonePanel(el, primary) {
    const rows = [...(primary ? [['trainer', 'Trainer or power meter']] : []), ['hr', 'Heart-rate strap'], ['cadence', 'Cadence sensor (optional)']];
    el.innerHTML = `<div class="phonepanel">${rows.map(([k, l]) => `<div class="pprow" data-k="${k}"><div><b>${l}</b><div class="muted" data-s></div></div><button class="btn small" data-c></button></div>`).join('')}
      <div class="muted" style="font-size:12px">The page must stay open with the screen on – Bluetooth stops when the browser is closed.</div><div class="err" data-e></div></div>`;
    let iv = null, off = null;
    const draw = () => {
      if (!el.isConnected) { clearInterval(iv); off && off(); return; }
      const st = BJPhone.status(), v = st.values;
      for (const [k] of rows) {
        const r = el.querySelector(`[data-k=${k}]`), c = st[k];
        const now = k === 'hr' ? (v.hr != null ? v.hr + ' bpm' : '') : k === 'cadence' ? (v.cadence != null ? v.cadence + ' rpm' : '')
          : (v.power != null ? v.power + ' W · ' + (v.control ? 'resistance control' : 'read only') : '');
        r.querySelector('[data-s]').textContent = !c ? 'not connected' : c.state === 'connected' ? `${c.name}${c.kind ? ' (' + c.kind + ')' : ''}${now ? ' · ' + now : ''}`
          : c.state === 'lost' ? `${c.name} – connection lost, reconnecting…` : `${c.name} – connecting…`;
        r.querySelector('[data-c]').textContent = c ? 'Disconnect' : 'Connect';
      }
    };
    for (const [k] of rows) el.querySelector(`[data-k=${k}] [data-c]`).onclick = async () => {
      const er = el.querySelector('[data-e]'); er.textContent = '';
      if (BJPhone.status()[k]) BJPhone.disconnect(k);
      else try { await BJPhone.connect(k); } catch (e) { if (e.name !== 'NotFoundError') er.textContent = 'Could not connect: ' + e.message; }
      draw();
    };
    off = BJPhone.onChange(draw); iv = setInterval(draw, 1000); draw();
  }

  // ---- casting: button casts straight to the favourite, ▾ opens the device picker
  const castBar = (size = 'small') => !me.cast_enabled ? '' : `<span class="castgrp">
    <button class="btn ${size} primary" data-cast="go">📺 ${me.cast_fav ? 'Cast to ' + esc(me.cast_fav.name) : 'Cast to TV'}</button><button class="btn ${size}" data-cast="pick" title="Choose another device">▾</button>
    <button class="btn ${size}" data-cast="stop">Stop casting</button></span>`;
  function wireCast(root, msgEl) {
    const set = t => { if (msgEl) msgEl.textContent = t; };
    const refreshLabels = () => root.querySelectorAll('[data-cast=go]').forEach(b => b.textContent = '📺 ' + (me.cast_fav ? 'Cast to ' + me.cast_fav.name : 'Cast to TV'));
    const cast = async (action, device) => {
      set(action === 'stop' ? 'Stopping…' : `Starting the TV view on ${device ? device.name : me.cast_fav.name}…`);
      try { const r = await api('/api/cast', { method: 'POST', body: { action, device } }); if (action !== 'stop') { me.cast_fav = r.device; refreshLabels(); } set(action === 'stop' ? 'Stopped.' : `Sent to ${r.device.name} ✓`); }
      catch (e) { set('Could not cast: ' + e.message); }
    };
    root.querySelectorAll('[data-cast]').forEach(b => b.onclick = () => {
      const k = b.dataset.cast;
      if (k === 'go' && me.cast_fav) cast('start');
      else if (k === 'stop') cast('stop');
      else pickCastDevice(dev => cast('start', dev));
    });
  }
  async function pickCastDevice(onPick) {
    let showAll = false, devices = [];
    modal(`<h2>Cast to which screen?</h2><div id="cdl"><p class="muted">Searching the network…</p></div>
      <div class="row" style="margin-top:12px"><button class="btn small" id="rescan">↻ Search again</button>
      <label class="muted" style="cursor:pointer"><input type="checkbox" id="all"> Show speakers too</label><span class="spacer"></span><button class="btn" id="cl">Close</button></div>`, m => {
      const box = m.querySelector('#cdl');
      const draw = () => {
        const list = devices.filter(d => showAll || d.video);
        box.innerHTML = list.length ? list.map((d, i) => `<button class="castdev ${me.cast_fav && me.cast_fav.ip === d.ip ? 'fav' : ''}" data-i="${i}"><b>${esc(d.name)}</b><span class="muted">${esc(d.model)} · ${esc(d.ip)}</span></button>`).join('')
          : `<p class="muted">No screens found. Is the TV on? A sleeping Chromecast may not answer the search.</p>${me.cast_fav ? `<button class="castdev fav" data-fav="1"><b>${esc(me.cast_fav.name)}</b><span class="muted">last used · ${esc(me.cast_fav.ip)}</span></button>` : ''}`;
        box.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { closeModal(); onPick(list[+b.dataset.i]); });
        const fv = box.querySelector('[data-fav]'); if (fv) fv.onclick = () => { closeModal(); onPick(me.cast_fav); };
      };
      const scan = async refresh => { box.innerHTML = '<p class="muted">Searching the network…</p>'; try { devices = (await api('/api/cast/devices' + (refresh ? '?refresh=1' : ''))).devices; } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; } draw(); };
      m.querySelector('#rescan').onclick = () => scan(true);
      m.querySelector('#all').onchange = e => { showAll = e.target.checked; draw(); };
      m.querySelector('#cl').onclick = closeModal;
      scan(false);
    });
  }

  // ---------------- HOME: my journeys as map cards
  views.home = async () => {
    const main = $('#main');
    main.innerHTML = '<p class="muted">Loading…</p>';
    const js = await api('/api/journeys');
    const active = js.filter(j => j.status !== 'completed'), done = js.filter(j => j.status === 'completed');
    const card = j => { const pct = j.distance_m / j.total_m * 100;
      return `<a class="jcard" href="#journey/${j.id}"><div class="jmap" data-route="${j.route_id}" data-cov='${esc(JSON.stringify(segsOf(j.covered)))}'></div>
        <div class="jbody"><div class="row"><b>${esc(j.route_name)}</b><span class="spacer"></span>${j.status === 'completed' ? '🏁' : ''}</div>
        <div class="progress"><div style="width:${pct.toFixed(1)}%"></div></div>
        <div class="muted">${km(j.distance_m)} of ${km(j.total_m)} km · ${pct.toFixed(0)} %${j.riders > 1 ? ` · ${j.riders} riders` : ''}</div></div></a>`; };
    const ridingNow = live ? (live.sessions || (live.session ? [live.session] : [])) : [];
    main.innerHTML = `${ridingNow.map(r => `<a class="banner" href="#ride/${r.bike.id}" style="display:block;text-decoration:none">🚴 ${r.user.id === me.id ? 'You are' : esc(r.user.name) + ' is'} riding ${r.journey ? esc(r.journey.route_name) : 'a free ride'} right now${ridingNow.length > 1 ? ` (${esc(r.bike.name)})` : ''} – ${r.user.id === me.id ? 'open' : 'watch'} live</a>`).join('')}
      <div class="row" style="margin-bottom:12px"><h2 style="margin:0">Hi ${esc(me.name.split(' ')[0])}!</h2><span class="spacer"></span><button class="btn" id="free">Free ride</button></div>
      <div class="jgrid">${active.map(card).join('')}
        <a class="jcard new" href="#new"><div class="plus">+</div><b>Start a new journey</b><span class="muted">Vätternrundan, Kiruna – Boden or anywhere you like</span></a></div>
      ${done.length ? `<h3 style="margin-top:22px">Completed</h3><div class="jgrid">${done.map(card).join('')}</div>` : ''}`;
    main.querySelector('#free').onclick = () => startRide(null);
    const maps = [];
    const cache = {};
    for (const el of main.querySelectorAll('.jmap')) {
      const id = el.dataset.route;
      cache[id] = cache[id] || api('/api/routes/' + id);
      cache[id].then(r => { if (r.points.length) maps.push(overviewMap(el, r.points, segsOf(el.dataset.cov), {}, r.step)); else el.innerHTML = `<div class="building">${r.status === 'failed' ? 'Route failed' : 'Building route…'}</div>`; }).catch(() => {});
    }
    cleanup.push(() => maps.forEach(m => m.remove()));
  };

  // ---------------- JOURNEY detail
  views.journey = async id => {
    const main = $('#main');
    main.innerHTML = '<p class="muted">Loading…</p>';
    const { journey: j, route: r, rides } = await api('/api/journeys/' + id);
    if (r.status !== 'ready') {
      main.innerHTML = `<div class="row" style="margin-bottom:10px"><a href="#home" class="muted">← My journeys</a></div><div class="card" style="text-align:center;max-width:640px;margin:20px auto">
        <h2>${esc(r.name)}</h2>${r.status === 'failed' ? `<p class="err">The route could not be built: ${esc(r.error)}</p><button class="btn" id="del">Remove</button>`
        : `<p>Building the route with real roads and elevation…</p><p class="muted">${esc(r.error || '')} legs done. Long routes take a few minutes – this page updates by itself.</p>`}</div>`;
      const d = main.querySelector('#del'); if (d) d.onclick = async () => { await api('/api/journeys/' + j.id, { method: 'DELETE' }); location.hash = '#home'; };
      if (r.status !== 'failed') { const t = setTimeout(() => { if (location.hash === '#journey/' + id) views.journey(id); }, 4000); cleanup.push(() => clearTimeout(t)); }
      return;
    }
    const pct = j.distance_m / r.distance_m * 100;
    const cov = segsOf(j.covered), posM = j.position_m ?? j.distance_m, gap = firstGap(cov, r.distance_m);
    const next = (r.stops || []).find(s => s.d > posM + 50);
    main.innerHTML = `<div class="row" style="margin-bottom:10px"><a href="#home" class="muted">← My journeys</a></div>
      <div class="grid jdetail">
        <div class="card" style="padding:0;overflow:hidden"><div id="jmap" style="height:420px"></div>
          <div style="padding:14px 16px"><div class="row"><h2 style="margin:0">${esc(r.name)}</h2><span class="spacer"></span><span class="muted">↑ ${Math.round(r.ascent_m)} m total</span></div>
          <div class="progress" style="margin:10px 0 6px"><div style="width:${pct.toFixed(2)}%"></div></div>
          <div class="muted">${km(j.distance_m)} of ${km(r.distance_m)} km ridden · ${pct.toFixed(0)} %${cov.length > 1 ? ` in ${cov.length} parts` : ''} · you are at km ${km(posM)}${next ? ` · next: <b>${esc(next.name)}</b> in ${km(next.d - posM)} km` : ''}</div></div></div>
        <div class="side">
          ${j.status === 'completed' ? `<div class="card" style="text-align:center"><h2>🏁 Completed ${date(j.completed_at)}</h2><button class="btn" id="again">Ride it again</button></div>`
            : `<button class="btn primary startnow" id="start">▶ Start now</button>`}
          ${me.cast_enabled ? `<div class="row" style="justify-content:center">${castBar()}</div><div class="muted" id="castmsg" style="text-align:center;font-size:13px"></div>` : ''}
          <div class="card"><h3>Race</h3><table>${r.riders.sort((a, b) => b.distance_m - a.distance_m).map((x, i) => `<tr class="${x.mine ? 'me' : ''}"><td>${i + 1}</td><td>${chip(x.avatar, x.name)}</td>
            <td class="num">${x.status === 'completed' ? '🏁' : km(x.distance_m) + ' km'}</td></tr>`).join('')}</table>
            <p class="muted" style="font-size:13px;margin:8px 0 0">Others can join this route from “Start a new journey”.</p></div>
        </div>
      </div>
      <div class="card" style="margin-top:14px"><h3>Elevation <span class="muted" style="font-weight:400;font-size:13px">– green = ridden · click to start from that point</span></h3><canvas id="elev" style="width:100%;height:190px;display:block"></canvas></div>
      <div class="card" style="margin-top:14px"><h3>Rides</h3>${rides.length ? `<table>${rides.map(x => `<tr data-ride="${x.id}" style="cursor:pointer">
        <td>${date(x.started_at)}</td><td class="muted">${hm(x.moving_s)}${x.avg_power ? ' · ' + Math.round(x.avg_power) + ' W avg' : ''}${x.avg_hr ? ' · ' + Math.round(x.avg_hr) + ' bpm' : ''}</td>
        <td class="num">${x.start_m != null ? `<span class="muted">km ${km(x.start_m)}–${km(x.start_m + x.distance_m)}</span> · ` : ''}<b>+${km(x.distance_m)} km</b> ›</td></tr>`).join('')}</table>` : '<p class="muted">No rides yet – press Start now when you sit on the bike.</p>'}</div>
      <div class="row" style="margin-top:14px"><button class="btn small" id="del">Remove from my journeys</button>
        ${r.can_delete ? `<button class="btn small danger" id="delroute">Delete route for everyone</button>` : ''}</div>`;
    const mp = overviewMap(main.querySelector('#jmap'), r.points, cov, { interactive: true }, r.step);
    for (const x of r.riders) L.marker([x.pos.lat, x.pos.lon], { icon: pinIcon(x.avatar, x.mine ? 'You' : x.name, x.mine), zIndexOffset: x.mine ? 1000 : 0 }).addTo(mp);
    for (const s of r.stops || []) L.circleMarker(routesAt(r, s.d), { radius: 4, color: '#e8eef2', weight: 1, fillColor: '#182128', fillOpacity: 1 }).bindTooltip(s.name).addTo(mp);
    cleanup.push(() => mp.remove());
    // elevation chart with hover/touch: marker on the map + tooltip with distance, elevation and grade
    const elevC = main.querySelector('#elev'), others = r.riders.filter(x => !x.mine).map(x => x.position_m ?? x.distance_m);
    let geo = null, hoverD = null, raf = 0;
    const drawElev = () => { geo = elevationChart(elevC, r, posM, others, hoverD, cov); };
    drawElev(); window.addEventListener('resize', drawElev); cleanup.push(() => window.removeEventListener('resize', drawElev));
    const wrap = elevC.parentElement; wrap.style.position = 'relative';
    const tip = document.createElement('div'); tip.className = 'elevtip hidden'; wrap.appendChild(tip);
    const hoverMk = L.circleMarker([0, 0], { radius: 7, color: '#0e1216', weight: 2, fillColor: '#ffc23d', fillOpacity: 1 });
    const onMove = ev => {
      const pt = ev.touches ? ev.touches[0] : ev; if (!geo) return;
      hoverD = geo.dAt(pt.clientX);
      cancelAnimationFrame(raf); raf = requestAnimationFrame(() => {
        drawElev();
        const inf = pointInfo(r, hoverD);
        hoverMk.setLatLng([inf.lat, inf.lon]); if (!hoverMk._map) hoverMk.addTo(mp);
        const done = cov.some(([a, b]) => hoverD >= a && hoverD <= b);
        tip.innerHTML = `<b>${(hoverD / 1000).toFixed(2)} km</b>${done ? ' <span style="color:#3ccf7a">✓ ridden</span>' : ''}<br>Elevation <b>${Math.round(inf.ele)} m</b><br>Grade <b style="color:${Math.abs(inf.grade) >= 7 ? '#ff8a3d' : Math.abs(inf.grade) >= 4 ? '#ffc23d' : '#e8eef2'}">${inf.grade.toFixed(1)} %</b>${j.status !== 'completed' ? '<br><span class="muted">Click to start here</span>' : ''}`;
        tip.classList.remove('hidden');
        const lx = geo.xAt(hoverD) + elevC.offsetLeft, w = tip.offsetWidth;
        tip.style.left = Math.min(wrap.clientWidth - w - 4, Math.max(4, lx + 12 + w > wrap.clientWidth ? lx - w - 12 : lx + 12)) + 'px';
      });
      if (ev.touches) ev.preventDefault();
    };
    const onLeave = () => { hoverD = null; tip.classList.add('hidden'); hoverMk.remove(); drawElev(); };
    elevC.addEventListener('mousemove', onMove); elevC.addEventListener('mouseleave', onLeave);
    elevC.addEventListener('touchstart', onMove, { passive: false }); elevC.addEventListener('touchmove', onMove, { passive: false }); elevC.addEventListener('touchend', onLeave);
    elevC.style.cursor = 'crosshair'; elevC.style.touchAction = 'none';
    elevC.addEventListener('click', ev => { if (j.status === 'completed' || !geo) return; startRide(j.id, r.name, { startM: geo.dAt(ev.clientX), posM, gap, total: r.distance_m }); });
    const st = main.querySelector('#start'); if (st) st.onclick = () => startRide(j.id, r.name, { posM, gap, total: r.distance_m });
    wireCast(main, main.querySelector('#castmsg'));
    const ag = main.querySelector('#again'); if (ag) ag.onclick = async () => { if (confirm('Start this journey again from 0 km?')) { await api(`/api/journeys/${j.id}/restart`, { method: 'POST' }); views.journey(id); } };
    main.querySelector('#del').onclick = async () => { if (confirm('Remove this journey? Your progress on it is lost.')) { await api('/api/journeys/' + j.id, { method: 'DELETE' }); location.hash = '#home'; } };
    main.querySelectorAll('[data-ride]').forEach(t => t.onclick = () => showRide(+t.dataset.ride));
    const dr = main.querySelector('#delroute'); if (dr) dr.onclick = () => deleteRoute(r.id, r.name, r.riders.filter(x => !x.mine).length, () => { location.hash = '#home'; });
  };
  async function deleteRoute(id, name, others, done) {
    const warn = others ? `\n\n${others} other rider(s) have joined it – their progress on it is lost (their rides stay in the stats).` : '';
    if (!confirm(`Delete the route "${name}" for everyone?${warn}`)) return;
    try { await api('/api/routes/' + id, { method: 'DELETE' }); done(); } catch (e) { alert(e.message); }
  }
  function routesAt(r, d) { const i = Math.min(r.points.length - 1, Math.round(d / (r.step || 30))); return [r.points[i][0], r.points[i][1]]; }

  // ---------------- RIDE view (live)
  // keep the screen on while the live view is open (Screen Wake Lock; re-taken when the tab becomes visible again)
  function keepAwake() {
    let lock = null, on = true;
    const take = async () => { if (!on || !('wakeLock' in navigator) || document.visibilityState !== 'visible' || lock) return;
      try { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } catch {} };
    const vis = () => take();
    document.addEventListener('visibilitychange', vis); take();
    return () => { on = false; document.removeEventListener('visibilitychange', vis); if (lock) lock.release().catch(() => {}); lock = null; };
  }

  views.ride = arg => {
    const main = $('#main');
    cleanup.push(keepAwake());
    let lm = null, coach = null, riderEl = null, routeData = null, routeId = null, rider = null, lastDone = 0, lastPinAt = 0, lastOthers = 0, state = null, shown = null, lastNotice, lastTip;
    let watch = +arg || null;   // #ride/<bike id>: watch that bike
    const allSess = () => live ? (live.sessions || (live.session ? [live.session] : [])) : [];
    const pickSess = () => { const ss = allSess(); return ss.find(x => x.user.id === me.id) || (watch && ss.find(x => x.bike.id === watch)) || ss[0] || null; };
    const render = () => {
      const s = pickSess();
      const key = s ? s.bike.id + ':' + s.user.id + ':' + (s.ride_id || '') : null;
      if (s && state === 'riding' && key !== shown) {   // another ride is shown now: build the view again
        coach = null; rider && rider.stop(); rider = null; lm && lm.remove(); lm = null; routeId = null; routeData = null; state = null;
      }
      shown = key;
      if (!s) {
        if (state === 'idle') return;
        state = 'idle'; coach = null; document.body.classList.remove('riding', 'watching'); rider && rider.stop(); rider = null; lm && lm.remove(); lm = null; routeId = null;
        const bikes = (live && live.bikes) || [];
        main.innerHTML = `<div class="card" style="max-width:720px;margin:20px auto;text-align:center">
          <div id="pv"></div><h2>Nobody is riding right now</h2>
          ${bikes.map(b => `<p class="muted">${bikes.length > 1 ? `<b>${esc(b.name)}</b>: ` : ''}Bridge ${b.bridge ? 'online' : '<span class="err">offline</span>'} · Trainer ${b.trainer ? '<b style="color:var(--ok)">awake</b>' : 'asleep (start pedalling to wake it)'}
          · Heart rate ${b.hr_ant ? 'found' : b.hr_mqtt ? 'strap (MQTT)' : 'none'}</p>`).join('')}
          <div class="row" style="justify-content:center"><a class="btn primary big" href="#home">Pick a journey</a>
          ${castBar('big')}</div><div class="muted" id="castmsg"></div></div>`;
        wireCast(main, main.querySelector('#castmsg'));
        main.querySelector('#pv').innerHTML = BJAvatar.riderSVG(me.avatar, 0.7, 0, 260);
        return;
      }
      if (state !== 'riding') {
        state = 'riding';
        const mine = s.user.id === me.id;
        main.innerHTML = `<div class="liveview">
          <div id="map"></div>
          <button class="hamb" id="hamb" aria-label="Menu">☰</button>
          <div class="hud">
            <div class="row hud-top"><span>🕑 <b id="mT"></b></span><span class="spacer"></span><span id="jTop"></span></div>
            <div class="hud-main3">
              <div class="hcol"><span class="big3" id="mH">–</span><span class="unit">bpm</span></div>
              <div class="hcol center"><span class="big" id="mS">–</span><span class="unit">km/h</span></div>
              <div class="hcol right"><span class="big3" id="mP">–</span><span class="unit">W</span><div class="mid"><span id="mC">–</span> rpm</div></div>
            </div>
            <div class="zonetrack" id="zt"><div class="zband"></div><div class="zdot" id="zdot"></div></div>
            <div class="hud-sub"><b id="zLbl"></b><div class="muted" id="sub"></div></div>
          </div>
          <div class="pill wind hidden" id="wind"></div>

          <div class="pill next" id="next"></div>
          <div class="pill gap hidden" id="gap"></div>
          <canvas class="elevstrip" id="strip"></canvas>
          <button class="btn small refollow hidden" id="refollow">⌖ Follow</button>
          <div class="drawer hidden" id="drawer"><div class="drawer-in">
            <div class="row"><b>${esc(s.user.name)}</b>${(live.bikes || []).length > 1 ? `<span class="muted">&nbsp;· ${esc(s.bike.name)}</span>` : ''}<span class="spacer"></span><button class="btn small" id="dclose">✕</button></div>
            <div id="watchsw"></div>
            ${mine ? `<h3 style="margin-top:14px">Mode</h3><div class="modes" id="modes">${Object.entries(MODES).map(([k, v]) => `<button class="btn small" data-m="${k}">${v}</button>`).join('')}</div>
              <div id="tgtRow" class="row" style="margin-top:8px"></div>
              <h3 style="margin-top:14px">Hill feel <b id="hfv">${me.hill_feel}%</b></h3><input type="range" class="nice" id="hf" min="0" max="100" value="${me.hill_feel}" style="width:100%">
              ${BJPhone.supported ? '<h3 style="margin-top:14px">📱 Phone sensors</h3><div id="dphone"></div>' : ''}
              <div class="row" style="margin-top:16px"><button class="btn danger" id="stop">Stop ride</button></div>` : `<p class="muted">You are watching this ride.</p>`}
            <div class="row" style="margin-top:14px"><button class="btn small" id="fol">Follow rider</button><button class="btn small" id="fs">⛶ Fullscreen</button></div>
            <label class="row" style="margin-top:12px;cursor:pointer"><input type="checkbox" id="snd"> Climb coach sounds</label>
            ${me.cast_enabled ? `<div class="row" style="margin-top:10px">${castBar()}</div><div class="muted" id="castmsg" style="font-size:13px"></div>` : ''}
            <nav class="dnav"><a href="#home">My journeys</a><a href="#scoreboard">Scoreboard</a><a href="#stats">My stats</a><a href="#profile">Profile</a></nav>
          </div></div>
        </div>`;
        document.body.classList.toggle('riding', mine);   // the rider: no header; people watching: header + map over the full width
        document.body.classList.toggle('watching', !mine);
        const hdr = $('#hdr'); if (hdr) document.body.style.setProperty('--hdrH', hdr.offsetHeight + 'px');
        const dr = main.querySelector('#drawer');
        main.querySelector('#hamb').onclick = () => dr.classList.toggle('hidden');
        main.querySelector('#dclose').onclick = () => dr.classList.add('hidden');
        dr.onclick = e => { if (e.target === dr) dr.classList.add('hidden'); };
        dr.querySelectorAll('.dnav a').forEach(a => a.onclick = () => dr.classList.add('hidden'));
        coach = BJCoach(main.querySelector('.liveview'));
        riderEl = document.createElement('div'); riderEl.className = 'riderback-marker';
        rider = BJAvatar.AnimatedRiderBack(riderEl, s.user.avatar, window.innerWidth < 700 ? 100 : 125);
        main.querySelector('#fol').onclick = () => { lm && lm.follow(); dr.classList.add('hidden'); };
        dr.addEventListener('click', e => { const w = e.target.closest('[data-watch]'); if (w) { watch = +w.dataset.watch; dr.classList.add('hidden'); history.replaceState(null, '', '#ride/' + watch); render(); } });
        main.querySelector('#refollow').onclick = () => lm && lm.follow();
        const snd = main.querySelector('#snd'); snd.checked = coach.soundOn(); snd.onchange = () => coach.setSound(snd.checked);
        const fsBtn = main.querySelector('#fs');
        const fsLabel = () => { const on = !!(document.fullscreenElement || document.webkitFullscreenElement); fsBtn.textContent = on ? '⛶ Exit fullscreen' : '⛶ Fullscreen'; document.body.classList.toggle('fs', on); };
        fsBtn.onclick = async () => {
          const de = document.documentElement;
          try {
            if (document.fullscreenElement || document.webkitFullscreenElement) await (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen());
            else if (de.requestFullscreen) await de.requestFullscreen({ navigationUI: 'hide' }); else de.webkitRequestFullscreen();
          }
          catch (e) { alert('Fullscreen is not supported in this browser'); }
          dr.classList.add('hidden'); setTimeout(() => lm && lm.resize(), 300);
        };
        document.addEventListener('fullscreenchange', fsLabel); document.addEventListener('webkitfullscreenchange', fsLabel);
        cleanup.push(() => { document.removeEventListener('fullscreenchange', fsLabel); document.removeEventListener('webkitfullscreenchange', fsLabel); document.body.classList.remove('fs'); }); fsLabel();
        wireCast(main, main.querySelector('#castmsg'));
        if (mine) {
          main.querySelector('#stop').onclick = stopRide;
          const dp = main.querySelector('#dphone'); if (dp) phonePanel(dp, s.bike.id < 0);
          main.querySelectorAll('#modes [data-m]').forEach(b => b.onclick = () => api('/api/ride/mode', { method: 'POST', body: { mode: b.dataset.m, target: b.dataset.m === 'erg' ? 130 : b.dataset.m === 'hr' ? Math.round(me.max_hr * 0.65) : null } }));
          const hf = main.querySelector('#hf');
          const fillHf = () => hf.style.background = `linear-gradient(to right, var(--accent) ${hf.value}%, var(--line) ${hf.value}%)`; fillHf();
          hf.oninput = () => { main.querySelector('#hfv').textContent = hf.value + '%'; fillHf(); };
          hf.onchange = async () => { await api('/api/ride/hillfeel', { method: 'POST', body: { value: +hf.value } }); me.hill_feel = +hf.value; };
        }
      }
      update(s);
    };
    function setupMap(s) {
      const rid = s.journey ? s.journey.route_id : 0;
      if (lm && routeId === rid) return;
      lm && lm.remove(); routeData = null; routeId = rid;
      const el = main.querySelector('#map');
      const mp2 = (s.user.id === me.id ? me.map_colors : s.user.map) || {};
      lm = BJLiveMap(el, { colors: mp2, center: s.pos ? [s.pos.lon, s.pos.lat] : [18.07, 59.33], zoom: s.journey ? (mp2.zoom || 16.6) : 5, pitch: s.journey ? (mp2.pitch ?? 30) : 0, riderSize: (mp2.rider || 100) / 100,
        riderY: () => el.clientHeight - (window.innerWidth < 700 ? 24 : 30), onFollowChange: f => { const b = main.querySelector('#refollow'); if (b) b.classList.toggle('hidden', f); } });
      if (riderEl && s.journey) lm.setRider(riderEl, s.pos);
      if (!s.journey) return;
      api('/api/routes/' + rid).then(r => { const cur = pickSess(); if (routeId !== rid || !lm) return; routeData = r; lm.setRoute(r); drawOthers(r); coach && coach.setRoute(r, cur && cur.journey ? cur.journey.distance_m : 0); });
    }
    // other riders on this route: live position when they ride right now (group ride), else where they left off
    const groupOf = s => allSess().filter(x => x !== s && x.user.id !== s.user.id && x.journey && s.journey && x.journey.route_id === s.journey.route_id);
    function drawOthers(r) {
      const s = pickSess(); if (!s || !lm) return;
      const now = groupOf(s), nowIds = new Set(now.map(x => x.user.id));
      lm.setOthers([
        ...now.map(x => ({ avatar: x.user.avatar, lat: x.pos.lat, lon: x.pos.lon, label: `🟢 ${esc(x.user.name)} · ${x.speed_kmh.toFixed(0)} km/h` })),
        ...r.riders.filter(x => x.user_id !== s.user.id && !nowIds.has(x.user_id)).map(x => ({ avatar: x.avatar, lat: x.pos.lat, lon: x.pos.lon, label: `${esc(x.name)} · ${km(x.distance_m)} km` }))]);
    }
    const gapTxt = m => m < 1000 ? Math.round(m / 10) * 10 + ' m' : (m / 1000).toFixed(1) + ' km';
    function groupPills(s) {
      const g = $('#gap'), others = allSess().filter(x => x !== s);
      const sw = $('#watchsw');
      if (sw) { const h = others.length ? `<div class="muted" style="margin-top:8px">Also riding now:</div><div class="row" style="flex-wrap:wrap;gap:6px;margin-top:4px">${others.map(x =>
          `<button class="btn small" data-watch="${x.bike.id}">👀 ${esc(x.user.name)}</button>`).join('')}</div>` : '';
        if (sw._h !== h) { sw._h = h; sw.innerHTML = h; } }
      if (!g) return;
      const grp = groupOf(s);
      if (!grp.length) { g.classList.add('hidden'); return; }
      const near = grp.map(x => ({ x, d: x.journey.distance_m - s.journey.distance_m })).sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];
      const h = `${near.d >= 0 ? '⬆' : '⬇'} <b>${esc(near.x.user.name.split(' ')[0])}</b> ${gapTxt(Math.abs(near.d))} ${near.d >= 0 ? 'ahead' : 'behind'}${grp.length > 1 ? ` <span class="muted">+${grp.length - 1}</span>` : ''}`;
      if (g._h !== h) { g._h = h; g.innerHTML = h; } g.classList.remove('hidden');
    }
    function update(s) {
      const set = (id, v) => { const e = document.getElementById(id); v = String(v); if (e && e.textContent !== v) e.textContent = v; };
      set('mP', s.power ?? '–'); set('mH', s.hr ?? '–'); set('mC', s.cadence ?? '–'); set('mT', clock(s.moving_s)); set('mS', s.speed_kmh.toFixed(s.speed_kmh < 10 ? 1 : 0));
      const j = s.journey;
      set('jTop', j ? `km ${km(j.distance_m)} · ${km(j.total_m - j.distance_m)} km to go` : 'Free ride');
      // heart-rate zone track: Z1..Z5 across, dot = current HR, band = target zone (Z2 in HR mode, else current zone)
      const z = s.hr_zone_now, frac = s.hr ? Math.max(0, Math.min(1, (s.hr / me.max_hr - 0.5) / 0.5)) : 0;
      const zd = $('#zdot'); if (zd) { zd.style.left = (frac * 100) + '%'; zd.style.background = z != null ? ZCOL[z] : '#93a4b1'; }
      const tgt = s.mode === 'hr' ? 1 : z != null ? z : 1;
      const zb = $('#zt .zband'); if (zb) { zb.style.left = (Math.max(0, (0.5 + tgt * 0.1 - 0.5) / 0.5) * 100 + (tgt === 0 ? 0 : 0)) + '%'; zb.style.width = (0.1 / 0.5 * 100) + '%'; zb.style.background = ZCOL[tgt]; }
      const trend = s.mode === 'hr' && s.hr && s.target ? (s.hr < s.target - 3 ? 'Ramping up' : s.hr > s.target + 3 ? 'Easing off' : 'In the zone') : MODES[s.mode];
      set('zLbl', `${z != null ? 'Z' + (z + 1) : 'No HR'} · ${trend}${s.erg_target ? ' · ' + s.erg_target + ' W' : ''}`);
      set('sub', `${s.ride_km.toFixed(1)} km · ${Math.round(s.energy_kj)} kJ (${Math.round(s.energy_kj / 4.184 * 4)} kcal) · ↑ ${Math.round(s.ascent_m)} m`);
      const w = s.weather, wind = $('#wind');
      const setHtml = (e, v) => { if (e && e._h !== v) { e._h = v; e.innerHTML = v; } };
      if (wind) { if (w && Math.abs(w.headwind_ms) > 0.5) { wind.classList.remove('hidden'); setHtml(wind, `${w.headwind_ms > 0 ? '↙' : '↗'} <b>${Math.round(Math.abs(w.headwind_ms) * 3.6)} km/h</b> <span class="muted">${w.headwind_ms > 0 ? 'headwind' : 'tailwind'}</span> · ${w.temp.toFixed(0)} °C`); } else wind.classList.add('hidden'); }
      const nx = $('#next');
      // two parts that wrap as whole lines on narrow screens: grade | next stop
      const nxStop = s.next_stop ? `next: <b>${esc(s.next_stop.name)}</b> in ${s.next_stop.km.toFixed(s.next_stop.km < 10 ? 1 : 0)} km` : (j && j.completed ? '🏁 Journey completed!' : '');
      // the grade is already shown in the elevation strip, so the pill only shows the next stop (and ferries)
      const nxFirst = j && s.ferry ? '⛴️ On the ferry' : '';
      if (nx) { setHtml(nx, `${nxFirst ? `<span class="nx-a">${nxFirst}</span>` : ''}${nxFirst && nxStop ? '<span class="nx-sep"> · </span>' : ''}${nxStop ? `<span class="nx-b">${nxStop}</span>` : ''}`);
        nx.classList.toggle('hidden', !(j && (nxFirst || nxStop))); }
      const tr = $('#tgtRow');
      if (tr && tr.dataset.mode !== s.mode) {
        tr.dataset.mode = s.mode;
        document.querySelectorAll('#modes [data-m]').forEach(b => b.classList.toggle('on', b.dataset.m === s.mode));
        tr.innerHTML = s.mode === 'erg' || s.mode === 'hr' ? `<button class="btn small" data-d="-1">−</button><b id="tgtV"></b><button class="btn small" data-d="1">+</button>` : '';
        tr.querySelectorAll('[data-d]').forEach(b => b.onclick = () => {
          const cur = pickSess(), step = cur.mode === 'erg' ? 10 : 3;
          const base = cur.mode === 'erg' ? (cur.erg_target || 130) : (cur.target || Math.round(me.max_hr * 0.65));
          api('/api/ride/mode', { method: 'POST', body: { mode: cur.mode, target: base + step * +b.dataset.d } });
        });
      }
      set('tgtV', s.mode === 'erg' ? s.erg_target + ' W' : s.mode === 'hr' ? (s.target || Math.round(me.max_hr * 0.65)) + ' bpm' : '');
      rider && rider.update({ cadence: s.cadence || 0, speed: s.speed_kmh });
      groupPills(s);
      if (s.notice && s.notice.id !== lastNotice) {   // only fresh notices (not one from before the page loaded)
        if (lastNotice !== undefined && coach && Date.now() - s.notice.id < 60000) coach.announce(BJCoach.leadHtml({ ...s.notice, name: s.user.name }, s.user.id === me.id, esc));
        lastNotice = s.notice.id;
      } else if (lastNotice === undefined) lastNotice = null;
      if (s.tip && s.tip.id !== lastTip) {   // the coach's tip every 10 min – only on the rider's own screens
        if (lastTip !== undefined && coach && s.user.id === me.id && Date.now() - s.tip.id < 120000)
          coach.announce(`<div class="ctitle">💬 ${esc(me.coach_name || 'Coach')}</div><div class="csub">${esc(s.tip.text)}</div>`, 'tip', 'ping', 14000);
        lastTip = s.tip.id;
      } else if (lastTip === undefined) lastTip = null;
      setupMap(s);
      if (j && lm) {
        lm.update(j.distance_m, s.pos, j.covered);
        skipCheck(s);
        if (coach && routeData) coach.update(j.distance_m, s.speed_kmh);
        if (routeData && Date.now() - lastDone > 1000) { lastDone = Date.now(); strip(j.distance_m, s.grade, j.covered); }
        if (routeData && Date.now() - lastPinAt > 60000) { lastPinAt = Date.now(); api('/api/routes/' + routeId).then(r => { routeData = r; drawOthers(r); }); }
        else if (routeData && groupOf(s).length && Date.now() - lastOthers > 2000) { lastOthers = Date.now(); drawOthers(routeData); }
      }
    }
    // offer to skip parts of the route that were already ridden on earlier days
    const skipDismissed = new Set(); let skipEl = null;
    function skipCheck(s) {
      const j = s.journey; if (!j || s.user.id !== me.id || j.completed) return;
      const d = j.distance_m, prev = j.covered_prev || [];
      let seg = null, kind = null;
      for (const [a, b] of prev) {
        if (b - a < 300) continue;
        if (a > d && a - d <= 150) { seg = [a, b]; kind = 'ahead'; break; }
        if (a <= d && b - d > 200) { seg = [a, b]; kind = 'inside'; break; }
      }
      const key = seg && seg.join('-');
      if (!seg || skipDismissed.has(key)) { if (skipEl) { skipEl.remove(); skipEl = null; } return; }
      if (skipEl && skipEl.dataset.key === key) return;
      skipEl && skipEl.remove();
      skipEl = document.createElement('div'); skipEl.className = 'skipcard'; skipEl.dataset.key = key;
      skipEl.innerHTML = `<div class="ctitle">↷ ${kind === 'ahead' ? `You've already ridden km ${km(seg[0])}–${km(seg[1])}` : `You're on a part you've already ridden (until km ${km(seg[1])})`}</div>
        <div class="csub">Skip ahead to the next part you haven't ridden?</div>
        <div class="row" style="justify-content:center;margin-top:10px"><button class="btn primary" data-k="skip">Skip to km ${km(seg[1])}</button><button class="btn" data-k="keep">Keep riding</button></div>`;
      main.querySelector('.liveview').appendChild(skipEl);
      skipEl.querySelector('[data-k=keep]').onclick = () => { skipDismissed.add(key); skipEl.remove(); skipEl = null; };
      skipEl.querySelector('[data-k=skip]').onclick = async () => { skipDismissed.add(key); skipEl.remove(); skipEl = null;
        try { await api('/api/ride/jump', { method: 'POST', body: { to_m: seg[1] + 5 } }); } catch (e) { alert(e.message); } };
    }

    // bottom elevation strip: 2 km behind, 10 km ahead
    function strip(d, grade, covered) {
      const c = $('#strip'); if (!c || !routeData) return;
      const dpr = window.devicePixelRatio || 1, W = c.clientWidth * dpr, H = c.clientHeight * dpr; c.width = W; c.height = H;
      const ctx = c.getContext('2d'), pts = routeData.points, S = routeData.step || 30;
      const from = Math.max(0, d - 2000), to = Math.min(routeData.distance_m, from + 12000), i0 = Math.floor(from / S), i1 = Math.min(pts.length - 1, Math.ceil(to / S));
      let lo = Infinity, hi = -Infinity; for (let i = i0; i <= i1; i++) { lo = Math.min(lo, pts[i][2]); hi = Math.max(hi, pts[i][2]); } hi = Math.max(hi, lo + 40);
      const x = dd => (dd - from) / (to - from) * W, y = e => H - 6 * dpr - (e - lo) / (hi - lo) * (H - 30 * dpr);
      const px = x(d), ip = Math.min(i1, Math.floor(d / S));
      for (const [a, b] of (covered && covered.length ? covered : [[0, d]])) {   // ridden parts in green
        const ia = Math.max(i0, Math.floor(a / S)), ib = Math.min(i1, Math.ceil(b / S)); if (ib <= ia) continue;
        ctx.beginPath(); ctx.moveTo(x(ia * S), H); for (let i = ia; i <= ib; i++) ctx.lineTo(x(i * S), y(pts[i][2])); ctx.lineTo(x(ib * S), H); ctx.closePath();
        ctx.fillStyle = 'rgba(60,207,122,.25)'; ctx.fill();
      }
      ctx.beginPath(); for (let i = i0; i <= ip; i++) ctx[i === i0 ? 'moveTo' : 'lineTo'](x(i * S), y(pts[i][2])); ctx.strokeStyle = '#3ccf7a'; ctx.lineWidth = 2 * dpr; ctx.stroke();
      ctx.beginPath(); for (let i = ip; i <= i1; i++) ctx[i === ip ? 'moveTo' : 'lineTo'](x(i * S), y(pts[i][2])); ctx.strokeStyle = '#93a4b1'; ctx.lineWidth = 1.5 * dpr; ctx.stroke();
      ctx.strokeStyle = '#2bb3ff'; ctx.lineWidth = 1.2 * dpr; ctx.beginPath(); ctx.moveTo(px, 18 * dpr); ctx.lineTo(px, H); ctx.stroke();
      ctx.fillStyle = '#2bb3ff'; ctx.beginPath(); ctx.arc(px, y(pts[ip][2]), 4.5 * dpr, 0, 7); ctx.fill();
      ctx.fillStyle = '#e8eef2'; ctx.font = `600 ${12 * dpr}px system-ui`;
      ctx.fillText(`${grade >= 0.5 ? '↗' : grade <= -0.5 ? '↘' : '→'} ${Math.abs(grade).toFixed(0)}%`, px + 6 * dpr, 14 * dpr);
      ctx.fillStyle = '#93a4b1'; ctx.font = `${11 * dpr}px system-ui`; ctx.fillText('+10 km', W - 50 * dpr, 14 * dpr);
    }
    async function stopRide() {
      if (!confirm('Stop the ride?')) return;
      const r = await api('/api/ride/stop', { method: 'POST', body: {} });
      modal(`<h2>Nice ride! 🚴</h2><p>${km(r.distance_m || 0)} km · ${Math.round((r.energy_j || 0) / 1000)} kJ (${fmtKwh(r.energy_j || 0)})${r.completed ? '<br><b>Journey completed! 🎉</b>' : ''}</p>
        <div id="rstrava"></div><div id="rsugg"></div><div class="row"><a class="btn primary" href="#home">Back to my journeys</a><a class="btn" href="#stats">My stats</a></div>`, m => {
          const sb = m.querySelector('#rstrava');
          if (me.strava_connected && r.rideId && (r.distance_m || 0) > 100) {
            if (me.strava_auto) sb.innerHTML = '<p class="muted">⬆️ Uploading to Strava automatically…</p>';
            else {
              sb.innerHTML = `<div class="sugg-item" style="border-color:rgba(252,76,2,.5);background:rgba(252,76,2,.08)"><div><b>Upload this ride to Strava?</b></div>
                <div class="row"><button class="btn small strava" id="sy">Upload</button><button class="btn small" id="sn">No thanks</button></div></div>`;
              sb.querySelector('#sn').onclick = () => sb.innerHTML = '';
              sb.querySelector('#sy').onclick = async () => {
                sb.innerHTML = '<p class="muted">Uploading to Strava…</p>';
                try { const x = await api(`/api/rides/${r.rideId}/strava`, { method: 'POST' });
                  sb.innerHTML = x.activity_id ? `<p>✅ Uploaded – <a target="_blank" href="https://www.strava.com/activities/${x.activity_id}">view on Strava</a></p>` : '<p class="muted">Strava is still processing it – it will show up shortly.</p>'; }
                catch (e) { sb.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
              };
            }
          }
          loadSuggestions(m.querySelector('#rsugg'), async (k, v, b) => { const body = k === 'ftp' ? { ftp: v } : { max_hr: v }; Object.assign(me, await api('/api/me', { method: 'PUT', body })); b.textContent = 'Saved ✓'; b.disabled = true; });
        });
    }
    view = { onLive: () => render() };
    render();
    cleanup.push(() => { document.body.classList.remove('riding', 'watching'); rider && rider.stop(); lm && lm.remove(); });
  };

  // ---------------- NEW journey: library + route builder
  views.new = async () => {
    const main = $('#main');
    main.innerHTML = '<p class="muted">Loading…</p>';
    const [mine, all] = await Promise.all([api('/api/journeys'), api('/api/routes')]);
    const joined = new Map(mine.map(j => [j.route_id, j.id]));
    main.innerHTML = `<div class="row" style="margin-bottom:10px"><a href="#home" class="muted">← My journeys</a></div>
      <h2>Start a new journey</h2>
      <div class="jgrid">${all.map(r => `<div class="jcard"><div class="jmap" data-route="${r.id}"></div><div class="jbody">
        <b>${esc(r.name)}</b><div class="muted">${km(r.distance_m)} km · ↑ ${Math.round(r.ascent_m)} m${r.creator ? ' · by ' + esc(r.creator) : ''}</div>
        ${r.riders.length ? `<div class="riders">${r.riders.sort((a, b) => b.distance_m - a.distance_m).slice(0, 4).map(x => chip(x.avatar, x.name, ' · ' + (x.distance_m / r.distance_m * 100).toFixed(0) + ' %')).join('')}</div>` : ''}
        <div class="row" style="margin-top:8px">${joined.has(r.id) ? `<a class="btn small" href="#journey/${joined.get(r.id)}">Open</a>` : `<button class="btn primary small" data-join="${r.id}">Join</button>`}
          ${r.can_delete ? `<span class="spacer"></span><button class="btn small danger" data-delroute="${r.id}" data-n="${r.riders.filter(x => !x.mine).length}" data-name="${esc(r.name)}">Delete route</button>` : ''}</div></div></div>`).join('')}</div>
      <div class="card" style="margin-top:18px;max-width:760px"><h2>Create your own route</h2>
        <p class="muted">Search for a start and a destination. Add stops to choose the way. You can save as many journeys as you like.</p>
        <div id="wps"></div>
        <div class="row" style="margin:8px 0"><button class="btn small" id="addStop">+ Add stop</button><span class="spacer"></span>
          <label class="muted"><input type="radio" name="prof" value="bike" checked> Bike-friendly roads</label><label class="muted"><input type="radio" name="prof" value="roads"> Main roads</label></div>
        <div class="row"><input id="rname" placeholder="Name (optional)" style="flex:1"><button class="btn primary" id="create">Create journey</button></div>
        <p id="cmsg" class="muted"></p>
        <div class="row" style="border-top:1px solid var(--line);padding-top:12px;margin-top:6px"><span class="muted">…or import a route from a GPX file (Strava, Garmin, Komoot, race sites)</span><span class="spacer"></span>
          <label class="btn small" style="cursor:pointer">Import GPX<input type="file" id="gpx" accept=".gpx,application/gpx+xml,application/xml,text/xml" style="display:none"></label></div></div>`;
    const maps = [];
    for (const el of main.querySelectorAll('.jmap')) api('/api/routes/' + el.dataset.route).then(r => { if (r.points.length) maps.push(overviewMap(el, r.points, 0, {}, r.step)); else el.innerHTML = '<div class="building">Building route…</div>'; }).catch(() => {});
    cleanup.push(() => maps.forEach(m => m.remove()));
    main.querySelectorAll('[data-join]').forEach(b => b.onclick = async () => { const j = await api('/api/journeys', { method: 'POST', body: { route_id: +b.dataset.join } }); location.hash = '#journey/' + j.id; });
    main.querySelectorAll('[data-delroute]').forEach(b => b.onclick = () => deleteRoute(+b.dataset.delroute, b.dataset.name, +b.dataset.n, () => views.new()));
    const wps = [{ label: 'Start' }, { label: 'Destination' }];
    const relabel = () => wps.forEach((w, i) => w.label = i === 0 ? 'Start' : i === wps.length - 1 ? 'Destination' : 'Stop ' + i);
    const drawWps = () => {
      const box = main.querySelector('#wps');
      box.innerHTML = wps.map((w, i) => `<div style="margin-bottom:8px"><div class="row"><span class="muted" style="width:90px">${esc(w.label)}</span>
        <input data-i="${i}" placeholder="Search address or place…" autocomplete="off" value="${esc(w.title || '')}" style="flex:1">${w.label.startsWith('Stop') ? `<button class="btn small" data-rm="${i}">✕</button>` : ''}</div>
        <div class="searchres hidden" id="sr${i}"></div></div>`).join('');
      box.querySelectorAll('input').forEach(inp => {
        const i = +inp.dataset.i, sr = box.querySelector('#sr' + i);
        let t, res = [], sel = -1;
        const pick = k => { const r = res[k]; if (!r) return; Object.assign(wps[i], { name: r.name, place: r.place, lat: r.lat, lon: r.lon, title: r.label }); sr.classList.add('hidden'); inp.value = r.label;
          const nxt = box.querySelector(`input[data-i="${i + 1}"]`); if (nxt && !wps[i + 1].lat) nxt.focus(); };
        const hl = () => sr.querySelectorAll('[data-k]').forEach((d, k) => { d.classList.toggle('sel', k === sel); if (k === sel) { const pad = 6, top = d.offsetTop - pad, bot = d.offsetTop + d.offsetHeight + pad;
          if (top < sr.scrollTop) sr.scrollTop = top; else if (bot > sr.scrollTop + sr.clientHeight) sr.scrollTop = bot - sr.clientHeight; } });
        inp.oninput = () => { wps[i].lat = null; clearTimeout(t); t = setTimeout(async () => {   // waits until typing pauses (Nominatim: no search-as-you-type floods)
          if (inp.value.length < 3) return sr.classList.add('hidden');
          res = await api('/api/geocode?q=' + encodeURIComponent(inp.value)); sel = res.length ? 0 : -1;
          sr.innerHTML = res.map((r, k) => `<div data-k="${k}"><b>${esc(r.label)}</b><br><span class="muted">${esc(r.name)}</span></div>`).join('') || '<div class="muted">No match</div>';
          sr.classList.remove('hidden'); hl();
          sr.querySelectorAll('[data-k]').forEach(d => d.onmousedown = e => { e.preventDefault(); pick(+d.dataset.k); });
        }, 800); };
        inp.onkeydown = e => {
          if (sr.classList.contains('hidden') || !res.length) return;
          if (e.key === 'ArrowDown') { sel = Math.min(res.length - 1, sel + 1); hl(); e.preventDefault(); }
          else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); hl(); e.preventDefault(); }
          else if (e.key === 'Enter') { pick(Math.max(0, sel)); e.preventDefault(); }
          else if (e.key === 'Escape') sr.classList.add('hidden');
        };
        inp.onblur = () => setTimeout(() => sr.classList.add('hidden'), 150);
      });
      box.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { wps.splice(+b.dataset.rm, 1); relabel(); drawWps(); });
    };
    main.querySelector('#addStop').onclick = () => { wps.splice(wps.length - 1, 0, { label: 'Stop' }); relabel(); drawWps(); };
    main.querySelector('#create').onclick = async () => {
      const msg = main.querySelector('#cmsg');
      if (wps.some(w => w.lat == null)) return msg.textContent = 'Pick every place from the search results first.';
      msg.textContent = 'Starting…';
      try {
        const r = await api('/api/routes', { method: 'POST', body: { name: main.querySelector('#rname').value || undefined, profile: main.querySelector('input[name=prof]:checked').value,
          waypoints: wps.map(w => ({ name: w.name, label: w.title, place: w.place, lat: w.lat, lon: w.lon })) } });
        const js = await api('/api/journeys'); const j = js.find(x => x.route_id === r.id);
        location.hash = j ? '#journey/' + j.id : '#home';
      } catch (e) { msg.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
    };
    main.querySelector('#gpx').onchange = async e => {
      const f = e.target.files[0]; if (!f) return;
      const msg = main.querySelector('#cmsg'); msg.textContent = 'Importing ' + f.name + '…';
      try {
        const nm = main.querySelector('#rname').value || f.name.replace(/\.gpx$/i, '');
        const r = await fetch('/api/routes/gpx?name=' + encodeURIComponent(nm), { method: 'POST', headers: { 'Content-Type': 'application/gpx+xml' }, body: await f.text() });
        const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText);
        location.hash = '#journey/' + j.journey_id;
      } catch (err) { msg.innerHTML = `<span class="err">${esc(err.message)}</span>`; }
    };
    drawWps();
  };

  // ---------------- SCOREBOARD
  views.scoreboard = async (period = 'week') => {
    const main = $('#main');
    const [rows, routes] = await Promise.all([api('/api/scoreboard?period=' + period), api('/api/routes')]);
    const races = routes.filter(r => r.riders.length >= 2);
    main.innerHTML = `<div class="card"><div class="row"><h2>Scoreboard</h2><span class="spacer"></span>
      <div class="tabs">${[['week', 'Last 7 days'], ['month', 'Last 30 days'], ['all', 'All time']].map(([k, v]) => `<button class="btn small ${k === period ? 'on' : ''}" data-p="${k}">${v}</button>`).join('')}</div></div>
      <div style="overflow-x:auto"><table><tr><th>#</th><th>Rider</th><th class="num">Distance</th><th class="num">Time</th><th class="num">Energy</th><th class="num">Climbed</th><th class="num">Rides</th><th class="num">Max power</th><th class="num">Journeys done</th></tr>
      ${rows.map((r, i) => `<tr class="${r.id === me.id ? 'me' : ''}"><td>${i === 0 && r.distance_m > 0 ? '🏆' : i + 1}</td><td>${chip(r.avatar, r.name)}</td>
        <td class="num"><b>${km(r.distance_m)} km</b></td><td class="num">${hm(r.moving_s)}</td><td class="num">${Math.round(r.energy_j / 1000)} kJ<br><span class="muted">${fmtKwh(r.energy_j)}</span></td>
        <td class="num">${Math.round(r.ascent_m)} m</td><td class="num">${r.rides}</td><td class="num">${r.max_power ? r.max_power + ' W' : '–'}</td><td class="num">${r.journeys_done}</td></tr>`).join('')}</table></div></div>
      <div class="card" style="margin-top:14px"><h2>Races</h2>${races.length ? races.map(r => `<div class="journey"><div><b>${esc(r.name)}</b> <span class="muted">${km(r.distance_m)} km</span>
        <div class="riders">${r.riders.sort((a, b) => b.distance_m - a.distance_m).map((x, i) => ({ x, i })).reverse().map(({ x, i }) => chip(x.avatar, `${i + 1}. ${x.name}`, ` · ${x.status === 'completed' ? '🏁' : km(x.distance_m) + ' km'}`)).join('')}</div></div></div>`).join('')
        : '<p class="muted">A race starts when two or more people join the same route.</p>'}</div>`;
    main.querySelectorAll('[data-p]').forEach(b => b.onclick = () => views.scoreboard(b.dataset.p));
  };

  // ---------------- STATS
  function zoneBar(sec, names) {
    const tot = sec.reduce((a, b) => a + b, 0) || 1;
    return `<div class="zonebar">${sec.map((s, i) => `<div style="width:${s / tot * 100}%;background:${ZCOL[i]}" title="${names[i]}: ${hm(s)}">${s / tot > 0.08 ? 'Z' + (i + 1) : ''}</div>`).join('')}</div>
      <div class="legend">${names.map((n, i) => `<span><i style="background:${ZCOL[i]}"></i>${n}: ${hm(sec[i])} (${(sec[i] / tot * 100).toFixed(0)} %)</span>`).join('')}</div>`;
  }
  // max + median heart rate, speed and cadence (all rides, or one ride)
  const sensorTiles = x => !x ? '' : [['Power', x.power, 'W', 0], ['Heart rate', x.hr, 'bpm', 0], ['Speed', x.speed, 'km/h', 1], ['Cadence', x.cadence, 'rpm', 0]].map(([l, v, u, d]) =>
    `<div class="card"><h3>${l}</h3><div class="row" style="gap:22px;align-items:baseline">
      <div><div class="muted" style="font-size:12px">max</div><span style="font-size:26px;font-weight:800">${v && v.max != null ? (+v.max).toFixed(d) : '–'}</span> <span class="muted">${u}</span></div>
      <div><div class="muted" style="font-size:12px">median</div><span style="font-size:26px;font-weight:800">${v && v.median != null ? (+v.median).toFixed(d) : '–'}</span> <span class="muted">${u}</span></div></div></div>`).join('');
  const sensorsOf = samples => {
    const stat = a => { a = a.filter(v => v != null).sort((p, q) => p - q); return a.length ? { max: a[a.length - 1], median: a[Math.floor((a.length - 1) / 2)] } : { max: null, median: null }; };
    return { power: stat(samples.map(x => x.power > 0 ? x.power : null)), hr: stat(samples.map(x => x.hr > 30 ? x.hr : null)), speed: stat(samples.map(x => x.speed > 0.5 ? x.speed : null)), cadence: stat(samples.map(x => x.cadence > 0 ? x.cadence : null)) };
  };
  views.stats = async () => {
    const main = $('#main');
    const st = await api('/api/stats/me'); const t = st.totals;
    main.innerHTML = `<div class="grid cols3">
      ${[['Distance', km(t.distance_m) + ' km'], ['Ride time', hm(t.moving_s)], ['Energy', Math.round(t.energy_j / 1000) + ' kJ · ' + fmtKwh(t.energy_j)], ['Rides', t.rides], ['Climbed', Math.round(t.ascent_m) + ' m']]
        .map(([l, v]) => `<div class="card"><h3>${l}</h3><div style="font-size:26px;font-weight:800">${v}</div></div>`).join('')}</div>
      <div class="grid cols4" style="margin-top:14px">${sensorTiles(st.sensors)}</div>
      <div class="grid cols2" style="margin-top:14px">
        <div class="card"><h2>Distance per week</h2><canvas id="wk" height="200"></canvas></div>
        <div class="card"><h2>Time in zones</h2><h3>Heart rate (max ${st.max_hr} bpm)</h3>${zoneBar(st.hr_zones, HRZ)}<h3 style="margin-top:14px">Power (FTP ${st.ftp} W)</h3>${zoneBar(st.power_zones, PWZ)}
          <p class="muted" style="font-size:13px">Set your max heart rate and FTP under Profile to get correct zones.</p></div></div>
      <div class="card" style="margin-top:14px"><h2>Rides</h2><div style="overflow-x:auto"><table><tr><th>Date</th><th>Journey</th><th class="num">Distance</th><th class="num">Time</th><th class="num">Avg power</th><th class="num">Avg HR</th><th class="num">Energy</th></tr>
      ${st.rides.map(r => `<tr style="cursor:pointer" data-ride="${r.id}"><td>${new Date(r.started_at).toLocaleString()}</td><td>${esc(r.route_name || 'Free ride')}</td><td class="num">${km(r.distance_m)} km</td>
        <td class="num">${hm(r.moving_s)}</td><td class="num">${r.avg_power ? Math.round(r.avg_power) + ' W' : '–'}</td><td class="num">${r.avg_hr ? Math.round(r.avg_hr) : '–'}</td><td class="num">${Math.round(r.energy_j / 1000)} kJ</td></tr>`).join('') || '<tr><td class="muted">No rides yet</td></tr>'}</table></div></div>`;
    const c = new Chart(main.querySelector('#wk'), { type: 'bar', data: { labels: st.weeks.map(w => 'w' + String(w.wk).slice(4)), datasets: [{ data: st.weeks.map(w => +(w.distance_m / 1000).toFixed(1)), backgroundColor: '#3ccf7a', borderRadius: 4 }] },
      options: { plugins: { legend: { display: false } }, scales: { y: { ticks: { color: '#93a4b1' }, grid: { color: '#2c3a45' }, title: { display: true, text: 'km', color: '#93a4b1' } }, x: { ticks: { color: '#93a4b1' }, grid: { display: false } } } } });
    cleanup.push(() => c.destroy());
    main.querySelectorAll('[data-ride]').forEach(tr => tr.onclick = () => showRide(+tr.dataset.ride));
  };
  async function showRide(id) {
    const r = await api('/api/rides/' + id);
    const hz = typeof r.hr_zones === 'string' ? JSON.parse(r.hr_zones) : r.hr_zones, pz = typeof r.power_zones === 'string' ? JSON.parse(r.power_zones) : r.power_zones;
    modal(`<h2>${new Date(r.started_at).toLocaleString()}</h2><p class="muted">${km(r.distance_m)} km · ${hm(r.moving_s)} · ${Math.round(r.energy_j / 1000)} kJ (${fmtKwh(r.energy_j)}) · avg ${r.avg_power ? Math.round(r.avg_power) : '–'} W · max ${r.max_power || '–'} W${r.avg_hr ? ' · avg ' + Math.round(r.avg_hr) + ' bpm' : ''}</p>
      <div class="grid cols2 minitiles">${sensorTiles(sensorsOf(r.samples || []))}</div>
      <canvas id="rc" height="220"></canvas>
      ${hz && hz.some(x => x) ? `<h3 style="margin-top:10px">Heart-rate zones</h3>${zoneBar(hz, HRZ)}` : ''}${pz && pz.some(x => x) ? `<h3 style="margin-top:10px">Power zones</h3>${zoneBar(pz, PWZ)}` : ''}
      <div class="row" style="margin-top:10px"><button class="btn" id="cl">Close</button><span class="spacer"></span>
        ${r.strava_id ? `<a class="btn strava" target="_blank" href="https://www.strava.com/activities/${esc(r.strava_id)}">View on Strava</a>`
          : me.strava_connected && r.user_id === me.id ? `<button class="btn strava" id="sup">Upload to Strava</button>` : ''}<span id="smsg" class="muted"></span></div>`, m => {
      m.querySelector('#cl').onclick = closeModal;
      const sup = m.querySelector('#sup');
      if (sup) sup.onclick = async () => { sup.disabled = true; sup.textContent = 'Uploading…';
        try { const x = await api(`/api/rides/${r.id}/strava`, { method: 'POST' }); sup.outerHTML = x.activity_id ? `<a class="btn strava" target="_blank" href="https://www.strava.com/activities/${x.activity_id}">View on Strava</a>` : '<span class="muted">Strava is still processing it</span>'; }
        catch (e) { sup.disabled = false; sup.textContent = 'Upload to Strava'; m.querySelector('#smsg').textContent = e.message; } };
      const step = Math.max(1, Math.floor(r.samples.length / 600)), s = r.samples.filter((_, i) => i % step === 0);
      new Chart(m.querySelector('#rc'), { type: 'line', data: { labels: s.map(x => clock(x.t)), datasets: [
        { label: 'Power (W)', data: s.map(x => x.power), borderColor: '#3ccf7a', pointRadius: 0, borderWidth: 1.5, yAxisID: 'y' },
        { label: 'Heart rate (bpm)', data: s.map(x => x.hr), borderColor: '#ff4d8d', pointRadius: 0, borderWidth: 1.5, yAxisID: 'y1' }] },
        options: { interaction: { mode: 'index', intersect: false }, plugins: { legend: { labels: { color: '#e8eef2' } } },
          scales: { x: { ticks: { color: '#93a4b1', maxTicksLimit: 8 }, grid: { display: false } }, y: { ticks: { color: '#93a4b1' }, grid: { color: '#2c3a45' } }, y1: { position: 'right', ticks: { color: '#93a4b1' }, grid: { display: false } } } } });
    });
  }

  const stepper = (id, val, min, max, step, unit) => `<div class="stepper" data-min="${min}" data-max="${max}" data-step="${step}">
    <button type="button" class="st-btn" data-d="-1" aria-label="Decrease">−</button><input id="${id}" type="number" value="${val}" min="${min}" max="${max}" step="${step}"><span class="st-unit">${unit}</span>
    <button type="button" class="st-btn" data-d="1" aria-label="Increase">+</button></div>`;
  function wireSteppers(root) {
    root.querySelectorAll('.stepper').forEach(st => {
      const inp = st.querySelector('input'), step = +st.dataset.step, min = +st.dataset.min, max = +st.dataset.max;
      let t, iv;
      const bump = d => { const v = Math.max(min, Math.min(max, Math.round(((+inp.value || 0) + d * step) / step) * step)); inp.value = +v.toFixed(2); inp.dispatchEvent(new Event('change', { bubbles: true })); };
      st.querySelectorAll('.st-btn').forEach(b => {
        const stop = () => { clearTimeout(t); clearInterval(iv); };
        b.onpointerdown = e => { e.preventDefault(); bump(+b.dataset.d); t = setTimeout(() => iv = setInterval(() => bump(+b.dataset.d), 70), 400); };
        b.onpointerup = b.onpointerleave = stop;
      });
    });
  }
  async function loadSuggestions(box, onApply) {
    try {
      const sg = await api('/api/suggestions');
      const items = [];
      if (sg.ftp) items.push(`<div class="sugg-item"><div>💡 <b>Suggested FTP: ${sg.ftp.value} W</b> <span class="muted">(now ${sg.current_ftp} W)</span><div class="muted" style="font-size:13px">${esc(sg.ftp.basis)}, ${date(sg.ftp.date)}${sg.ftp.confidence === 'rough' ? ' · rough estimate' : ''}</div></div><button class="btn small primary" data-apply="ftp" data-v="${sg.ftp.value}">Use</button></div>`);
      if (sg.max_hr) items.push(`<div class="sugg-item"><div>❤️ <b>Your heart rate reached ${sg.max_hr.value} bpm</b> <span class="muted">(max set to ${me.max_hr})</span><div class="muted" style="font-size:13px">Raise your max heart rate so the zones are right</div></div><button class="btn small primary" data-apply="mhr" data-v="${sg.max_hr.value}">Use</button></div>`);
      if (!items.length && sg.ftp_estimate) items.push(`<div class="muted" style="font-size:13px;margin-bottom:10px">Your FTP looks right – estimate ${sg.ftp_estimate.value} W from ${esc(sg.ftp_estimate.basis)}.</div>`);
      if (!items.length) items.push('<div class="muted" style="font-size:13px;margin-bottom:10px">After a ride of 8+ minutes I can suggest an FTP from your power data (best: ride hard for 20 minutes).</div>');
      box.innerHTML = items.join('');
      box.querySelectorAll('[data-apply]').forEach(b => b.onclick = () => onApply(b.dataset.apply, +b.dataset.v, b));
    } catch {}
  }

  // ---------------- PROFILE
  let profileSave = () => {};
  views.profile = () => {
    const main = $('#main');
    const av = { ...me.avatar };
    main.innerHTML = `<div class="grid cols2">
      <div class="card"><h2>Your rider</h2><div class="riderbox" id="pv"></div>
        <h3 style="margin-top:12px">Character</h3><div class="avatar-grid" id="types"></div><div id="colors"></div></div>
      <div class="card"><h2>Settings</h2>
        <div id="sugg"></div>
        <div class="settings">
          <div class="set"><div><b>Weight</b><div class="muted">Used for realistic speed uphill</div></div>${stepper('w', me.weight_kg, 25, 200, 0.5, 'kg')}</div>
          <div class="set"><div><b>FTP</b><div class="muted">Functional threshold power – for power zones</div></div>${stepper('ftp', me.ftp, 50, 600, 5, 'W')}</div>
          <div class="set"><div><b>Max heart rate</b><div class="muted">For heart-rate zones</div></div>${stepper('mhr', me.max_hr, 120, 230, 1, 'bpm')}</div>
          <div class="set"><div><b>Heart-rate source</b></div><select id="hrs" class="nice"><option value="auto">Automatic (watch first, then strap)</option><option value="ant">My watch (ANT+)</option><option value="ble">The heart-rate strap (Bluetooth)</option></select></div>
          <div class="set col"><div><b>Hill feel</b> <span class="muted">– how much of the real grade the trainer gives you</span></div>
            <div class="row"><input id="hf" class="nice" type="range" min="0" max="100" value="${me.hill_feel}" style="flex:1"><b id="hfv" style="width:48px;text-align:right">${me.hill_feel}%</b></div></div>
          </div>
        <h2 style="margin-top:22px">Strava</h2><div id="strava"></div>
        <h2 style="margin-top:22px">AI coach</h2><div id="aicoach"></div></div></div>
      <div class="savebar" id="msg">Changes are saved automatically</div>`;
    main.querySelector('#hrs').value = me.hr_source;
    wireSteppers(main);
    const sv = main.querySelector('#strava');
    if (!me.strava_enabled) sv.innerHTML = '<p class="muted">Strava upload is not switched on yet (the admin needs to add a Strava API app).</p>';
    else if (me.strava_connected) {
      sv.innerHTML = `<div class="set"><div><b>Connected${me.strava_name ? ' as ' + esc(me.strava_name) : ''}</b><div class="muted">Rides are uploaded as virtual rides</div></div><button class="btn small" id="sdis">Disconnect</button></div>
        <label class="row" style="margin-top:10px;cursor:pointer"><input type="checkbox" id="sauto" ${me.strava_auto ? 'checked' : ''}> Upload every ride automatically when it ends</label>`;
      sv.querySelector('#sdis').onclick = async () => { if (confirm('Disconnect Strava?')) { await api('/api/strava', { method: 'DELETE' }); Object.assign(me, await api('/api/me')); views.profile(); } };
      sv.querySelector('#sauto').onchange = async e => { Object.assign(me, await api('/api/me', { method: 'PUT', body: { strava_auto: e.target.checked } })); };
    } else sv.innerHTML = `<p class="muted">Connect your own Strava account to upload your rides.</p><a class="btn strava" href="/auth/strava">Connect with Strava</a>`;
    const ac = main.querySelector('#aicoach');
    const liveTipsRow = `<label class="row" style="cursor:pointer"><input type="checkbox" id="livetips" ${me.live_tips !== 0 ? 'checked' : ''}> Tips from ${esc(me.coach_name || 'the coach')} on screen every 10 minutes while I ride</label>`;
    const wireLiveTips = () => { const c = ac.querySelector('#livetips'); if (c) c.onchange = async e => { Object.assign(me, await api('/api/me', { method: 'PUT', body: { live_tips: e.target.checked } })); }; };
    if (!me.coach_enabled) { ac.innerHTML = liveTipsRow + '<p class="muted" style="margin-top:8px">Ride summaries in Telegram are not switched on yet (the admin needs to add a Telegram bot).</p>'; wireLiveTips(); }
    else if (me.telegram_connected) {
      ac.innerHTML = `<div class="set"><div><b>Telegram connected${me.tg_name ? ' (' + esc(me.tg_name) + ')' : ''}</b><div class="muted">After each ride (5 min or more) you get a summary and gentle tips in your own chat</div></div><button class="btn small" id="tgdis">Disconnect</button></div>
        <label class="row" style="margin-top:10px;cursor:pointer"><input type="checkbox" id="coachon" ${me.coach_on ? 'checked' : ''}> Send me a summary after every ride</label>
        <div style="margin-top:6px">${liveTipsRow}</div>
        <div class="set" style="margin-top:8px"><div><b>Language</b></div><select id="coachlang" class="nice"><option value="en">English</option><option value="sv">Svenska</option></select></div>`;
      ac.querySelector('#coachlang').value = me.coach_lang || 'en'; wireLiveTips();
      ac.querySelector('#tgdis').onclick = async () => { if (confirm('Disconnect Telegram?')) { await api('/api/telegram', { method: 'DELETE' }); Object.assign(me, await api('/api/me')); views.profile(); } };
      ac.querySelector('#coachon').onchange = async e => { Object.assign(me, await api('/api/me', { method: 'PUT', body: { coach_on: e.target.checked } })); };
      ac.querySelector('#coachlang').onchange = async e => { Object.assign(me, await api('/api/me', { method: 'PUT', body: { coach_lang: e.target.value } })); };
    } else {
      ac.innerHTML = `${liveTipsRow}<div class="set" style="margin-top:8px"><div><b>Language</b></div><select id="coachlang" class="nice"><option value="en">English</option><option value="sv">Svenska</option></select></div>
        <p class="muted" style="margin-top:10px">Get a summary and gentle, safe tips after each ride, sent to your own Telegram chat (nobody else sees it).</p><button class="btn primary" id="tglink">Connect Telegram</button><p class="muted hidden" id="tghint" style="margin-top:8px">Press <b>Start</b> in Telegram, then come back here.</p>`;
      wireLiveTips(); ac.querySelector('#coachlang').value = me.coach_lang || 'en';
      ac.querySelector('#coachlang').onchange = async e => { Object.assign(me, await api('/api/me', { method: 'PUT', body: { coach_lang: e.target.value } })); };
      ac.querySelector('#tglink').onclick = async () => {
        const w = window.open('', '_blank');
        try { const r = await api('/api/telegram/link', { method: 'POST' }); if (w) w.location = r.url; else location.href = r.url; ac.querySelector('#tghint').classList.remove('hidden');
          const poll = setInterval(async () => { if (!document.body.contains(ac)) return clearInterval(poll); const m = await api('/api/me'); if (m.telegram_connected) { clearInterval(poll); Object.assign(me, m); views.profile(); } }, 3000);
          cleanup.push(() => clearInterval(poll));
        } catch (e) { if (w) w.close(); alert(e.message); }
      };
    }
    loadSuggestions(main.querySelector('#sugg'), (k, v, b) => { main.querySelector('#' + k).value = v; b.textContent = 'Saved ✓'; b.disabled = true; profileSave(); });
    const pv = BJAvatar.AnimatedRider(main.querySelector('#pv'), av, 300); pv.update({ cadence: 70, speed: 25 });
    cleanup.push(() => pv.stop());
    const drawTypes = () => {
      main.querySelector('#types').innerHTML = Object.entries(BJAvatar.TYPES).map(([k, v]) => `<div class="avatar-opt ${av.type === k ? 'on' : ''}" data-t="${k}">${BJAvatar.riderSVG({ ...av, type: k }, 0.8, 0, 120)}<div>${v}</div></div>`).join('');
      main.querySelectorAll('[data-t]').forEach(d => d.onclick = () => { av.type = d.dataset.t; refresh(); });
      const parts = av.type === 'human' ? [['jersey', 'Jersey'], ['shorts', 'Shorts'], ['helmet', 'Helmet'], ['skin', 'Skin']] :
        av.type === 'robot' ? [['jersey', 'Lights'], ['helmet', 'Antenna']] : av.type === 'yeti' ? [['jersey', 'Strap'], ['helmet', 'Helmet']] : [['jersey', 'Scarf'], ['helmet', 'Helmet']];
      const skins = ['#ffdbac', '#f1c27d', '#e0ac69', '#c68642', '#8d5524', '#5c3a1e'];
      main.querySelector('#colors').innerHTML = parts.map(([k, l]) => `<h3 style="margin-top:12px">${l}</h3><div class="swatches">${(k === 'skin' ? skins : me.colors).map(c => `<div class="swatch ${av[k] === c ? 'on' : ''}" data-k="${k}" data-c="${c}" style="background:${c}"></div>`).join('')}</div>`).join('');
      const bk = av.bike = Object.assign({ frame: '#111111', accent: '#d32f2f', stripe: '#fafafa', text: 'LeBike' }, av.bike || {});
      const frames = ['#111111', '#ffffff', '#c62828', '#1565c0', '#2e7d32', '#f9a825', '#6a1b9a', '#ef6c00', '#00838f', '#9e9e9e'];
      const accents = ['#d32f2f', '#ffffff', '#111111', '#1e88e5', '#43a047', '#fdd835', '#8e24aa', '#fb8c00', '#00acc1', '#ec407a'];
      main.querySelector('#colors').innerHTML += `<h3 style="margin-top:16px">Bike</h3>
        <div class="muted" style="font-size:13px">Frame</div><div class="swatches">${frames.map(c => `<div class="swatch ${bk.frame === c ? 'on' : ''}" data-b="frame" data-c="${c}" style="background:${c}"></div>`).join('')}</div>
        <div class="muted" style="font-size:13px;margin-top:6px">Details</div><div class="swatches">${accents.map(c => `<div class="swatch ${bk.accent === c ? 'on' : ''}" data-b="accent" data-c="${c}" style="background:${c}"></div>`).join('')}</div>
        <div class="muted" style="font-size:13px;margin-top:6px">Stripes, fork and text</div><div class="swatches">${accents.map(c => `<div class="swatch ${bk.stripe === c ? 'on' : ''}" data-b="stripe" data-c="${c}" style="background:${c}"></div>`).join('')}</div>
        <div class="muted" style="font-size:13px;margin-top:6px">Text on the frame</div><input id="bktext" maxlength="14" value="${esc(bk.text)}" placeholder="e.g. LeBike">`;
      const mc = me.map_colors || { route: '#2bb3ff', done: '#3ccf7a' };
      const lineCols = ['#2bb3ff', '#00e5ff', '#ffffff', '#ffeb3b', '#ff9800', '#ff4081', '#b388ff', '#ff1744'];
      const doneCols = ['#3ccf7a', '#76ff03', '#00e676', '#ffeb3b', '#ff9800', '#ff4081', '#ffffff', '#00b0ff'];
      main.querySelector('#colors').innerHTML += `<h3 style="margin-top:16px">Map lines</h3>
        <div class="muted" style="font-size:13px">Route ahead</div><div class="swatches">${lineCols.map(c => `<div class="swatch ${mc.route === c ? 'on' : ''}" data-mc="route" data-c="${c}" style="background:${c}"></div>`).join('')}</div>
        <div class="muted" style="font-size:13px;margin-top:6px">Ridden</div><div class="swatches">${doneCols.map(c => `<div class="swatch ${mc.done === c ? 'on' : ''}" data-mc="done" data-c="${c}" style="background:${c}"></div>`).join('')}</div>
        <h3 style="margin-top:16px">Live map view</h3>
        <div class="row"><span class="muted" style="width:110px">Tilt</span><input type="range" class="nice" id="mpitch" min="0" max="70" step="5" value="${mc.pitch}" style="flex:1"><b id="mpitchv" style="width:110px;text-align:right">${mc.pitch}°</b></div>
        <div class="row" style="margin-top:6px"><span class="muted" style="width:110px">Default zoom</span><input type="range" class="nice" id="mzoom" min="13" max="18.5" step="0.5" value="${mc.zoom}" style="flex:1"><b id="mzoomv" style="width:110px;text-align:right">${mc.zoom}</b></div>
        <div class="row" style="margin-top:6px"><span class="muted" style="width:110px">Rider size</span><input type="range" class="nice" id="mrider" min="30" max="150" step="5" value="${mc.rider || 100}" style="flex:1"><b id="mriderv" style="width:110px;text-align:right">${mc.rider || 100} %</b></div>
        <div class="muted" style="font-size:12px">Rider size = how big your rider is at the default zoom; zooming out makes it smaller. Tilt 0° = straight from above. Zoom 16–17 shows the road around you, 14 a few kilometres.</div>`;
      const fillR = r => r.style.background = `linear-gradient(to right, var(--accent) ${(r.value - r.min) / (r.max - r.min) * 100}%, var(--line) ${(r.value - r.min) / (r.max - r.min) * 100}%)`;
      const pitchR = main.querySelector('#mpitch'), zoomR = main.querySelector('#mzoom'), riderR = main.querySelector('#mrider');
      [pitchR, zoomR, riderR].forEach(fillR);
      riderR.oninput = () => { main.querySelector('#mriderv').textContent = riderR.value + ' %'; fillR(riderR); };
      const tiltTxt = v => v == 0 ? '0° (from above)' : v + '°';
      main.querySelector('#mpitchv').textContent = tiltTxt(pitchR.value);
      pitchR.oninput = () => { main.querySelector('#mpitchv').textContent = tiltTxt(pitchR.value); fillR(pitchR); };
      zoomR.oninput = () => { main.querySelector('#mzoomv').textContent = zoomR.value; fillR(zoomR); };
      const saveView = () => { me.map_colors = { ...me.map_colors, pitch: +pitchR.value, zoom: +zoomR.value, rider: +riderR.value }; profileSave(); };
      pitchR.onchange = saveView; zoomR.onchange = saveView; riderR.onchange = saveView;
      main.querySelectorAll('[data-mc]').forEach(sw => sw.onclick = async () => {
        me.map_colors = { ...me.map_colors, [sw.dataset.mc]: sw.dataset.c };
        drawTypes(); profileSave();
      });
      main.querySelectorAll('.swatch:not([data-mc])').forEach(s => s.onclick = () => { if (s.dataset.b) bk[s.dataset.b] = s.dataset.c; else av[s.dataset.k] = s.dataset.c; refresh(); });
      const bt = main.querySelector('#bktext'); bt.oninput = () => { bk.text = bt.value; pv.update({ avatar: { ...av, bike: { ...bk } } }); };
    };
    const refresh = () => { pv.update({ avatar: { ...av, bike: { ...av.bike } } }); drawTypes(); profileSave(); };
    drawTypes();
    const hf = main.querySelector('#hf');
    const fill = () => hf.style.background = `linear-gradient(to right, var(--accent) ${hf.value}%, var(--line) ${hf.value}%)`;
    hf.oninput = () => { main.querySelector('#hfv').textContent = hf.value + '%'; fill(); }; fill();
    // everything on this page saves itself (debounced) – no Save button
    let saveT = null;
    const msg = t => { const m = main.querySelector('#msg'); if (m) m.innerHTML = t; };
    const saveAll = () => {
      clearTimeout(saveT); msg('Saving…');
      saveT = setTimeout(async () => {
        try {
          const u = await api('/api/me', { method: 'PUT', body: { avatar: av, weight_kg: +main.querySelector('#w').value, ftp: +main.querySelector('#ftp').value,
            max_hr: +main.querySelector('#mhr').value, hr_source: main.querySelector('#hrs').value, hill_feel: +hf.value, map_colors: me.map_colors } });
          Object.assign(me, u); $('#meName').innerHTML = chip(me.avatar, me.name); msg('All changes saved ✓');
        } catch (e) { msg(`<span class="err">Could not save: ${esc(e.message)}</span>`); }
      }, 600);
    };
    profileSave = saveAll;
    main.addEventListener('change', e => { if (e.target.matches('input, select')) saveAll(); });
    main.addEventListener('input', e => { if (e.target.id === 'bktext') saveAll(); });
  };


  // ---------------- ADMIN (backend settings + riders)
  views.admin = async () => {
    const main = $('#main');
    if (!me.is_admin) { main.innerHTML = '<p class="muted">Admins only.</p>'; return; }
    main.innerHTML = '<p class="muted">Loading…</p>';
    const [cfg, users] = await Promise.all([api('/api/admin/settings'), api('/api/admin/users')]);
    const st = cfg.status, dot = (ok, label) => `<span class="stat ${ok === true ? 'ok' : ok === false ? 'bad' : 'off'}">${label}</span>`;
    const groups = [...new Set(cfg.settings.map(x => x.group))];
    const field = x => `<div class="set"><div><b>${esc(x.label)}</b>${x.help ? `<div class="muted">${esc(x.help)}</div>` : ''}</div>
      <input data-key="${x.key}" ${x.secret ? 'type="password" autocomplete="new-password"' : ''} value="${x.secret ? '' : esc(x.value)}"
        placeholder="${x.secret ? (x.set ? '•••••• (saved – type to replace)' : 'not set') : ''}"></div>`;
    const status = { Routing: st.routing === null ? dot(null, 'using public brouter.de') : dot(st.routing, st.routing ? 'local server answers' : 'local server not answering'),
      'Home Assistant': dot(st.mqtt, st.mqtt ? 'MQTT connected' : 'MQTT not connected'), Strava: dot(st.strava, st.strava ? 'enabled' : 'not configured'),
      Chromecast: dot(st.cast, st.cast ? 'casting available' : 'catt missing') };
    main.innerHTML = `<h2>Admin</h2>
      <div class="grid cols2 admin">
        ${groups.map(g => `<div class="card"><div class="row"><h2 style="margin:0">${esc(g)}</h2><span class="spacer"></span>${status[g] || ''}</div>
          <div class="settings" style="margin-top:10px">${cfg.settings.filter(x => x.group === g).map(field).join('')}
          ${g === 'Strava' ? `<div class="muted" style="font-size:13px">Callback domain on Strava: <b>${esc(new URL(cfg.base_url).host)}</b></div>` : ''}</div></div>`).join('')}
        <div class="card"><h2>Login</h2><p class="muted">${cfg.auth_mode === 'oidc' ? `Users log in with OpenID Connect (<code>${esc(cfg.oidc)}</code>). New riders appear here after their first login. The login provider is set in <code>.env</code>.`
          : 'Profiles mode: riders pick themselves on the start page (protect it with the PIN above). Add OIDC_ISSUER to <code>.env</code> to use a real login provider.'}</p></div>
      </div>
      <div class="card" style="margin-top:14px" id="bikescard"></div>
      <div class="card" style="margin-top:14px"><div class="row"><h2 style="margin:0">Riders</h2><span class="spacer"></span>
        ${cfg.auth_mode === 'profiles' ? '<input id="nuname" placeholder="New rider name" maxlength="60"><button class="btn small primary" id="nuadd">Add rider</button>' : ''}</div>
        <div style="overflow-x:auto"><table style="margin-top:8px"><tr><th>Rider</th><th>Username</th><th class="num">Rides</th><th class="num">Distance</th><th>Strava</th><th>Admin</th><th></th></tr>
        ${users.map(u => `<tr data-u="${u.id}"><td>${chip(u.avatar, u.name)}</td><td class="muted">${esc(u.username)}</td><td class="num">${u.rides}</td><td class="num">${km(u.distance_m)} km</td>
          <td>${u.strava ? '✓' : ''}</td><td><input type="checkbox" data-adm ${u.admin ? 'checked' : ''} ${u.env_admin || u.id === me.id ? 'disabled title="Set in .env or yourself"' : ''}></td>
          <td style="white-space:nowrap"><button class="btn small" data-ren>Rename</button>${u.id !== me.id ? ' <button class="btn small danger" data-del>Delete</button>' : ''}</td></tr>`).join('')}</table></div></div>
      <div class="savebar"><span id="amsg">Change a setting and press Save – it applies at once, no restart.</span> <button class="btn primary small" id="asave" style="margin-left:10px">Save settings</button></div>`;
    main.querySelector('#asave').onclick = async () => {
      const body = {};
      main.querySelectorAll('[data-key]').forEach(i => { const x = cfg.settings.find(s => s.key === i.dataset.key); body[i.dataset.key] = x.secret && !i.value ? '__keep__' : i.value; });
      try { const r = await api('/api/admin/settings', { method: 'PUT', body }); main.querySelector('#amsg').textContent = r.changed.length ? `Saved ✓ (${r.changed.join(', ')})` : 'Nothing changed'; setTimeout(() => views.admin(), 1500); }
      catch (e) { main.querySelector('#amsg').innerHTML = `<span class="err">${esc(e.message)}</span>`; }
    };
    adminBikes(main.querySelector('#bikescard'), dot);
    const nu = main.querySelector('#nuadd');
    if (nu) nu.onclick = async () => { try { await api('/api/admin/users', { method: 'POST', body: { name: main.querySelector('#nuname').value } }); views.admin(); } catch (e) { alert(e.message); } };
    main.querySelectorAll('tr[data-u]').forEach(tr => {
      const id = +tr.dataset.u, u = users.find(x => x.id === id);
      const adm = tr.querySelector('[data-adm]'); adm.onchange = async () => { try { await api('/api/admin/users/' + id, { method: 'PUT', body: { is_admin: adm.checked } }); } catch (e) { alert(e.message); adm.checked = !adm.checked; } };
      tr.querySelector('[data-ren]').onclick = async () => { const n = prompt('New name', u.name); if (n) { try { await api('/api/admin/users/' + id, { method: 'PUT', body: { name: n } }); views.admin(); } catch (e) { alert(e.message); } } };
      const del = tr.querySelector('[data-del]'); if (del) del.onclick = async () => {
        if (!confirm(`Delete ${u.name} and all their rides and journeys? This cannot be undone.`)) return;
        try { await api('/api/admin/users/' + id, { method: 'DELETE' }); views.admin(); } catch (e) { alert(e.message); } };
    });
  };


  // ---- admin: bikes = a trainer + heart-rate device on a bridge; scan the bridge and pick devices from the list
  const scanned = {};   // bridge url -> devices found by the last scan
  async function adminBikes(card, dot) {
    let bikes;
    try { bikes = await api('/api/admin/bikes'); } catch (e) { card.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    // a device choice is stored as ANT+ id / Bluetooth address; -1 / "off" = not used on this bike
    const cur = (b, k) => { const ant = k === 'tr' ? b.ant_fe : b.ant_hr, ble = k === 'tr' ? b.ble_trainer : b.ble_hr;
      if (ant > 0) return 'ant:' + ant; if (ble && ble !== 'off' && ble !== 'auto') return 'ble:' + ble; if (ant === -1 && ble === 'off') return 'none'; return ''; };
    const toFields = (v, k) => { const [ant, ble] = k === 'tr' ? ['ant_fe', 'ble_trainer'] : ['ant_hr', 'ble_hr'];
      if (!v) return { [ant]: null, [ble]: null }; if (v === 'none') return { [ant]: -1, [ble]: 'off' };
      if (v.startsWith('ant:')) return { [ant]: +v.slice(4), [ble]: 'off' }; return { [ant]: -1, [ble]: v.slice(4) }; };
    const devLabel = d => `${d.label}${d.power != null ? ` – ${d.power} W now` : ''}${d.bpm ? ` – ${d.bpm} bpm now` : ''}`;
    const options = (b, k) => {
      const kind = k === 'tr' ? 'trainer' : 'heart_rate', v = cur(b, k), found = (scanned[b.bridge_url] || []).filter(d => d.kind === kind);
      const opts = [['', k === 'tr' ? 'First trainer found' : 'First heart-rate device found'],
        ...found.map(d => [d.protocol + ':' + d.id, devLabel(d)]), ['none', k === 'tr' ? 'No trainer' : 'None (use MQTT or nothing)']];
      if (v && !opts.some(o => o[0] === v)) opts.splice(1, 0, [v, (v.startsWith('ant:') ? 'ANT+ #' + v.slice(4) : 'Bluetooth ' + v.slice(4)) + ' (saved)']);
      return opts.map(([val, l]) => `<option value="${esc(val)}" ${val === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
    };
    const cadOptions = b => {   // cadence sensor: ANT+ 122 = cadence, 121 = speed + cadence, or Bluetooth CSC
      const v = b.cadence || '', found = (scanned[b.bridge_url] || []).filter(d => d.kind === 'cadence' || d.kind === 'speed_cadence')
        .map(d => [d.protocol === 'ant' ? `ant:${d.kind === 'cadence' ? 122 : 121}:${d.id}` : 'ble:' + d.id, d.label]);
      const opts = [['', "None – use the trainer's cadence"], ...found];
      if (v && !opts.some(o => o[0] === v)) opts.push([v, (v.startsWith('ant:') ? 'ANT+ cadence #' + v.split(':')[2] : 'Bluetooth ' + v.slice(4)) + ' (saved)']);
      return opts.map(([val, l]) => `<option value="${esc(val)}" ${val === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
    };
    const shared = url => bikes.filter(b => b.bridge_url === url).length > 1;
    card.innerHTML = `<div class="row"><h2 style="margin:0">Bikes</h2><span class="spacer"></span><button class="btn small primary" id="bkadd">+ Add bike</button></div>
      <p class="muted" style="margin-top:4px">Each bike is a trainer (and optionally a heart-rate device) on a bridge. Several bikes can share one bridge (one ANT+ stick handles up to 4).
      Press <b>Scan</b>, pedal the bike you want to identify – the trainer showing watts is that one.</p>
      ${bikes.map(b => { const st = b.status || {};
        return `<div class="bikeedit" data-b="${b.id}">
        <div class="row"><input data-f="name" value="${esc(b.name)}" maxlength="80" style="font-weight:600;max-width:220px"><span class="spacer"></span>
          ${dot(st.bridge, st.bridge ? 'bridge online' : 'bridge offline')} ${dot(st.trainer, st.trainer ? 'trainer' + (st.trainer_device ? ' #' + st.trainer_device : '') : 'trainer asleep')}
          ${dot(st.hr_ant || !!st.hr_mqtt, st.hr_ant ? 'heart rate' + (st.hr_device ? ' #' + st.hr_device : '') : st.hr_mqtt ? 'heart rate (MQTT)' : 'no heart rate')}
          ${st.cadence_sensor != null ? dot(st.cadence_sensor, st.cadence_sensor ? `cadence ${st.cadence_rpm ?? 0} rpm` : 'cadence sensor asleep') : ''}
          ${st.rider ? `<span class="stat ok">🚴 ${esc(st.rider.name)}</span>` : ''}</div>
        <div class="settings" style="margin-top:8px">
          <div class="set"><div><b>Bridge address</b><div class="muted">WebSocket of the bridge next to this bike, e.g. ws://192.168.1.50:8765</div></div><input data-f="bridge_url" value="${esc(b.bridge_url || '')}" placeholder="ws://…:8765"></div>
          <div class="set"><div><b>Trainer</b><div class="muted">${scanned[b.bridge_url] ? `${scanned[b.bridge_url].filter(d => d.kind === 'trainer').length} trainer(s) found` : 'Scan to list the trainers nearby'}</div></div><select data-f="tr">${options(b, 'tr')}</select></div>
          <div class="set"><div><b>Heart rate</b><div class="muted">${scanned[b.bridge_url] ? `${scanned[b.bridge_url].filter(d => d.kind === 'heart_rate').length} device(s) found` : 'Chest strap or watch broadcasting heart rate'}</div></div><select data-f="hr">${options(b, 'hr')}</select></div>
          <div class="set"><div><b>Cadence sensor</b><div class="muted">Optional – a sensor on the crank is more exact than the trainer's own cadence</div></div><select data-f="cad">${cadOptions(b)}</select></div>
          <div class="set"><div><b>Heart rate via MQTT</b><div class="muted">Optional topic with bpm (e.g. an ESPHome BLE client)</div></div><input data-f="hr_topic" value="${esc(b.hr_topic || '')}"></div>
          ${shared(b.bridge_url) && (!cur(b, 'tr') || !cur(b, 'hr')) ? '<p class="err" style="font-size:13px">Several bikes share this bridge: pick the exact trainer and heart-rate device, otherwise “first found” may pick the other bike’s.</p>' : ''}
        </div>
        <div class="row" style="margin-top:8px"><button class="btn small" data-scan>🔍 Scan for devices</button><span class="muted" data-msg></span><span class="spacer"></span>
          ${bikes.length > 1 ? '<button class="btn small danger" data-del>Delete bike</button>' : ''}</div></div>`; }).join('')}`;
    card.querySelector('#bkadd').onclick = async () => {
      try { await api('/api/admin/bikes', { method: 'POST', body: { name: 'Bike ' + (bikes.length + 1), bridge_url: bikes[0] ? bikes[0].bridge_url : '' } }); adminBikes(card, dot); } catch (e) { alert(e.message); }
    };
    card.querySelectorAll('.bikeedit').forEach(el => {
      const id = +el.dataset.b, b = bikes.find(x => x.id === id), msg = t => el.querySelector('[data-msg]').innerHTML = t;
      const save = async () => {
        const f = n => el.querySelector(`[data-f=${n}]`).value;
        const body = { name: f('name'), bridge_url: f('bridge_url'), hr_topic: f('hr_topic'), cadence: f('cad') || null, ...toFields(f('tr'), 'tr'), ...toFields(f('hr'), 'hr') };
        try { await api('/api/admin/bikes/' + id, { method: 'PUT', body }); Object.assign(b, body); msg('Saved ✓ – the bridge pairs with the new devices in a few seconds'); setTimeout(() => adminBikes(card, dot), 4000); }
        catch (e) { msg(`<span class="err">${esc(e.message)}</span>`); }
      };
      el.querySelectorAll('[data-f]').forEach(i => i.onchange = save);
      el.querySelector('[data-scan]').onclick = async e => {
        const url = el.querySelector('[data-f=bridge_url]').value.trim();
        if (!url) return msg('<span class="err">Enter the bridge address first</span>');
        e.target.disabled = true; let t = 15; msg(`Scanning… pedal the bikes and wear the strap (${t} s)`);
        const tm = setInterval(() => { t = Math.max(0, t - 1); msg(t ? `Scanning… pedal the bikes and wear the strap (${t} s)` : 'Collecting results…'); }, 1000);
        try { const r = await api('/api/admin/bridge-scan', { method: 'POST', body: { bridge_url: url } }); scanned[url] = r.devices || []; clearInterval(tm); adminBikes(card, dot); }
        catch (err) { clearInterval(tm); e.target.disabled = false; msg(`<span class="err">${esc(err.message)}</span>`); }
      };
      const del = el.querySelector('[data-del]');
      if (del) del.onclick = async () => { if (!confirm(`Delete ${b.name}? Its rides stay in the stats.`)) return;
        try { await api('/api/admin/bikes/' + id, { method: 'DELETE' }); adminBikes(card, dot); } catch (e) { alert(e.message); } };
    });
  }

  // ---- rider menu in the header: switch between riders who logged in on this device
  function setupMeMenu() {
    const btn = $('#meName'), box = $('#meMenu');
    const close = () => box.classList.add('hidden');
    btn.onclick = async e => {
      e.stopPropagation();
      if (!box.classList.contains('hidden')) return close();
      const acc = await api('/api/accounts').catch(() => []);
      const others = acc.filter(a => !a.current);
      box.innerHTML = `<div class="mm-head">${chip(me.avatar, me.name)}</div>
        <a href="#profile" class="mm-item">⚙️ My profile</a>
        ${others.length ? `<div class="mm-label">Switch rider</div>${others.map(a => `<button class="mm-item" data-sw="${a.id}">${chip(a.avatar, a.name)}${a.ready ? '' : '<span class="muted" style="font-size:12px"> · log in again</span>'}</button>`).join('')}` : ''}
        <button class="mm-item" id="mmAdd">➕ Log in as another rider</button>
        <a href="/auth/logout" class="mm-item">↩ Log out ${esc(me.name.split(' ')[0])}</a>`;
      box.classList.remove('hidden');
      box.querySelectorAll('a.mm-item').forEach(a => a.onclick = close);
      box.querySelectorAll('[data-sw]').forEach(b => b.onclick = () => switchTo(+b.dataset.sw));
      box.querySelector('#mmAdd').onclick = () => { location.href = me.auth_mode === 'oidc' ? '/auth/login?switch=1' : '/auth/login'; };
    };
    document.addEventListener('click', e => { if (!box.contains(e.target) && e.target !== btn) close(); });
  }
  async function switchTo(id) {
    const r = await api('/api/accounts/switch', { method: 'POST', body: { id } }).catch(() => ({ login: true }));
    if (r.login) location.href = me && me.auth_mode !== 'oidc' ? '/auth/login' : '/auth/login?switch=1';
    else { location.hash = '#home'; location.reload(); }
  }

  // ---------------- boot
  (async () => {
    try { me = await api('/api/me'); } catch { return; }
    $('#hdr').classList.remove('hidden');
    $('#meName').innerHTML = chip(me.avatar, me.name);
    if (me.is_admin) $('#navAdmin').classList.remove('hidden');
    setupMeMenu();
    live = await api('/api/live');
    connectWs();
    go();
  })();
})();
