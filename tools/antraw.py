#!/usr/bin/env python3
"""Minimal ANT+ FE-C test: raw USB to ANTUSB2, read FE-C trainer, send ERG / grade commands."""
import usb.core, usb.util, time, collections, sys

DEV_NUM = int(__import__("os").environ.get("BIKE_FE_ID", "0"))   # 0 = first FE-C trainer found
NETKEY = [0xB9, 0xA5, 0x21, 0xFB, 0xBD, 0x72, 0xC3, 0x45]

d = usb.core.find(idVendor=0x0fcf, idProduct=0x1008)
try:
    if d.is_kernel_driver_active(0): d.detach_kernel_driver(0)
except Exception: pass
d.set_configuration()
intf = d.get_active_configuration()[(0, 0)]
EO = usb.util.find_descriptor(intf, custom_match=lambda e: usb.util.endpoint_direction(e.bEndpointAddress) == usb.util.ENDPOINT_OUT)
EI = usb.util.find_descriptor(intf, custom_match=lambda e: usb.util.endpoint_direction(e.bEndpointAddress) == usb.util.ENDPOINT_IN)

def send(mid, data):
    b = [0xA4, len(data), mid] + list(data); c = 0
    for x in b: c ^= x
    EO.write(bytes(b + [c]))

buf = bytearray()
def read_msgs(timeout=20):
    global buf
    try: buf += bytes(EI.read(64, timeout=timeout))
    except usb.core.USBTimeoutError: pass
    out = []
    while True:
        while buf and buf[0] != 0xA4: buf.pop(0)
        if len(buf) < 4 or len(buf) < buf[1] + 4: break
        n = buf[1]; out.append((buf[2], bytes(buf[3:3 + n]))); buf = buf[n + 4:]
    return out

def wait_resp(mid_expect, t=1.0):
    end = time.time() + t
    while time.time() < end:
        for mid, data in read_msgs():
            if mid == 0x40 and data[1] == mid_expect: return data[2]
            if mid == 0x6F: return 0  # startup
    return None

def tv(*lines):
    try:
        with open("/dev/tty1", "w") as t:
            t.write("\033[2J\033[H\n")
            for l in lines: t.write("  " + l + "\n\n")
    except Exception: pass

# --- setup
send(0x4A, [0]); time.sleep(0.8); read_msgs(200)
send(0x46, [0] + NETKEY); print("netkey", wait_resp(0x46))
send(0x42, [0, 0x00, 0]); print("assign", wait_resp(0x42))
send(0x51, [0, DEV_NUM & 0xFF, DEV_NUM >> 8, 17, 0]); print("chan id", wait_resp(0x51))
send(0x43, [0, 8192 & 0xFF, 8192 >> 8]); print("period", wait_resp(0x43))
send(0x45, [0, 57]); print("rf", wait_resp(0x45))
send(0x44, [0, 0xFF]); print("search timeout", wait_resp(0x44))
send(0x4B, [0]); print("open", wait_resp(0x4B))

st = collections.Counter(); state = {"power": None, "cad": None, "speed": None, "fe": None}
pending = None  # page to send as acknowledged on next broadcast
EVN = {1: "rx_search_timeout", 2: "rx_fail", 3: "tx", 4: "rx_xfer_fail", 5: "tx_completed", 6: "tx_failed", 7: "closed", 8: "rx_fail_go_search", 0x0A: "rx_xfer_tx_fail?"}

def pump(secs):
    global pending
    end = time.time() + secs
    while time.time() < end:
        for mid, data in read_msgs():
            if mid in (0x4E, 0x4F):
                st["bcast"] += 1; p = data[1:9]
                if p[0] == 0x19:
                    state["cad"] = p[2]; state["power"] = p[5] | ((p[6] & 0x0F) << 8); state["fe"] = (p[7] >> 4) & 7
                elif p[0] == 0x10:
                    state["speed"] = round((p[4] | p[5] << 8) / 1000 * 3.6, 1)
                elif p[0] == 0x47:
                    st["cmd_status_page"] += 1; state["cmdstatus"] = list(p)
                if pending is not None:
                    send(0x4F, [0] + pending); st["ack_sent"] += 1
            elif mid == 0x40 and data[1] == 0x01:
                st[EVN.get(data[2], "ev%#x" % data[2])] += 1

def erg(w): v = int(w * 4); return [0x31, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, v & 0xFF, v >> 8]
def grade(g): v = int((g + 200) / 0.01); return [0x33, 0xFF, 0xFF, 0xFF, 0xFF, v & 0xFF, v >> 8, 0xFF]

def phase(title, hint, page, secs):
    global pending
    print("==>", title, flush=True)
    t_end = time.time() + secs
    while time.time() < t_end:
        pending = page; st.clear()
        pump(1.0)            # send ack on each broadcast for ~1 s
        pending = None
        pump(2.0)
        line = "%s  power %s W  cad %s  speed %s km/h  FE %s  | %s" % (time.strftime("%X"), state["power"], state["cad"], state["speed"], state["fe"], dict(st))
        print(line, flush=True)
        tv(title, hint, "Nu: %s W  kadens %s" % (state["power"], state["cad"]))

mode = sys.argv[1] if len(sys.argv) > 1 else "test"
tv("CYKELTEST", "Borja trampa lugnt och jamnt...", "Vantar pa trainern")
while state["power"] is None:
    pump(1.0)
print("data!", flush=True)
st.clear(); pump(5.0); print("baseline 5 s:", dict(st), state, flush=True)
if mode == "rx":
    for i in range(6):
        st.clear(); pump(5.0); print("5 s:", dict(st), state, flush=True)
        tv("MOTTAGNINGSTEST", "Trampa vidare jamnt", "%d/30 s" % (5 * (i + 1)))
else:
    phase("STEG 1/5: 200 W", "Bor bli TYNGRE", erg(200), 15)
    phase("STEG 2/5: 70 W", "Bor bli LATTARE", erg(70), 15)
    phase("STEG 3/5: 8 % uppfor", "Bor bli klart TYNGRE", grade(8), 15)
    phase("STEG 4/5: platt vag", "Bor bli lattare igen", grade(0), 12)
tv("KLART!", "Du kan sluta trampa.")
send(0x4C, [0]); time.sleep(0.3)
print("done")
