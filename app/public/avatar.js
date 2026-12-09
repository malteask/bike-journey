// Rider + bike drawing (SVG): a road bike with configurable frame, detail and stripe colours and frame text.
(function () {
  const BB = [92, 108], RW = [46, 106], FW = [156, 106], WR = 29, CRANK = 13;
  const HIP = [82, 47];

  function ik(hip, foot, l1, l2, forward = 1) {
    const dx = foot[0] - hip[0], dy = foot[1] - hip[1];
    let d = Math.hypot(dx, dy); d = Math.min(d, l1 + l2 - 0.5);
    const a = Math.atan2(dy, dx);
    const b = Math.acos((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d));
    const ang = a - forward * b;
    return [hip[0] + l1 * Math.cos(ang), hip[1] + l1 * Math.sin(ang)];
  }

  function wheel(c, spokeRot) {
    let s = `<circle cx="${c[0]}" cy="${c[1]}" r="${WR}" fill="none" stroke="#151515" stroke-width="5"/>` +
            `<circle cx="${c[0]}" cy="${c[1]}" r="${WR - 3.5}" fill="none" stroke="#9e9e9e" stroke-width="1.5"/>`;
    for (let i = 0; i < 8; i++) {
      const a = spokeRot + i * Math.PI / 4;
      s += `<line x1="${c[0]}" y1="${c[1]}" x2="${(c[0] + (WR - 4) * Math.cos(a)).toFixed(1)}" y2="${(c[1] + (WR - 4) * Math.sin(a)).toFixed(1)}" stroke="#bdbdbd" stroke-width="0.6"/>`;
    }
    return s + `<circle cx="${c[0]}" cy="${c[1]}" r="2.5" fill="#616161"/>`;
  }

  const escT = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function bike(crankA, wheelA, bk) {
    bk = Object.assign({ frame: '#111111', accent: '#d32f2f', stripe: '#fafafa', text: 'LeBike' }, bk || {});
    const F = bk.frame, A = bk.accent, W = bk.stripe;
    const p1 = [BB[0] + CRANK * Math.cos(crankA), BB[1] + CRANK * Math.sin(crankA)];
    const p2 = [BB[0] - CRANK * Math.cos(crankA), BB[1] - CRANK * Math.sin(crankA)];
    const seatTop = [80, 56], head = [142, 54], headLow = [146, 70];
    let s = wheel(RW, wheelA) + wheel(FW, wheelA);
    s += `<line x1="${BB[0]}" y1="${BB[1]}" x2="${RW[0]}" y2="${RW[1]}" stroke="${A}" stroke-width="4" stroke-linecap="round"/>`; // chainstay
    s += `<line x1="${seatTop[0]}" y1="${seatTop[1] + 3}" x2="${RW[0]}" y2="${RW[1]}" stroke="${F}" stroke-width="3.5" stroke-linecap="round"/>`; // seat stay
    s += `<line x1="${BB[0]}" y1="${BB[1]}" x2="${seatTop[0]}" y2="${seatTop[1]}" stroke="${F}" stroke-width="5" stroke-linecap="round"/>`; // seat tube
    s += `<line x1="${seatTop[0]}" y1="${seatTop[1]}" x2="${head[0]}" y2="${head[1] + 2}" stroke="${F}" stroke-width="5.5" stroke-linecap="round"/>`; // top tube
    s += `<line x1="${seatTop[0] + 8}" y1="${seatTop[1] - 0.6}" x2="${head[0] - 6}" y2="${head[1] + 1.6}" stroke="${W}" stroke-width="1.6"/>`;
    s += `<line x1="${BB[0]}" y1="${BB[1]}" x2="${headLow[0]}" y2="${headLow[1]}" stroke="${F}" stroke-width="7.5" stroke-linecap="round"/>`; // down tube
    { // decal centred on the down tube
      const mx = (BB[0] + headLow[0]) / 2, my = (BB[1] + headLow[1]) / 2, ang = Math.atan2(headLow[1] - BB[1], headLow[0] - BB[0]) * 180 / Math.PI;
      const txt = escT(String(bk.text || '').slice(0, 14)), fs = Math.min(5.6, 46 / Math.max(1, String(bk.text || '').length) * 1.25);
      if (txt) s += `<text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" transform="rotate(${ang.toFixed(1)} ${mx.toFixed(1)} ${my.toFixed(1)})" text-anchor="middle" dominant-baseline="central" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="${fs.toFixed(1)}" fill="${W}">${txt}</text>`;
    }
    s += `<line x1="${head[0]}" y1="${head[1]}" x2="${headLow[0]}" y2="${headLow[1]}" stroke="${F}" stroke-width="6" stroke-linecap="round"/>`; // head tube
    s += `<line x1="${headLow[0]}" y1="${headLow[1]}" x2="${FW[0]}" y2="${FW[1]}" stroke="${W}" stroke-width="4" stroke-linecap="round"/>`; // fork
    s += `<line x1="${FW[0] - 3}" y1="${FW[1] - 9}" x2="${FW[0]}" y2="${FW[1]}" stroke="${A}" stroke-width="4" stroke-linecap="round"/>`;
    s += `<path d="M${head[0]} ${head[1]} L${head[0] + 7} ${head[1] - 5} L${head[0] + 13} ${head[1] - 4} q6 2 3 11 q-2 4 -6 3" fill="none" stroke="#111" stroke-width="3" stroke-linecap="round"/>`; // stem + drops
    s += `<rect x="${seatTop[0] - 1.5}" y="${seatTop[1] - 10}" width="3" height="10" fill="#222"/><path d="M68 45 L94 45 L90 48 L72 48 Z" fill="#111"/><path d="M84 45.3 L94 45.3 L91 47 L86 47 Z" fill="${A}"/>`; // seatpost + saddle
    s += `<circle cx="${BB[0]}" cy="${BB[1]}" r="9" fill="none" stroke="#424242" stroke-width="2.5"/>`; // chainring
    s += `<line x1="${BB[0]}" y1="${BB[1]}" x2="${RW[0]}" y2="${RW[1] - 6}" stroke="#757575" stroke-width="1"/>`;
    return { svg: s, p1, p2 };
  }

  function leg(hip, foot, l1, l2, thighCol, shinCol, w, shoe) {
    const knee = ik(hip, foot, l1, l2, 1);
    return `<path d="M${hip[0]} ${hip[1]} L${knee[0].toFixed(1)} ${knee[1].toFixed(1)}" stroke="${thighCol}" stroke-width="${w + 1.5}" stroke-linecap="round" fill="none"/>` +
           `<path d="M${knee[0].toFixed(1)} ${knee[1].toFixed(1)} L${foot[0].toFixed(1)} ${foot[1].toFixed(1)}" stroke="${shinCol}" stroke-width="${w}" stroke-linecap="round" fill="none"/>` +
           `<ellipse cx="${(foot[0] + 2).toFixed(1)}" cy="${(foot[1] + 0.5).toFixed(1)}" rx="5" ry="2.4" fill="${shoe}"/>`;
  }

  const riders = {
    human(av, back, front) {
      return {
        back: leg(HIP, back, 37, 38, av.shorts, av.skin, 5, '#111'),
        body: `<path d="M${HIP[0] - 4} ${HIP[1] + 2} L${HIP[0] + 4} ${HIP[1] - 6} L124 25 L131 31 L${HIP[0] + 8} ${HIP[1] + 3} Z" fill="${av.jersey}"/>` +
              `<path d="M${HIP[0] - 5} ${HIP[1] - 1} L${HIP[0] + 9} ${HIP[1] - 4} L${HIP[0] + 9} ${HIP[1] + 5} L${HIP[0] - 3} ${HIP[1] + 5} Z" fill="${av.shorts}"/>` +
              `<path d="M126 28 L140 38" stroke="${av.jersey}" stroke-width="5.5" stroke-linecap="round"/><path d="M140 38 L152 48" stroke="${av.skin}" stroke-width="4" stroke-linecap="round"/>` +
              `<circle cx="134" cy="19" r="7.5" fill="${av.skin}"/><path d="M125 18 q8 -12 18 -3 l2 2 q-9 -3 -20 1z" fill="${av.helmet}" stroke="#333" stroke-width="0.6"/>` +
              `<rect x="136" y="17" width="6" height="2.4" rx="1" fill="#222"/>`,
        front: leg(HIP, front, 37, 38, av.shorts, av.skin, 5.5, '#111'),
      };
    },
    duck(av, back, front) {
      const o = '#ff9800';
      return {
        back: leg([HIP[0] + 4, HIP[1]], back, 36, 39, o, o, 3, o),
        body: `<ellipse cx="96" cy="38" rx="22" ry="15" fill="#ffeb3b" transform="rotate(-20 96 38)"/>` +
              `<path d="M76 46 q-10 0 -8 -10 q6 4 12 4z" fill="#fdd835"/>` +
              `<path d="M104 33 q14 6 18 16" stroke="#fdd835" stroke-width="6" stroke-linecap="round" fill="none"/>` +
              `<path d="M120 50 L150 48" stroke="#fdd835" stroke-width="4" stroke-linecap="round"/>` +
              `<path d="M100 30 q12 -4 16 2 q-8 6 -16 2z" fill="${av.jersey}"/>` +
              `<circle cx="124" cy="18" r="10" fill="#ffeb3b"/><path d="M132 19 l12 2 l-12 4z" fill="${o}"/><circle cx="127" cy="15" r="1.8" fill="#111"/>` +
              `<path d="M114 15 q9 -14 20 -4 l1 2 q-10 -3 -21 2z" fill="${av.helmet}" stroke="#333" stroke-width="0.6"/>`,
        front: leg([HIP[0] + 4, HIP[1]], front, 36, 39, o, o, 3.2, o),
      };
    },
    yeti(av, back, front) {
      const f = '#8d6e63', fd = '#6d4c41';
      const fur = (cx, cy, rx, ry, rot) => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${f}" transform="rotate(${rot} ${cx} ${cy})"/>`;
      return {
        back: leg(HIP, back, 37, 38, fd, fd, 8, '#4e342e'),
        body: fur(103, 33, 27, 15, -24) + `<path d="M84 46 l-4 4 M92 48 l-2 5 M100 46 l0 5 M115 24 l4 -4 M106 22 l2 -5" stroke="${fd}" stroke-width="2"/>` +
              `<path d="M88 46 L122 20" stroke="${av.jersey}" stroke-width="4"/><path d="M95 41 l3 -2 M104 34 l3 -2 M113 27 l3 -2" stroke="#ffd54f" stroke-width="2.4"/>` +
              `<path d="M120 28 q14 6 30 20" stroke="${f}" stroke-width="9" stroke-linecap="round" fill="none"/>` +
              `<circle cx="132" cy="15" r="11" fill="${f}"/><ellipse cx="138" cy="18" rx="6" ry="5" fill="#a1887f"/><circle cx="134" cy="12" r="1.8" fill="#111"/>` +
              `<path d="M140 19 q2 2 0 3" stroke="#3e2723" stroke-width="1.2" fill="none"/>` +
              `<path d="M121 10 q10 -13 22 -3 l1 2 q-11 -4 -23 1z" fill="${av.helmet}" stroke="#333" stroke-width="0.6"/>`,
        front: leg(HIP, front, 37, 38, f, f, 8.5, '#4e342e'),
      };
    },
    robot(av, back, front) {
      const m = '#90a4ae', md = '#607d8b';
      return {
        back: leg(HIP, back, 37, 38, md, md, 4, '#37474f'),
        body: `<path d="M78 50 L86 36 L120 18 L130 30 L96 50 Z" fill="${m}" stroke="${md}" stroke-width="1.5"/>` +
              `<circle cx="100" cy="36" r="3" fill="${av.jersey}"/><circle cx="108" cy="31" r="3" fill="${av.jersey}"/><circle cx="116" cy="26" r="3" fill="${av.jersey}"/>` +
              `<path d="M124 26 L150 47" stroke="${md}" stroke-width="4.5" stroke-linecap="round"/>` +
              `<rect x="122" y="6" width="20" height="16" rx="3" fill="${m}" stroke="${md}" stroke-width="1.5"/><rect x="133" y="10" width="8" height="5" rx="1" fill="#00e5ff"/>` +
              `<line x1="128" y1="6" x2="126" y2="-2" stroke="${md}" stroke-width="1.5"/><circle cx="126" cy="-3" r="2" fill="${av.helmet}"/>`,
        front: leg(HIP, front, 37, 38, m, m, 4.5, '#37474f'),
      };
    },
    penguin(av, back, front) {
      const o = '#ff9800';
      return {
        back: leg([HIP[0] + 2, HIP[1]], back, 36, 39, '#212121', '#212121', 3.5, o),
        body: `<ellipse cx="102" cy="34" rx="24" ry="14" fill="#212121" transform="rotate(-24 102 34)"/>` +
              `<ellipse cx="106" cy="38" rx="17" ry="8" fill="#fafafa" transform="rotate(-24 106 38)"/>` +
              `<path d="M110 32 q20 6 40 16" stroke="#212121" stroke-width="5" stroke-linecap="round" fill="none"/>` +
              `<path d="M96 30 q12 -6 18 -2 q-8 8 -18 4z" fill="${av.jersey}"/>` +
              `<circle cx="128" cy="16" r="9.5" fill="#212121"/><circle cx="131" cy="16" r="5" fill="#fafafa"/><circle cx="132" cy="15" r="1.5" fill="#111"/><path d="M136 17 l8 2 l-8 2z" fill="${o}"/>` +
              `<path d="M118 13 q9 -13 20 -3 l1 2 q-10 -3 -21 1z" fill="${av.helmet}" stroke="#333" stroke-width="0.6"/>`,
        front: leg([HIP[0] + 2, HIP[1]], front, 36, 39, '#212121', '#212121', 3.8, o),
      };
    },
  };

  // Full rider-on-bike SVG markup. crank: pedal angle (rad), wheel: wheel rotation (rad)
  function riderSVG(avatar, crank = 0.6, wheelRot = 0, size = 200) {
    const av = Object.assign({ type: 'human', jersey: '#e53935', shorts: '#212121', helmet: '#ffffff', skin: '#f1c27d' }, avatar || {});
    const b = bike(crank, wheelRot, av.bike);
    const r = (riders[av.type] || riders.human)(av, b.p2, b.p1);
    const h = size * 0.7;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -8 200 148" width="${size}" height="${h}">` +
           r.back + b.svg + r.body + r.front + `</svg>`;
  }

  // Animated rider in a container element; call .update({cadence, speed}) to drive it.
  function AnimatedRider(el, avatar, size) {
    let crank = 0, wheelRot = 0, cad = 0, spd = 0, last = performance.now(), av = avatar, alive = true;
    function frame(t) {
      if (!alive) return;
      const dt = Math.min(0.1, (t - last) / 1000); last = t;
      crank += (cad / 60) * 2 * Math.PI * dt;
      wheelRot += (spd / 3.6) / 0.34 * dt;
      el.innerHTML = riderSVG(av, crank, wheelRot, size);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    return { update(o) { if (o.cadence != null) cad = o.cadence; if (o.speed != null) spd = o.speed; if (o.avatar) av = o.avatar; }, stop() { alive = false; } };
  }


  // ---------- rear view (seen from behind, for the heading-up live map)
  function riderBackSVG(avatar, crank = 0, size = 140) {
    const av = Object.assign({ type: 'human', jersey: '#e53935', shorts: '#212121', helmet: '#ffffff', skin: '#f1c27d' }, avatar || {});
    const bk = Object.assign({ frame: '#111111', accent: '#d32f2f', stripe: '#fafafa' }, av.bike || {});
    const T = av.type;
    const pal = {
      human: { thigh: av.shorts, shin: av.skin, shoe: '#111', body: av.jersey, arm: av.jersey, hand: av.skin, head: av.skin },
      duck: { thigh: '#ff9800', shin: '#ff9800', shoe: '#ff9800', body: '#ffeb3b', arm: '#fdd835', hand: '#fdd835', head: '#ffeb3b' },
      yeti: { thigh: '#6d4c41', shin: '#8d6e63', shoe: '#4e342e', body: '#8d6e63', arm: '#8d6e63', hand: '#6d4c41', head: '#8d6e63' },
      robot: { thigh: '#607d8b', shin: '#90a4ae', shoe: '#37474f', body: '#90a4ae', arm: '#607d8b', hand: '#607d8b', head: '#90a4ae' },
      penguin: { thigh: '#212121', shin: '#212121', shoe: '#ff9800', body: '#212121', arm: '#212121', hand: '#212121', head: '#212121' },
    }[T] || {};
    const legW = T === 'yeti' ? 9 : T === 'duck' || T === 'penguin' ? 4 : 6.5;
    // pedals seen from behind move up and down; the cranks are 180° apart
    const lf = [40, 112 + 12 * Math.sin(crank)], rf = [60, 112 - 12 * Math.sin(crank)];
    const knee = (hip, foot, out) => { const up = (foot[1] - 100) / 12; return [hip[0] + out * (5 + 3 * up), (hip[1] + foot[1]) / 2 - 6 - 6 * up]; };
    const lh = [44, 74], rh = [56, 74], lk = knee(lh, lf, -1), rk = knee(rh, rf, 1);
    const leg = (h, k, f) => `<path d="M${h[0]} ${h[1]} L${k[0].toFixed(1)} ${k[1].toFixed(1)}" stroke="${pal.thigh}" stroke-width="${legW + 2}" stroke-linecap="round"/>` +
      `<path d="M${k[0].toFixed(1)} ${k[1].toFixed(1)} L${f[0]} ${f[1].toFixed(1)}" stroke="${pal.shin}" stroke-width="${legW}" stroke-linecap="round"/>` +
      `<ellipse cx="${f[0]}" cy="${(f[1] + 3).toFixed(1)}" rx="4.5" ry="3" fill="${pal.shoe}"/>`;
    let g = '';
    g += `<ellipse cx="50" cy="139" rx="16" ry="3" fill="rgba(0,0,0,.35)"/>`;                                   // shadow
    g += `<rect x="46.5" y="86" width="7" height="54" rx="3.5" fill="#151515"/><rect x="49.2" y="90" width="1.6" height="46" fill="#9e9e9e"/>`; // rear wheel
    g += `<path d="M50 112 L42 80 M50 112 L58 80" stroke="${bk.frame}" stroke-width="3.2" stroke-linecap="round"/>`; // seat stays
    g += `<rect x="47.5" y="104" width="5" height="10" rx="1.5" fill="${bk.accent}"/>`;                              // hub / derailleur
    g += `<line x1="38" y1="112" x2="62" y2="112" stroke="#555" stroke-width="2"/>`;                                // bottom bracket axle hint
    g += leg(lh, lk, lf) + leg(rh, rk, rf);
    g += `<path d="M40 80 Q50 76 60 80 L58 74 L42 74 Z" fill="#111"/>`;                                                // saddle
    g += `<path d="M18 66 Q22 62 30 64 L70 64 Q78 62 82 66" stroke="#111" stroke-width="3.5" fill="none" stroke-linecap="round"/>`;
    if (T === 'human') {
      g += `<path d="M39 76 L61 76 L60 66 L40 66 Z" fill="${av.shorts}"/>`;
      g += `<path d="M36 40 Q50 34 64 40 L62 68 Q50 72 38 68 Z" fill="${av.jersey}"/><path d="M47 40 L53 40 L53 68 L47 68 Z" fill="rgba(255,255,255,.18)"/>`;
    } else if (T === 'duck') {
      g += `<ellipse cx="50" cy="56" rx="19" ry="21" fill="#ffeb3b"/><path d="M44 74 Q50 84 56 74 Z" fill="#fff59d"/><path d="M40 40 Q50 46 60 40 L60 44 Q50 50 40 44 Z" fill="${av.jersey}"/>`;
    } else if (T === 'yeti') {
      g += `<ellipse cx="50" cy="54" rx="22" ry="23" fill="#8d6e63"/><path d="M33 50 l-4 3 M66 50 l4 3 M38 70 l-3 4 M62 70 l3 4" stroke="#6d4c41" stroke-width="2"/><path d="M36 38 L64 70" stroke="${av.jersey}" stroke-width="4"/>`;
    } else if (T === 'robot') {
      g += `<rect x="34" y="38" width="32" height="34" rx="4" fill="#90a4ae" stroke="#607d8b" stroke-width="1.5"/><circle cx="43" cy="50" r="3" fill="${av.jersey}"/><circle cx="50" cy="50" r="3" fill="${av.jersey}"/><circle cx="57" cy="50" r="3" fill="${av.jersey}"/><rect x="42" y="58" width="16" height="8" rx="2" fill="#607d8b"/>`;
    } else if (T === 'penguin') {
      g += `<ellipse cx="50" cy="56" rx="19" ry="21" fill="#212121"/><path d="M40 40 Q50 46 60 40 L60 44 Q50 50 40 44 Z" fill="${av.jersey}"/>`;
    }
    // arms out to the bars, bars
    g += `<path d="M38 44 L25 64 M62 44 L75 64" stroke="${pal.arm}" stroke-width="${T === 'yeti' ? 8 : 5.5}" stroke-linecap="round"/>`;
    g += `<circle cx="25" cy="64.5" r="3" fill="${pal.hand}"/><circle cx="75" cy="64.5" r="3" fill="${pal.hand}"/>`;
    // head + helmet (seen from behind)
    if (T === 'robot') g += `<rect x="41" y="20" width="18" height="16" rx="3" fill="#90a4ae" stroke="#607d8b" stroke-width="1.5"/><line x1="50" y1="20" x2="50" y2="12" stroke="#607d8b" stroke-width="1.5"/><circle cx="50" cy="11" r="2.2" fill="${av.helmet}"/>`;
    else {
      g += `<rect x="46.5" y="34" width="7" height="6" fill="${pal.head}"/><circle cx="50" cy="29" r="10" fill="${pal.head}"/>`;
      if (T === 'duck') g += `<path d="M38 30 l-5 1 l5 2z M62 30 l5 1 l-5 2z" fill="#ff9800"/>`;
      g += `<path d="M38.5 30 Q38 16 50 15 Q62 16 61.5 30 Q50 26 38.5 30 Z" fill="${av.helmet}" stroke="rgba(0,0,0,.35)" stroke-width="0.7"/>`;
      g += `<path d="M44 18 L44 26 M50 16 L50 26 M56 18 L56 26" stroke="rgba(0,0,0,.25)" stroke-width="1.3"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 6 100 138" width="${size * 0.72}" height="${size}">${g}</svg>`;
  }

  function AnimatedRiderBack(el, avatar, size) {
    let crank = 0, cad = 0, last = performance.now(), av = avatar, alive = true;
    function frame(t) {
      if (!alive) return;
      const dt = Math.min(0.1, (t - last) / 1000); last = t;
      crank += (cad / 60) * 2 * Math.PI * dt;
      el.innerHTML = riderBackSVG(av, crank, size);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    return { update(o) { if (o.cadence != null) cad = o.cadence; if (o.avatar) av = o.avatar; }, stop() { alive = false; } };
  }

  window.BJAvatar = { riderBackSVG, AnimatedRiderBack, riderSVG, AnimatedRider, TYPES: { human: 'Human', duck: 'Duck', yeti: 'Snow Yeti', robot: 'Robot', penguin: 'Penguin' } };
})();
