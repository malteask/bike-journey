"""
Optional Bluetooth LE side of the bike bridge (needs `bleak` and a working BlueZ / D-Bus on Linux).

- Heart rate:  standard Heart Rate service 0x180D (any chest strap or watch that broadcasts HR over BLE).
- Trainer:     FTMS 0x1826 (Fitness Machine: reads power/cadence/speed and *controls* ERG power + simulation grade)
               or Cycling Power 0x1818 (read only).

Environment:
  BLE_HR=auto|<address>|off        default: auto when bleak is installed
  BLE_TRAINER=auto|<address>|off   default: auto when bleak is installed
"""
import asyncio, logging, os, struct, time

log = logging.getLogger("bike-bridge.ble")

HR_SVC, HR_MEAS = "0000180d-0000-1000-8000-00805f9b34fb", "00002a37-0000-1000-8000-00805f9b34fb"
FTMS_SVC, FTMS_BIKE, FTMS_CP = "00001826-0000-1000-8000-00805f9b34fb", "00002ad2-0000-1000-8000-00805f9b34fb", "00002ad9-0000-1000-8000-00805f9b34fb"
CPS_SVC, CPS_MEAS = "00001818-0000-1000-8000-00805f9b34fb", "00002a63-0000-1000-8000-00805f9b34fb"
CSC_SVC, CSC_MEAS = "00001816-0000-1000-8000-00805f9b34fb", "00002a5b-0000-1000-8000-00805f9b34fb"

try:
    from bleak import BleakClient, BleakScanner
    HAVE_BLEAK = True
except Exception:  # pragma: no cover
    HAVE_BLEAK = False


def parse_hr(data: bytes):
    flags = data[0]
    return struct.unpack_from("<H", data, 1)[0] if flags & 0x01 else data[1]


def parse_ftms_bike(data: bytes):
    """Indoor Bike Data (0x2AD2) -> dict(speed_kmh, cadence, power)."""
    flags = struct.unpack_from("<H", data, 0)[0]; o = 2; out = {}
    if not flags & 0x0001: out["speed_kmh"] = struct.unpack_from("<H", data, o)[0] / 100; o += 2
    if flags & 0x0002: o += 2                     # average speed
    if flags & 0x0004: out["cadence"] = struct.unpack_from("<H", data, o)[0] / 2; o += 2
    if flags & 0x0008: o += 2                     # average cadence
    if flags & 0x0010: o += 3                     # total distance
    if flags & 0x0020: o += 2                     # resistance level
    if flags & 0x0040: out["power"] = struct.unpack_from("<h", data, o)[0]; o += 2
    return out


class CpsCadence:
    """Cadence from Cycling Power crank revolution data."""
    def __init__(self): self.last = None; self.rpm = None; self.t = 0
    def parse(self, data: bytes):
        flags = struct.unpack_from("<H", data, 0)[0]; out = {"power": struct.unpack_from("<h", data, 2)[0]}; o = 4
        if flags & 0x01: o += 1                   # pedal power balance
        if flags & 0x04: o += 2                   # accumulated torque
        if flags & 0x10: o += 6                   # wheel revolution data
        if flags & 0x20:
            revs, evt = struct.unpack_from("<HH", data, o)
            if self.last:
                dr, dt = (revs - self.last[0]) & 0xFFFF, ((evt - self.last[1]) & 0xFFFF) / 1024
                if dt > 0: self.rpm = dr / dt * 60; self.t = time.time()
            self.last = (revs, evt)
            if time.time() - self.t > 3: self.rpm = 0
            out["cadence"] = round(self.rpm or 0)
        return out


