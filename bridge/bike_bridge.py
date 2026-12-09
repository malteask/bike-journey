#!/usr/bin/env python3
"""
bike-bridge: trainer + heart rate <-> WebSocket bridge for Bike Journey.

ANT+ (USB stick): any FE-C smart trainer (tested with a Tacx Bushido Smart) and ANT+ heart rate.
Bluetooth LE (optional, see ble.py): FTMS trainers (with control), Cycling Power trainers (read only), HR straps.

- Talks raw USB to an ANTUSB2/ANTUSB-m stick (no openant: its channel handling dropped ~90 % of packets).
- Channel 0: FE-C trainer (device type 17, wildcard device number unless BIKE_FE_ID is set).
- Channel 1: heart rate (device type 120, wildcard unless BIKE_HR_ID is set).
- Several trainers: BIKES='[{"id":"guest","fe":1234,"hr":5678},{"id":"garage","fe":0}]' (max 4 per ANT+ stick).
  Commands take an optional "bike": "<id>" (default: the first bike); the live JSON has all bikes under "bikes".
- Optional cadence sensor per bike: "cad": "ant:122:<id>" | "ant:121:<id>" | "ble:<address>" (uses a spare ANT+ channel).
- WebSocket on :8765 broadcasts live JSON ~4 Hz and accepts control commands:
    {"cmd": "grade", "value": 5.0}            simulation mode, grade in %
    {"cmd": "erg", "watts": 150}              target power
    {"cmd": "resistance", "percent": 30}      basic resistance
    {"cmd": "wind", "speed_ms": 2.0}          wind (positive = headwind), used with grade
    {"cmd": "user", "weight_kg": 80, "bike_kg": 10}
    {"cmd": "scan", "seconds": 15}            list ANT+ and Bluetooth trainers / heart-rate devices nearby
    {"cmd": "configure", "bikes": [...]}      which device belongs to which bike (saved in bridge_config.json)
  A command may carry "req": <id>; the reply echoes it.
- GET http://<pi>:8765/health returns the same JSON as the live feed.
"""
import asyncio, json, logging, os, threading, time
import usb.core, usb.util
import websockets
from ble import Ble
from websockets.http11 import Response
from websockets.datastructures import Headers

