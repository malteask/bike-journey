import asyncio, json, time, websockets
def tv(*lines):
    try:
        with open("/dev/tty1", "w") as t:
            t.write("\033[2J\033[H\n")
            for l in lines: t.write("  " + l + "\n\n")
    except Exception: pass
async def main():
    async with websockets.connect("ws://localhost:8765") as ws:
        last = {}
        async def rx():
            nonlocal last
            async for m in ws:
                d = json.loads(m)
                if "trainer" in d: last = d
        asyncio.create_task(rx())
        tv("BRYGGTEST", "Borja trampa lugnt...", "Vantar pa trainern")
        while not (last.get("trainer") or {}).get("connected"): await asyncio.sleep(0.5)
        def line(): t=last["trainer"]; h=last["hr"]; return "%s %s W cad %s %s km/h HR %s ctl %s" % (time.strftime("%X"), t["power"], t["cadence"], t["speed_kmh"], h["bpm"], last["control"])
        steps = [("STEG 1/3: backe 6 %", "Bor bli TYNGRE", {"cmd": "grade", "value": 6}),
                 ("STEG 2/3: fast 120 W", "Bor ligga runt 120 W", {"cmd": "erg", "watts": 120}),
                 ("STEG 3/3: platt", "Bor bli latt", {"cmd": "grade", "value": 0})]
        print("found:", line(), flush=True)
        for title, hint, c in steps:
            await ws.send(json.dumps(c)); print("==>", title, flush=True)
            for _ in range(5):
                await asyncio.sleep(3); print(line(), flush=True)
                tv(title, hint, "Nu: %s W  kadens %s  puls %s" % (last["trainer"]["power"], last["trainer"]["cadence"], last["hr"]["bpm"]))
        tv("KLART!", "Du kan sluta trampa.")
asyncio.run(main())
