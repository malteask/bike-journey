// Climb coach: finds the climbs on a route and shows "get ready" / countdown / halfway / top messages with a small chime.
(function () {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  const MSG = {
    go: ["Let's go!", 'Attack! 💪', 'Here we go – find your rhythm!', 'Climb time!', 'Dig in!', "Show this hill who's boss!", 'Up we go! 🚀', 'Spin it up!'],
    half: ['Halfway there!', 'Halfway – keep it steady!', "50 % done – you've got this!", 'Half the hill is behind you!'],
    m100: ['100 m to the top!', 'Almost there – 100 m!', 'Final 100 m – push!'],
    m50: ['Last 50 m – empty the tank!', '50 m! Give it everything!', 'So close – 50 m!'],
    steep: ['💥 Steepest bit – {g} %! Keep spinning!', 'This is the hard part – {g} %! Stay strong 💪', '{g} % – grind it out!', 'Steepest section – {g} %! Shift down and keep going!'],
    top: ['Top! Well climbed 🎉', 'Summit reached! ⛰️', "That's how it's done! 🙌", 'Nailed it – enjoy the downhill!', 'King of the mountain! 👑', 'Hill conquered! 🏆'],
  };

  // ---- sound: tiny WebAudio chimes (unlocked on the first tap; Chromecast allows it directly)
  let ctx = null;
  const audio = () => { if (!ctx) { try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { ctx = null; } } if (ctx && ctx.state === 'suspended') ctx.resume(); return ctx; };
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev => window.addEventListener(ev, () => audio(), { once: true, passive: true }));
  function tone(freq, start, dur, vol = 0.18, type = 'sine') {
    const c = audio(); if (!c) return;
    const o = c.createOscillator(), g = c.createGain(), t = c.currentTime + start;
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur + 0.05);
  }
  const SOUNDS = {
    tick: () => tone(660, 0, 0.12, 0.14),
    go: () => { tone(784, 0, 0.18); tone(1047, 0.12, 0.35); tone(1319, 0.12, 0.35, 0.12); },
    ping: () => { tone(988, 0, 0.16); tone(1319, 0.1, 0.3); },
    warn: () => { tone(523, 0, 0.18); tone(659, 0.16, 0.25); },
    top: () => { [784, 988, 1175, 1568].forEach((f, i) => tone(f, i * 0.11, 0.3, 0.15)); },
    lead: () => { [523, 659, 784, 1047, 784, 1047].forEach((f, i) => tone(f, i * 0.13, i === 5 ? 0.6 : 0.22, 0.16, 'triangle')); },
  };

  // ---- climb detection on the stored route points [lat, lon, ele] with spacing route.step
  function findClimbs(route) {
    const S = route.step || 30, p = route.points, n = p.length, k = Math.max(1, Math.round(100 / S));
    if (n < k + 2) return [];
    const up = new Array(n).fill(false);
    for (let i = 0; i + k < n; i++) up[i] = (p[i + k][2] - p[i][2]) / (k * S) >= 0.03;
    const runs = []; let s = -1;
    for (let i = 0; i < n; i++) { if (up[i] && s < 0) s = i; if ((!up[i] || i === n - 1) && s >= 0) { runs.push([s, Math.min(n - 1, i - 1 + k)]); s = -1; } }
    const merged = [];
    for (const r of runs) { const last = merged[merged.length - 1]; if (last && (r[0] - last[1]) * S < 150) last[1] = r[1]; else merged.push([...r]); }
    const out = [];
    for (const [a, b] of merged) {
      const len = (b - a) * S, gain = p[b][2] - p[a][2], avg = gain / Math.max(1, len) * 100;
      if (len < 250 || avg < 4 || gain < 12) continue;
      let max = 0, maxAt = a; for (let i = a; i + k <= b; i++) { const g = (p[i + k][2] - p[i][2]) / (k * S) * 100; if (g > max) { max = g; maxAt = i; } }
      out.push({ start: a * S, end: b * S, len, gain, avg, max, maxAt: maxAt * S });
    }
    return out;
  }

  function Coach(root, opts = {}) {
    const card = document.createElement('div');
    card.className = 'coach hidden';
    root.appendChild(card);
    let climbs = [], fired = new Set(), hideT = null, mode = null, lastTick = null;
    let sound = (() => { try { return localStorage.getItem('bj_sound') !== 'off'; } catch { return true; } })();
    const play = k => { if (sound && SOUNDS[k]) try { SOUNDS[k](); } catch {} };
    function show(html, cls = '', ms = 0) {
      clearTimeout(hideT);
      card.className = 'coach ' + cls; card.innerHTML = html;
      if (ms) hideT = setTimeout(() => { card.classList.add('hidden'); mode = null; }, ms);
    }
    const fire = (id, html, cls, snd, ms = 4500) => { if (fired.has(id)) return; fired.add(id); mode = 'msg'; show(html, cls, ms); play(snd); };
    const desc = c => `${Math.round(c.len)} m at ${c.avg.toFixed(0)} % avg${c.max >= c.avg + 2 ? ` (max ${c.max.toFixed(0)} %)` : ''}`;

    return {
      setRoute(route, d = 0) {
        climbs = findClimbs(route); fired = new Set();
        for (const [i, c] of climbs.entries()) if (d > c.start) { ['warn', 'go'].forEach(e => fired.add(i + e)); if (d > c.start + c.len / 2) fired.add(i + 'half'); if (d > c.maxAt) { fired.add(i + 'steepwarn'); fired.add(i + 'steepnow'); } if (d > c.end - 100) fired.add(i + 'm100'); if (d > c.end - 50) fired.add(i + 'm50'); if (d > c.end) fired.add(i + 'top'); }
        return climbs;
      },
      // one-off message from outside (e.g. "you're #1 on the scoreboard")
      announce(html, cls = 'top', snd = 'lead', ms = 7000) { fire('ext' + Date.now(), html, cls, snd, ms); },
      setSound(on) { sound = on; try { localStorage.setItem('bj_sound', on ? 'on' : 'off'); } catch {} },
      soundOn: () => sound,
      update(d, speedKmh) {
        const v = Math.max(0.3, (speedKmh || 0) / 3.6);
        const i = climbs.findIndex(c => c.end > d - 40);
        if (i < 0) { if (mode === 'approach') { card.classList.add('hidden'); mode = null; } return; }
        const c = climbs[i], steep = c.avg >= 7 || c.max >= 9;
        const toStart = c.start - d;
        if (toStart > 0 && toStart <= 200) {
          const secs = toStart / v;
          if (!fired.has(i + 'warn')) { fired.add(i + 'warn'); play('warn'); }
          if (secs <= 5.2 && speedKmh > 1) {
            const n = Math.max(1, Math.ceil(secs));
            lastTick = i + ':' + n;   // no sound per second – only when a card appears
            mode = 'approach'; clearTimeout(hideT);
            card.className = 'coach count' + (steep ? ' steep' : ''); card.innerHTML = `<div class="cnum">${n}</div><div class="csub">${steep ? 'Steep climb' : 'Climb'} · ${desc(c)}</div>`;
          } else {
            mode = 'approach'; clearTimeout(hideT);
            card.className = 'coach' + (steep ? ' steep' : '');
            card.innerHTML = `<div class="ctitle">⛰️ Get ready – ${steep ? 'steep climb' : 'climb'} in ${Math.round(toStart)} m</div><div class="csub">${desc(c)} · +${Math.round(c.gain)} m</div>
              <div class="cbar"><div style="width:${(100 - toStart / 2).toFixed(0)}%"></div></div>`;
          }
          return;
        }
        if (d >= c.start && d < c.end) {
          fire(i + 'go', `<div class="ctitle big">${pick(MSG.go)}</div><div class="csub">${desc(c)}</div>`, 'go' + (steep ? ' steep' : ''), 'go', 3500);
          const left = c.end - d;
          const hasSteep = c.max >= Math.max(6, c.avg + 2) && c.maxAt > c.start + 60;
          if (hasSteep && d >= c.maxAt - 100 && d < c.maxAt) fire(i + 'steepwarn', `<div class="ctitle">⚠️ Steepest part in ${Math.max(10, Math.round((c.maxAt - d) / 10) * 10)} m – ${c.max.toFixed(0)} %</div>`, 'steep', 'warn', 3500);
          if (hasSteep && d >= c.maxAt && d < c.maxAt + 100) fire(i + 'steepnow', `<div class="ctitle big">${pick(MSG.steep).replace('{g}', c.max.toFixed(0))}</div>`, 'steep push', 'ping', 4000);
          if (d >= c.start + c.len / 2 && left > 110) fire(i + 'half', `<div class="ctitle">${pick(MSG.half)}</div><div class="csub">${Math.round(left)} m to the top</div>`, '', 'ping');
          if (left <= 100 && left > 50) fire(i + 'm100', `<div class="ctitle">${pick(MSG.m100)}</div>`, '', 'ping', 3500);
          if (left <= 50) fire(i + 'm50', `<div class="ctitle">${pick(MSG.m50)}</div>`, 'push', 'ping', 3500);
          return;
        }
        if (d >= c.end) fire(i + 'top', `<div class="ctitle big">${pick(MSG.top)}</div><div class="csub">+${Math.round(c.gain)} m climbed</div>`, 'top', 'top', 5000);
      },
    };
  }
  // the scoreboard "took first place" notice, for the rider themself or for people watching
  const ORD = ['', 'first', 'second', 'third'];
  Coach.leadHtml = (n, isMe, esc) => {
    const per = n.periods.length === 3 ? 'all lists' : n.periods.join(' and ');
    const r = n.rank || 1, place = ORD[r] || r + 'th', who = esc(n.name || '');
    const title = r === 1 ? `🏆 ${isMe ? "You're #1!" : who + ' takes the lead!'}` : `⬆️ ${isMe ? `You're #${r}!` : `${who} moves up to #${r}!`}`;
    return `<div class="ctitle big">${title}</div>
      <div class="csub">${isMe ? 'You just passed' : 'Just passed'} ${esc(n.passed || '')} – ${place} place for ${per}</div>`;
  };
  window.BJCoach = Coach;
  window.BJCoach.findClimbs = findClimbs;
})();