log = logging.getLogger("bike-bridge")
logging.basicConfig(level=os.environ.get("LOGLEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")

NETKEY = [0xB9, 0xA5, 0x21, 0xFB, 0xBD, 0x72, 0xC3, 0x45]
FE_ID = int(os.environ.get("BIKE_FE_ID", "0"))
HR_ID = int(os.environ.get("BIKE_HR_ID", "0"))
PORT = int(os.environ.get("BIKE_PORT", "8765"))
ANT_ENABLE = os.environ.get("ANT_ENABLE", "auto")   # auto | on | off
STALE_S = 3.0          # data older than this counts as gone
RESEND_S = 2.0         # re-send the active control page this often (FE-C has no keep-alive)

EV = {1: "search_timeout", 2: "rx_fail", 3: "tx", 4: "rx_xfer_fail", 5: "tx_completed",
      6: "tx_failed", 7: "closed", 8: "rx_fail_go_search"}


class Ant:
    """Minimal ANT USB driver: one reader thread, message parsing, channel setup."""

    def __init__(self):
        self.dev = None
        self.buf = bytearray()
        self.lock = threading.Lock()

    def open(self):
        for pid in (0x1008, 0x1009):
            d = usb.core.find(idVendor=0x0FCF, idProduct=pid)
            if d: break
        if not d:
            raise RuntimeError("ANT USB stick not found")
        try:
            if d.is_kernel_driver_active(0): d.detach_kernel_driver(0)
        except Exception:
            pass
        d.set_configuration()
        intf = d.get_active_configuration()[(0, 0)]
        out = lambda e: usb.util.endpoint_direction(e.bEndpointAddress) == usb.util.ENDPOINT_OUT
        self.eo = usb.util.find_descriptor(intf, custom_match=out)
        self.ei = usb.util.find_descriptor(intf, custom_match=lambda e: not out(e))
        self.dev = d

    def send(self, mid, data):
        b = [0xA4, len(data), mid] + list(data)
        c = 0
        for x in b: c ^= x
        with self.lock:
            self.eo.write(bytes(b + [c]), timeout=500)

    def read(self, timeout=50):
        try:
            self.buf += bytes(self.ei.read(64, timeout=timeout))
        except usb.core.USBTimeoutError:
            pass
        out = []
        while True:
            while self.buf and self.buf[0] != 0xA4: self.buf.pop(0)
            if len(self.buf) < 4 or len(self.buf) < self.buf[1] + 4: break
            n = self.buf[1]
            out.append((self.buf[2], bytes(self.buf[3:3 + n])))
            self.buf = self.buf[n + 4:]
        return out

    def cmd(self, mid, data, t=1.0):
        """Send a config command and wait for its channel response (code 0 = OK)."""
        self.send(mid, data)
        end = time.time() + t
        while time.time() < end:
            for m, d in self.read():
                if m == 0x40 and len(d) >= 3 and d[1] == mid:
                    return d[2]
        return None

    def reset(self):
        self.send(0x4A, [0]); time.sleep(0.8); self.read(200)
        self.cmd(0x46, [0] + NETKEY)

    def scan(self, seconds=15):
        """Continuous scan mode: report every ANT+ device heard (device number + type). Closes all channels."""
        self.reset()
        self.cmd(0x42, [0, 0x00, 0]); self.cmd(0x51, [0, 0, 0, 0, 0]); self.cmd(0x45, [0, 57])
        self.cmd(0x66, [0, 0x01])           # enable extended messages
        self.cmd(0x6E, [0, 0x80])           # lib config: append channel id to every message
        self.cmd(0x5B, [0])                 # open in continuous (rx) scan mode
        found, end = {}, time.time() + seconds
        while time.time() < end:
            for mid, d in self.read(100):
                if mid in (0x4E, 0x4F) and len(d) >= 14 and d[9] & 0x80:
                    num, typ = d[10] | (d[11] << 8), d[12] & 0x7F
                    if typ in (17, 120, 11, 121, 122, 123) and num:
                        key = (typ, num); e = found.setdefault(key, {"device": num, "type": typ, "seen": 0})
                        e["seen"] += 1
                        if typ == 17 and d[1] == 0x19: e["power"] = d[6] | ((d[7] & 0x0F) << 8)
                        if typ == 120: e["bpm"] = d[8]
        self.send(0x4C, [0]); time.sleep(0.2); self.read(100)
        names = {17: "trainer", 120: "heart_rate", 11: "power_meter", 121: "speed_cadence", 122: "cadence", 123: "speed"}
        return [{"protocol": "ant", "kind": names[t], "id": n, "label": f"ANT+ {names[t].replace('_', ' ')} #{n}", **{k: v for k, v in e.items() if k in ("power", "bpm")}}
                for (t, n), e in sorted(found.items())]

    def open_channel(self, ch, dev_type, dev_num, period):
        self.cmd(0x4C, [ch], 0.3)   # close + unassign in case the stick kept old state
        self.cmd(0x41, [ch], 0.3)
        r = [self.cmd(0x42, [ch, 0x00, 0]),                                  # assign: bidirectional slave
             self.cmd(0x51, [ch, dev_num & 0xFF, dev_num >> 8, dev_type, 0]),  # channel id
             self.cmd(0x43, [ch, period & 0xFF, period >> 8]),
             self.cmd(0x45, [ch, 57]),
             self.cmd(0x44, [ch, 0xFF]),                                     # search timeout: infinite
             self.cmd(0x4B, [ch])]
        log.info("channel %d (type %d, dev %d) setup responses %s", ch, dev_type, dev_num, r)


class State:
    def __init__(self):
        self.d = {"trainer": {"connected": False, "device": None, "power": None, "cadence": None,
                              "speed_kmh": None, "fe_state": None, "accumulated_power": None},
                  "hr": {"connected": False, "device": None, "bpm": None, "source": "ant"},
                  "cadence": {"connected": False, "device": None, "rpm": None, "source": None},
                  "control": {"mode": "none", "value": None, "acked": False},
                  "ts": None}
        self.t_fe = 0.0
        self.t_hr = 0.0
        self.t_cad = 0.0
        self.lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            now = time.time()
            self.d["trainer"]["connected"] = now - self.t_fe < STALE_S
            self.d["hr"]["connected"] = now - self.t_hr < STALE_S
            if not self.d["hr"]["connected"]: self.d["hr"]["bpm"] = None
            self.d["cadence"]["connected"] = now - self.t_cad < 5.0
            if not self.d["cadence"]["connected"]: self.d["cadence"]["rpm"] = None
            if not self.d["trainer"]["connected"]:
                for k in ("power", "cadence", "speed_kmh"): self.d["trainer"][k] = None
            self.d["ts"] = round(now, 2)
            return json.loads(json.dumps(self.d))


# ---------- FE-C page builders
def p_erg(w):
    v = max(0, min(4000, int(w * 4)))
    return [0x31, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, v & 0xFF, v >> 8]

def p_grade(g, crr=0.004):
    v = int((max(-200, min(200, g)) + 200) / 0.01)
    return [0x33, 0xFF, 0xFF, 0xFF, 0xFF, v & 0xFF, v >> 8, max(0, min(254, int(crr / 0.00005)))]

def p_resistance(pct):
    return [0x30, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, max(0, min(200, int(pct * 2)))]


class Crank:
    """Cadence from crank revolution count + event time (1/1024 s), as sent by ANT+ and Bluetooth cadence sensors."""
    def __init__(self): self.last = None; self.rpm = 0.0; self.t_change = 0.0
    def update(self, revs, evt):
        now = time.time()
        if self.last is not None:
            dr, dt = (revs - self.last[0]) & 0xFFFF, ((evt - self.last[1]) & 0xFFFF) / 1024
            if dr and dt > 0:
                if dr < 20: self.rpm = dr / dt * 60   # ignore jumps after a gap
                self.t_change = now
        if now - self.t_change > 3: self.rpm = 0.0     # no new crank turn for 3 s = not pedalling
        self.last = (revs, evt)
        return round(self.rpm)


class Bike:
    """One trainer (+ heart rate) on this bridge. ANT+ channels: 2*i for FE-C, 2*i+1 for heart rate."""
    def __init__(self, idx, cfg):
        self.id = str(cfg.get("id") or ("default" if idx == 0 else f"bike{idx + 1}"))
        self.fe_id = int(cfg.get("fe", 0) or 0); self.hr_id = int(cfg.get("hr", 0) or 0)
        self.fe_ch, self.hr_ch = 2 * idx, 2 * idx + 1
        self.ble_trainer = cfg.get("ble_trainer", "off" if idx else os.environ.get("BLE_TRAINER", "auto"))
        self.ble_hr = cfg.get("ble_hr", "off" if idx else os.environ.get("BLE_HR", "auto"))
        # optional cadence sensor: "ant:122:<id>" (cadence), "ant:121:<id>" (speed + cadence) or "ble:<address>"
        cad = str(cfg.get("cad") or ""); self.cad_type = self.cad_id = 0; self.ble_cad = "off"; self.cad_ch = None
        if cad.startswith("ant:"):
            try: _, t, i = cad.split(":"); self.cad_type, self.cad_id = int(t), int(i)
            except ValueError: log.warning("bad cadence sensor %r", cad)
        elif cad.startswith("ble:"): self.ble_cad = cad[4:]
        self.crank = Crank()
        self.state = State()
        self.control_page = None; self.control_dirty = False; self.last_sent = 0.0
        self.wind = 0.0; self.weight = (75.0, 10.0); self.extra = None
        self.ble = None

    def p_wind(self):
        ws = int(max(-127, min(127, self.wind * 3.6))) + 127      # page 50: wind speed km/h (+headwind), Cw 0.51, drafting 1.0
        return [0x32, 0xFF, 0xFF, 0xFF, 0xFF, 51, ws, 100]

    def p_user(self):
        u = int(self.weight[0] / 0.01); b = int(self.weight[1] / 0.05)
        return [0x37, u & 0xFF, u >> 8, 0xFF, ((b & 0x0F) << 4) | 0x0F, b >> 4, 70, 0x00]

    def set_control(self, mode, page, value):
        with self.state.lock:
            self.state.d["control"] = {"mode": mode, "value": value, "acked": False}
        self.control_page = page; self.control_dirty = True
        log.info("[%s] control -> %s %s", self.id, mode, value)


CONFIG_FILE = os.environ.get("BRIDGE_CONFIG", os.path.join(os.path.dirname(os.path.abspath(__file__)), "bridge_config.json"))

def load_bikes():
    """Which trainer / heart-rate device belongs to which bike. Order of precedence:
    1. bridge_config.json – written when the app sends a configuration (admin page)
    2. BIKES='[{"id":"guest","fe":1234,"hr":5678},{"id":"garage","fe":1234,"ble_hr":"AA:BB:..."}]'
    3. one bike using BIKE_FE_ID / BIKE_HR_ID (0 = first device found)"""
    cfgs = None
    try:
        with open(CONFIG_FILE) as f: cfgs = json.load(f).get("bikes")
    except FileNotFoundError: pass
    except Exception as e: log.warning("bad %s: %s", CONFIG_FILE, e)
    if not cfgs:
        raw = os.environ.get("BIKES", "").strip()
        cfgs = json.loads(raw) if raw else [{"id": "default", "fe": FE_ID, "hr": HR_ID}]
    bikes = [Bike(i, c) for i, c in enumerate(cfgs[:4])]   # 8 ANT channels -> max 4 bikes
    free = list(range(7, 2 * len(bikes) - 1, -1))          # cadence sensors use the channels left over
    for b in bikes:
        if b.cad_type:
            if free: b.cad_ch = free.pop(0)
            else: log.warning("[%s] no free ANT+ channel for the cadence sensor", b.id)
    return bikes


class Bridge:
    def __init__(self):
        self.ant = Ant()
        self.bikes = load_bikes()
        self.by_ch = {}
        for b in self.bikes:
            self.by_ch[b.fe_ch] = (b, "fe"); self.by_ch[b.hr_ch] = (b, "hr")
            if b.cad_ch is not None: self.by_ch[b.cad_ch] = (b, "cad")
        self.stop = threading.Event()
        self.restart_ant = False; self.scan_request = None; self.scanning = False
        log.info("bikes: %s", ", ".join(f"{b.id} (FE {b.fe_id or 'any'}, HR {b.hr_id or 'any'})" for b in self.bikes))

    def apply_config(self):
        """Rebuild the bike list from the saved configuration. Runs on the asyncio loop; the ANT thread reopens its channels."""
        for b in self.bikes:
            if b.ble: b.ble.stop()
        bikes = load_bikes(); by_ch = {}
        for b in bikes:
            by_ch[b.fe_ch] = (b, "fe"); by_ch[b.hr_ch] = (b, "hr")
            if b.cad_ch is not None: by_ch[b.cad_ch] = (b, "cad")
            b.ble = Ble(b, hr_mode=b.ble_hr, tr_mode=b.ble_trainer, cad_mode=b.ble_cad); b.ble.start(self.loop)
        self.bikes, self.by_ch = bikes, by_ch
        self.restart_ant = True
        log.info("bikes now: %s", ", ".join(f"{b.id} (FE {b.fe_id or 'any'}, HR {b.hr_id or 'any'})" for b in self.bikes))

    async def scan(self, seconds):
        """ANT+ scan (on the ANT thread) and Bluetooth scan at the same time."""
        out, tasks = [], []
        if ANT_ENABLE != "off" and self.ant.dev is not None:
            fut = self.loop.create_future(); self.scan_request = (seconds, fut)
            tasks.append(asyncio.wait_for(fut, seconds + 15))
        from ble import scan_devices
        tasks.append(scan_devices(seconds))
        for r in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(r, list): out += r
            elif isinstance(r, dict) and r.get("error"): log.warning("scan: %s", r["error"])
        return out

    def bike(self, bid):
        return next((b for b in self.bikes if b.id == bid), self.bikes[0]) if bid else self.bikes[0]

    def handle_cmd(self, msg):
        b = self.bike(msg.get("bike"))
        c = msg.get("cmd")
        if c == "configure":
            cfgs = msg.get("bikes") or []
            if not cfgs: return {"error": "no bikes"}
            try:
                with open(CONFIG_FILE) as f:
                    if json.load(f).get("bikes") == cfgs: return {"ok": True, "unchanged": True}
            except Exception: pass
            with open(CONFIG_FILE, "w") as f: json.dump({"bikes": cfgs}, f, indent=1)
            log.info("configuration saved: %s", cfgs)
            self.apply_config()
            return {"ok": True}
        if c == "grade":
            b.set_control("grade", p_grade(float(msg["value"])), float(msg["value"])); self.ble_control(b, "grade", float(msg["value"]))
        elif c == "erg":
            b.set_control("erg", p_erg(float(msg["watts"])), float(msg["watts"])); self.ble_control(b, "erg", float(msg["watts"]))
        elif c == "resistance":
            b.set_control("resistance", p_resistance(float(msg["percent"])), float(msg["percent"]))
        elif c == "wind":
            b.wind = float(msg.get("speed_ms", 0)); b.extra = b.p_wind()
        elif c == "user":
            b.weight = (float(msg.get("weight_kg", 75)), float(msg.get("bike_kg", 10))); b.extra = b.p_user()
        else:
            return {"error": "unknown cmd"}
        return {"ok": True}

    def ble_control(self, b, mode, value):
        if b.ble and b.ble.ftms and getattr(self, "loop", None):
            asyncio.run_coroutine_threadsafe(b.ble.control(mode, value, b.wind), self.loop)

    # ---------- ANT worker thread
    def ant_loop(self):
        if ANT_ENABLE == "off":
            log.info("ANT+ disabled"); return
        warned = False
        while not self.stop.is_set():
            try:
                if self.ant.dev is None: self.ant.open()   # open the USB device once; after a scan / new config only the channels are rebuilt
                self.ant.reset()
                for b in self.bikes:
                    if b.fe_id >= 0: self.ant.open_channel(b.fe_ch, 17, b.fe_id, 8192)   # -1 = no ANT+ trainer on this bike
                    if b.hr_id >= 0: self.ant.open_channel(b.hr_ch, 120, b.hr_id, 8070)
                    if b.cad_ch is not None: self.ant.open_channel(b.cad_ch, b.cad_type, b.cad_id, 8102 if b.cad_type == 122 else 8086)
                    b.extra = None
                log.info("ANT ready, searching for %d trainer(s) and heart rate", len(self.bikes))
                self.restart_ant = False
                while not self.stop.is_set() and not self.restart_ant:
                    if self.scan_request:
                        secs, fut = self.scan_request; self.scan_request = None
                        try: res = self.ant.scan(secs)
                        except Exception as e: res = {"error": str(e)}
                        self.loop.call_soon_threadsafe(lambda: fut.done() or fut.set_result(res))
                        break                                   # reopen the normal channels
                    for mid, data in self.ant.read():
                        self.on_msg(mid, data)
            except Exception as e:
                if "not found" in str(e) and ANT_ENABLE == "auto":
                    if not warned: log.info("No ANT+ USB stick found – using Bluetooth only (checking again every 30 s)"); warned = True
                    time.sleep(30); continue
                log.warning("ANT loop error: %r, retrying in 5 s", e)
                try: usb.util.dispose_resources(self.ant.dev)
                except Exception: pass
                self.ant.dev = None
                time.sleep(5)

    def on_msg(self, mid, data):
        if mid in (0x4E, 0x4F) and len(data) >= 9:
            ch, p = data[0], data[1:9]
            if ch not in self.by_ch: return
            b, kind = self.by_ch[ch]; st = b.state
            if kind == "fe":
                with st.lock:
                    st.t_fe = time.time(); t = st.d["trainer"]
                    if p[0] == 0x19:
                        t["cadence"] = p[2]
                        t["accumulated_power"] = p[3] | (p[4] << 8)
                        t["power"] = p[5] | ((p[6] & 0x0F) << 8)
                        t["fe_state"] = (p[7] >> 4) & 0x07
                    elif p[0] == 0x10:
                        t["speed_kmh"] = round((p[4] | (p[5] << 8)) / 1000 * 3.6, 1)
                # our slot to transmit on this channel: pending control/extra pages
                now = time.time()
                if b.extra is not None:
                    self.ant.send(0x4F, [ch] + b.extra); b.extra = None
                elif b.control_page and (b.control_dirty or now - b.last_sent > RESEND_S):
                    self.ant.send(0x4F, [ch] + b.control_page)
                    b.last_sent = now; b.control_dirty = False
            elif kind == "cad":   # 122: cadence in bytes 4-7; 121 (speed + cadence): cadence in bytes 0-3
                evt, revs = (p[4] | (p[5] << 8), p[6] | (p[7] << 8)) if b.cad_type == 122 else (p[0] | (p[1] << 8), p[2] | (p[3] << 8))
                rpm = b.crank.update(revs, evt)
                with st.lock:
                    st.t_cad = time.time(); st.d["cadence"].update(rpm=rpm, device=b.cad_id, source="ant")
            else:
                with st.lock:
                    st.t_hr = time.time(); st.d["hr"]["bpm"] = p[7]; st.d["hr"]["source"] = "ant"
        elif mid == 0x40 and len(data) >= 3 and data[1] == 0x01:
            ch, code = data[0], data[2]
            if ch in self.by_ch:
                b, kind = self.by_ch[ch]
                if kind == "fe" and code == 5:
                    with b.state.lock: b.state.d["control"]["acked"] = True
                elif kind == "fe" and code == 6:
                    b.control_dirty = True   # retry on next slot
            if code == 7:  # channel closed -> reopen
                log.info("channel %d closed, reopening", ch)
                self.ant.cmd(0x4B, [ch])
        elif mid == 0x51 and len(data) >= 5:   # channel id response -> actual paired device number
            ch, num = data[0], data[1] | (data[2] << 8)
            if num and ch in self.by_ch:
                b, kind = self.by_ch[ch]
                with b.state.lock:
                    b.state.d["trainer" if kind == "fe" else "hr" if kind == "hr" else "cadence"]["device"] = num
                log.info("[%s] channel %d paired with device %d", b.id, ch, num)

    def learn_ids(self):
        """Ask the stick for the actual device numbers once paired (message 0x51 via request 0x4D)."""
        while not self.stop.is_set():
            time.sleep(5)
            for b in self.bikes:
                for ch, key, t in ((b.fe_ch, "trainer", "t_fe"), (b.hr_ch, "hr", "t_hr")):
                    with b.state.lock:
                        known = b.state.d[key]["device"]
                        live = time.time() - getattr(b.state, t) < STALE_S
                    if live and not known:
                        try: self.ant.send(0x4D, [ch, 0x51])
                        except Exception: pass

    # ---------- WebSocket
    def snapshot(self):
        """First bike at the top level (older apps), all bikes under "bikes"."""
        snaps = {b.id: b.state.snapshot() for b in self.bikes}
        out = dict(snaps[self.bikes[0].id]); out["bikes"] = snaps
        return out

    async def ws_handler(self, ws):
        log.info("client connected %s", ws.remote_address)
        async def answer(msg, reply):
            if isinstance(reply, dict) and msg.get("req"): reply["req"] = msg["req"]
            try: await ws.send(json.dumps({"reply": reply}))
            except websockets.ConnectionClosed: pass
        async def do_scan(msg):   # a scan takes ~15 s: don't hold up trainer commands meanwhile
            try:
                if self.scanning: reply = {"error": "a scan is already running"}
                else:
                    self.scanning = True
                    try: reply = {"ok": True, "devices": await self.scan(int(msg.get("seconds", 15)))}
                    finally: self.scanning = False
                reply["bikes"] = [{"id": b.id, "fe": b.fe_id, "hr": b.hr_id, "ble_trainer": b.ble_trainer, "ble_hr": b.ble_hr} for b in self.bikes]
            except Exception as e:
                reply = {"error": str(e)}
            await answer(msg, reply)
        async def reader():
            async for raw in ws:
                msg = {}
                try:
                    msg = json.loads(raw)
                    if msg.get("cmd") == "scan":
                        asyncio.create_task(do_scan(msg)); continue
                    reply = self.handle_cmd(msg)
                except Exception as e:
                    reply = {"error": str(e)}
                await answer(msg, reply)
        rt = asyncio.create_task(reader())
        try:
            while True:
                await ws.send(json.dumps(self.snapshot()))
                await asyncio.sleep(0.25)
        except websockets.ConnectionClosed:
            pass
        finally:
            rt.cancel()
            log.info("client disconnected")

    def http(self, conn, req):
        if req.path == "/health":
            body = json.dumps(self.snapshot()).encode()
            return Response(200, "OK", Headers([("Content-Type", "application/json"),
                                                ("Access-Control-Allow-Origin", "*")]), body)
        return None

    async def main(self):
        self.loop = asyncio.get_running_loop()
        for b in self.bikes:
            b.ble = Ble(b, hr_mode=b.ble_hr, tr_mode=b.ble_trainer, cad_mode=b.ble_cad); b.ble.start(self.loop)
        threading.Thread(target=self.ant_loop, daemon=True).start()
        threading.Thread(target=self.learn_ids, daemon=True).start()
        async with websockets.serve(self.ws_handler, "0.0.0.0", PORT, process_request=self.http):
            log.info("WebSocket on :%d", PORT)
            await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(Bridge().main())