class Ble:
    def __init__(self, bike, hr_mode=None, tr_mode=None, cad_mode="off"):
        self.b = bike   # a Bike: has .state, .wind, .id
        self.hr_mode = (hr_mode if hr_mode is not None else os.environ.get("BLE_HR", "auto")).strip()
        self.tr_mode = (tr_mode if tr_mode is not None else os.environ.get("BLE_TRAINER", "auto")).strip()
        self.cad_mode = (cad_mode or "off").strip()
        self.ftms = None          # connected BleakClient with FTMS control
        self.cp_lock = asyncio.Lock()

    @property
    def enabled(self):
        return HAVE_BLEAK and (self.hr_mode != "off" or self.tr_mode != "off" or self.cad_mode != "off")

    async def find(self, svc, mode):
        if mode not in ("", "auto"):
            return mode
        devs = await BleakScanner.discover(timeout=8.0, service_uuids=[svc])
        return devs[0].address if devs else None

    # ---- heart rate
    async def hr_loop(self):
        while True:
            try:
                addr = await self.find(HR_SVC, self.hr_mode)
                if not addr: await asyncio.sleep(10); continue
                async with BleakClient(addr, timeout=15) as c:
                    log.info("BLE heart rate connected: %s", addr)
                    def on_hr(_, data):
                        st = self.b.state
                        with st.lock:
                            if time.time() - st.t_hr > 2 or st.d["hr"].get("source") == "ble":   # ANT+ HR wins if both
                                st.t_hr = time.time(); st.d["hr"].update(bpm=parse_hr(bytes(data)), source="ble", device=addr)
                    await c.start_notify(HR_MEAS, on_hr)
                    while c.is_connected: await asyncio.sleep(2)
            except Exception as e:
                log.info("BLE heart rate: %s – retrying", e)
            await asyncio.sleep(5)

    # ---- cadence sensor (Cycling Speed and Cadence 0x1816, crank data)
    async def cad_loop(self):
        while True:
            try:
                async with BleakClient(self.cad_mode, timeout=15) as c:
                    log.info("BLE cadence sensor connected: %s", self.cad_mode)
                    def on_csc(_, data):
                        data = bytes(data); flags = data[0]; o = 1
                        if flags & 0x01: o += 6                     # wheel revolutions (speed part)
                        if not flags & 0x02: return                 # no crank data in this message
                        revs, evt = struct.unpack_from("<HH", data, o)
                        rpm = self.b.crank.update(revs, evt); st = self.b.state
                        with st.lock:
                            st.t_cad = time.time(); st.d["cadence"].update(rpm=rpm, device=self.cad_mode, source="ble")
                    await c.start_notify(CSC_MEAS, on_csc)
                    while c.is_connected: await asyncio.sleep(2)
            except Exception as e:
                log.info("BLE cadence sensor: %s – retrying", e)
            await asyncio.sleep(5)

    # ---- trainer (FTMS preferred, Cycling Power as read-only fallback)
    async def trainer_loop(self):
        while True:
            try:
                addr = await self.find(FTMS_SVC, self.tr_mode)
                kind = "ftms"
                if not addr and self.tr_mode in ("", "auto"):
                    addr = await self.find(CPS_SVC, "auto"); kind = "cps"
                if not addr: await asyncio.sleep(10); continue
                async with BleakClient(addr, timeout=15) as c:
                    svcs = [s.uuid for s in c.services]
                    kind = "ftms" if FTMS_SVC in svcs else "cps"
                    log.info("BLE trainer connected (%s): %s", kind, addr)
                    cad = CpsCadence()
                    def on_data(_, data):
                        vals = parse_ftms_bike(bytes(data)) if kind == "ftms" else cad.parse(bytes(data))
                        st = self.b.state
                        with st.lock:
                            st.t_fe = time.time(); t = st.d["trainer"]
                            t.update({k: (round(v, 1) if k == "speed_kmh" else round(v)) for k, v in vals.items()})
                            t["device"] = addr; t["fe_state"] = 3
                    if kind == "ftms":
                        await c.start_notify(FTMS_CP, lambda _, d: None)            # control point indications
                        await c.start_notify(FTMS_BIKE, on_data)
                        await c.write_gatt_char(FTMS_CP, bytes([0x00]), response=True)   # request control
                        await c.write_gatt_char(FTMS_CP, bytes([0x07]), response=True)   # start / resume
                        self.ftms = c
                    else:
                        await c.start_notify(CPS_MEAS, on_data)
                    while c.is_connected: await asyncio.sleep(2)
            except Exception as e:
                log.info("BLE trainer: %s – retrying", e)
            self.ftms = None
            await asyncio.sleep(5)

    async def control(self, mode, value, wind_ms=0.0):
        """Send ERG target power or simulation grade to an FTMS trainer."""
        c = self.ftms
        if not c or not c.is_connected: return False
        if mode == "erg":
            msg = bytes([0x05]) + struct.pack("<h", int(max(0, min(2000, value))))
        elif mode == "grade":
            msg = bytes([0x11]) + struct.pack("<hhBB", int(wind_ms * 1000), int(max(-40, min(40, value)) * 100), 40, 51)
        else:
            return False
        async with self.cp_lock:
            try:
                await c.write_gatt_char(FTMS_CP, msg, response=True)
                with self.b.state.lock: self.b.state.d["control"]["acked"] = True
                return True
            except Exception as e:
                log.info("FTMS control failed: %s", e); return False

    def start(self, loop):
        if not self.enabled:
            log.info("Bluetooth disabled (bleak missing or BLE_HR/BLE_TRAINER=off)"); return
        self.tasks = []
        if self.hr_mode != "off": self.tasks.append(loop.create_task(self.hr_loop()))
        if self.tr_mode != "off": self.tasks.append(loop.create_task(self.trainer_loop()))
        if self.cad_mode != "off": self.tasks.append(loop.create_task(self.cad_loop()))
        log.info("Bluetooth enabled (heart rate: %s, trainer: %s)", self.hr_mode, self.tr_mode)

    def stop(self):
        for t in getattr(self, "tasks", []): t.cancel()
        self.tasks = []; self.ftms = None


async def scan_devices(seconds=10):
    """Bluetooth devices that offer a trainer (FTMS / Cycling Power) or heart-rate service."""
    if not HAVE_BLEAK: return []
    try:
        found = await BleakScanner.discover(timeout=float(seconds), return_adv=True)
    except Exception as e:
        return {"error": f"bluetooth scan failed: {e}"}
    out = []
    for addr, (dev, adv) in found.items():
        uu = set(u.lower() for u in (adv.service_uuids or []))
        name = adv.local_name or dev.name or addr
        if FTMS_SVC in uu: out.append({"protocol": "ble", "kind": "trainer", "id": addr, "label": f"{name} (Bluetooth FTMS)", "control": True})
        elif CPS_SVC in uu: out.append({"protocol": "ble", "kind": "trainer", "id": addr, "label": f"{name} (Bluetooth power, no control)"})
        if HR_SVC in uu: out.append({"protocol": "ble", "kind": "heart_rate", "id": addr, "label": f"{name} (Bluetooth heart rate)"})
        if CSC_SVC in uu: out.append({"protocol": "ble", "kind": "cadence", "id": addr, "label": f"{name} (Bluetooth speed/cadence)"})
    return out
