// Heading-up live map (MapLibre GL): the map rotates and tilts around the rider, who is drawn as a fixed
// rear-view overlay near the bottom of the screen. Shared by the ride view and the TV view.
(function () {
  const STYLE = {
    version: 8,
    sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#0b1418' } },
      { id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -0.55, 'raster-brightness-max': 0.42, 'raster-contrast': 0.12, 'raster-fade-duration': 150 } },
    ],
  };
  const R = Math.PI / 180;
  const brg = (a, b) => { const y = Math.sin((b[1] - a[1]) * R) * Math.cos(b[0] * R), x = Math.cos(a[0] * R) * Math.sin(b[0] * R) - Math.sin(a[0] * R) * Math.cos(b[0] * R) * Math.cos((b[1] - a[1]) * R); return (Math.atan2(y, x) / R + 360) % 360; };
  const at = (route, d) => { const S = route.step || 30, p = route.points, x = Math.max(0, Math.min(d, route.distance_m)) / S, i = Math.min(p.length - 2, Math.floor(x)), f = Math.min(1, x - i), a = p[i], b = p[i + 1] || a; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };

  function LiveMap(el, opts = {}) {
    const riderY = opts.riderY || (() => el.clientHeight - 170);   // screen y (px) where the rider stands
    const map = new maplibregl.Map({ container: el, style: STYLE, center: opts.center || [15, 58.5], zoom: opts.zoom || 16.4, pitch: opts.pitch ?? 58,
      bearing: 0, attributionControl: false, maxPitch: 70, dragRotate: true, fadeDuration: 0 });
    map.addControl(new maplibregl.AttributionControl({ compact: false }), 'bottom-right');
    if (opts.zoomButtons !== false) map.addControl(new maplibregl.NavigationControl({ showCompass: false }), opts.zoomPos || 'bottom-right');
    let follow = true, bearing = null, route = null, markers = [], lastDone = 0, loaded = false, pending = [], riderMarker = null;
    map.on('dragstart', () => { follow = false; if (opts.onFollowChange) opts.onFollowChange(false); });
    // the rider follows the zoom: the chosen rider size at the chosen default zoom, smaller when zoomed out (about as fast as the map, 25 %..100 %, never bigger)
    const z0 = opts.zoom || 16.4, riderSize = opts.riderSize || 1; let riderBox = null;
    const scaleRider = () => { if (riderBox) riderBox.style.setProperty('--rs', (riderSize * Math.max(0.25, Math.min(1, Math.pow(2, (map.getZoom() - z0) * 0.9)))).toFixed(3)); };
    map.on('zoom', scaleRider);
    map.on('load', () => {
      map.addSource('route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addSource('done', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#05090b', 'line-width': 11, 'line-opacity': 0.6 } });
      map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': (opts.colors && opts.colors.route) || '#2bb3ff', 'line-width': 7, 'line-opacity': 0.9 } });
      map.addLayer({ id: 'done', type: 'line', source: 'done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': (opts.colors && opts.colors.done) || '#3ccf7a', 'line-width': 8 } });
      loaded = true; pending.forEach(f => f()); pending = [];
    });
    const whenLoaded = f => loaded ? f() : pending.push(f);
    const line = pts => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(p => [p[1], p[0]]) } });

    function padding() { const H = el.clientHeight, y = riderY(); return { top: Math.max(0, 2 * y - H), bottom: 0, left: 0, right: 0 }; }

    return {
      map,
      setRoute(r) { route = r; whenLoaded(() => map.getSource('route').setData(line(r.points))); },
      setOthers(list) {
        markers.forEach(m => m.remove());
        markers = list.map(x => {
          const div = document.createElement('div'); div.className = 'rider-pin';
          div.innerHTML = `${BJAvatar.riderSVG(x.avatar, 0.8, 0, opts.pinSize || 64)}<div class="lbl">${x.label}</div>`;
          return new maplibregl.Marker({ element: div, anchor: 'bottom' }).setLngLat([x.lon, x.lat]).addTo(map);
        });
      },
      // the rider is a marker on the map (upright, facing the screen) so it stays in place when the user pans
      setRider(elRider, pos) {
        riderMarker && riderMarker.remove();
        riderMarker = new maplibregl.Marker({ element: elRider, anchor: 'bottom', pitchAlignment: 'viewport', rotationAlignment: 'viewport' })
          .setLngLat(pos ? [pos.lon, pos.lat] : map.getCenter()).addTo(map);
        riderBox = elRider; scaleRider();
      },
      follow() { follow = true; if (opts.onFollowChange) opts.onFollowChange(true); },
      isFollowing: () => follow,
      update(d, pos, covered = null) {
        if (!route) return;
        // heading from the road ~25-120 m ahead, smoothed so the map turns calmly
        const target = brg(at(route, d), at(route, d + 120));
        if (bearing === null) bearing = target;
        else { let diff = ((target - bearing + 540) % 360) - 180; bearing = (bearing + diff * 0.12 + 360) % 360; }
        if (riderMarker) riderMarker.setLngLat([pos.lon, pos.lat]);
        if (follow) map.easeTo({ center: [pos.lon, pos.lat], bearing, padding: padding(), duration: 260, easing: t => t });
        const now = Date.now();
        if (now - lastDone > 1000) {
          lastDone = now;
          const S = route.step || 30, segs = covered && covered.length ? covered : [[0, d]];
          const lines = segs.map(([a, b]) => { const i0 = Math.floor(a / S), i1 = Math.min(route.points.length, Math.ceil(b / S) + 1); return route.points.slice(i0, i1).map(p => [p[1], p[0]]); }).filter(l => l.length > 1);
          whenLoaded(() => map.getSource('done').setData({ type: 'Feature', geometry: { type: 'MultiLineString', coordinates: lines } }));
        }
      },
      resize() { map.resize(); },
      remove() { markers.forEach(m => m.remove()); riderMarker && riderMarker.remove(); map.remove(); },
    };
  }
  window.BJLiveMap = LiveMap;
})();

// reload automatically when a new version of the app has been deployed (the ride itself lives on the server)
(() => { let build = null; setInterval(async () => { try { const b = (await (await fetch('/healthz', { cache: 'no-store' })).json()).build;
  if (build && b !== build) { if (window.BJPhone && BJPhone.busy()) return; location.reload(); } build = b; } catch {} }, 30000); })();   // not while phone sensors are connected (a reload drops Bluetooth)
