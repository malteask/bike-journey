import sys, time, importlib.util
# reuse helpers from antraw without running its main part
src = open(__import__("os").path.join(__import__("os").path.dirname(__import__("os").path.abspath(__file__)), "antraw.py")).read().split("# --- setup")[0]
g = {}; exec(src, g)
send, read_msgs, wait_resp = g["send"], g["read_msgs"], g["wait_resp"]
dev = int(sys.argv[1]) if len(sys.argv) > 1 else 0
send(0x4A, [0]); time.sleep(0.8); read_msgs(200)
send(0x46, [0] + g["NETKEY"]); wait_resp(0x46)
send(0x42, [0, 0x00, 0]); wait_resp(0x42)
send(0x51, [0, dev & 0xFF, dev >> 8, 120, 0]); wait_resp(0x51)
send(0x43, [0, 8070 & 0xFF, 8070 >> 8]); wait_resp(0x43)
send(0x45, [0, 57]); wait_resp(0x45)
send(0x44, [0, 12]); wait_resp(0x44)
send(0x4B, [0]); wait_resp(0x4B)
end = time.time() + 20; n = 0; last = None
while time.time() < end:
    for mid, data in read_msgs():
        if mid == 0x4E:
            n += 1; last = data[8]
    if int(time.time()) % 4 == 0 and last is not None:
        print(time.strftime("%X"), "HR", last, "bpm  (msgs so far %d)" % n, flush=True); time.sleep(1)
send(0x4C, [0])
