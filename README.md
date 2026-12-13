# 🚴 Bike Journey

Ride the world from your living room. Bike Journey turns a smart trainer into a journey across real
roads: pick two places (or import a GPX), and every session moves your rider a bit further along the
route – with real hills in your legs, weather and wind, a scoreboard for the family and a TV view.

Self-hosted, no subscription, built for a home server.

![Journeys](docs/home.png)

## Features

- **Journeys** – start and destination anywhere (with stops), routed along real roads (bike-friendly or
  main roads, ferries avoided), or **import a GPX** (Strava, Garmin, Komoot…). Save as many journeys as you like.
- **Ride any part** – start from any kilometre (click the elevation profile); the app remembers which
  sections you've ridden and offers to **skip ahead** over parts you've already done.
- **Real hills** – the trainer gets heavier uphill (FE-C / FTMS simulation, adjustable "hill feel"),
  or ride in **ERG**, **heart-rate controlled** (stay in zone 2 while watching TV) or free mode.
- **Climb coach** – "get ready" 200 m before a climb, countdown, halfway / 100 m / 50 m / top messages,
  a warning before the steepest part, with a small chime.
- **Live view** – heading-up tilted map with a pedalling rider seen from behind, big speed / heart rate /
  power, heart-rate zone bar, wind, next town, elevation strip of the road ahead. Full-screen on phones and tablets.
- **TV view** for a Chromecast (pick the screen, it remembers your favourite) or any browser.
- **Avatars** – human (jersey, shorts, helmet, skin colours), duck, snow yeti, robot, penguin; your own bike
  colours and frame text.
- **Scoreboard & races** – distance, time, energy, climbing; riders on the same route race each other
  (pins on the map).
- **Several bikes, group rides** – more than one trainer at the same time (up to 4 per ANT+ stick, any number of
  bridges). Riders on the same route see each other live on the map with a "120 m ahead" gap; others can watch any ride.
  On the Admin page you scan for devices and pick which trainer and heart-rate strap belong to which bike.
- **Stats** – per-ride power and heart-rate charts, time in heart-rate and power zones, FTP and max-HR
  suggestions from your rides.
- **Strava** upload (ask after each ride or automatic), **Home Assistant** sensors via MQTT discovery.
- **No bridge needed: the phone as the bridge** – in Chrome on Android (or Chrome/Edge on a computer) the page connects
  Bluetooth sensors itself: an FTMS trainer (with resistance control), a power meter, a heart-rate strap, a cadence sensor.
  Pick "📱 This phone" when you start, or add your own strap from the phone to a bike that has a bridge.
- Rides survive restarts of the app; phones and the TV reload themselves after an update.

| Live view | Journey page | Profile |
|---|---|---|
| ![Live](docs/live.png) | ![Journey](docs/journey.png) | ![Profile](docs/profile.png) |

## How it fits together

```
 trainer ──ANT+ / Bluetooth──► bridge ──WebSocket──► app (Node.js) ──► browser / phone / TV
 heart rate ─────────────────┘   (Pi or same box)      │  MariaDB
                                                       ├─ routing: brouter.de or local BRouter
                                                       ├─ elevation: EU-DEM 25 m (OpenTopoData) / Open-Meteo
                                                       └─ optional: MQTT → Home Assistant, Strava, Chromecast
```

- **app/** – Node.js server (Express, WebSocket) and the web front-end (Leaflet, MapLibre GL, Chart.js).
  The app runs the ride: physics (speed from power, grade, wind, weight), trainer commands, logging.
- **bridge/** – Python service that talks to the hardware and exposes `ws://<host>:8765`:
  - **ANT+** USB stick (Garmin ANTUSB2 / ANTUSB-m): any **FE-C** smart trainer (read + control) and ANT+ heart rate.
    Tested with a Tacx Bushido Smart.
  - **Bluetooth LE** (optional): **FTMS** trainers (read + control), **Cycling Power** trainers (read only),
    heart-rate straps. Needs BlueZ on the host.
  - **Cadence sensor** (optional, per bike): ANT+ cadence or speed/cadence sensors and Bluetooth CSC sensors –
    used instead of the trainer's own cadence. Pick it on the Admin page after a scan.
- **tools/** – small hardware test scripts (scan ANT+, read heart rate, test resistance control).

## Hardware

- A smart trainer with **ANT+ FE-C** or **Bluetooth FTMS** for resistance control.
  Power-meter-only trainers (Cycling Power) work too, without automatic resistance.
- An **ANT+ USB stick** and/or Bluetooth on the machine that runs the bridge.
  A Raspberry Pi 3/4 next to the bike works well (ANT+ reaches only a few metres).
- Optional: heart-rate strap or watch that re-broadcasts heart rate (ANT+ or Bluetooth).

## Quick start (everything on one machine)

```bash
git clone https://github.com/malteask/bike-journey && cd bike-journey
cp .env.example .env        # set DB_PASSWORD, DB_ROOT_PASSWORD, SESSION_SECRET, TV_KEY and BASE_URL
docker compose --profile bridge up -d
```

Open `BASE_URL` (default port 8790). Without an identity provider the app starts in **profiles mode**:
pick or create your rider on the start page (optionally protected with `APP_PIN`).

- The **bridge** container needs the ANT+ stick (USB is passed through) and/or the host's Bluetooth (BlueZ via D-Bus).
  Turn parts off with `ANT_ENABLE=off`, `BLE_TRAINER=off`, `BLE_HR=off`.
- The app uses **host networking** so it can discover Chromecasts (mDNS) and reach a bridge on another device.

### Bridge on a Raspberry Pi instead

Run the app with `docker compose up -d` on your server and the bridge on a Pi next to the bike:

```bash
# on the Pi (Raspberry Pi OS Lite)
sudo apt install -y python3-venv libusb-1.0-0
mkdir -p ~/bike && cp bridge/bike_bridge.py bridge/ble.py ~/bike/ && cd ~/bike
python3 -m venv venv && venv/bin/pip install -r /path/to/bridge/requirements.txt
sudo cp /path/to/bridge/99-ant-usb.rules /etc/udev/rules.d/ && sudo udevadm control --reload && sudo udevadm trigger
sudo cp /path/to/bridge/bike-bridge.service /etc/systemd/system/ && sudo systemctl enable --now bike-bridge
```

Then set `BRIDGE_URL=ws://<pi-address>:8765` in the app's `.env` (or change the bridge address of the bike on the Admin page).
Tip: a Pi 3 needs a proper 5.1 V / 2.5 A power supply – under-voltage makes the ANT+ stick and Wi-Fi unreliable.

## Configuration

Everything is set in `.env` – see [`.env.example`](.env.example) for all options. Highlights:

| Setting | What it does |
|---|---|
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Log in with Authentik, Keycloak, Authelia… (redirect URI `<BASE_URL>/auth/callback`). Without them: profiles mode. |
| `BROUTER_URL` | Local routing server (see below). Without it the public brouter.de is used. |
| `MQTT_URL` | Publish Home Assistant sensors via MQTT discovery. |
| `HR_MQTT_TOPIC` | Read heart rate from MQTT (e.g. an ESPHome BLE client next to the bike) – per bike on the Admin page. |
| `CAST_BASE_URL` | Address a Chromecast can open (Chromecasts often use public DNS, so use an IP). |
| `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET` | Strava upload (each rider connects their own account in Profile). |

### Several bikes

On **Admin → Bikes**: add a bike, enter its bridge address and press **Scan for devices** (pedal the trainers and
wear the straps – the list shows live watts / bpm so you can tell them apart). Pick the trainer and heart-rate device
for each bike; the app sends the assignment to the bridge, which saves it in `bridge_config.json`.
Bikes on the same bridge need exact devices – "first found" could grab the neighbour's trainer.
With one bike nobody has to pick anything; with several, the start dialog remembers each rider's last bike.

### Local routing (optional)

The public BRouter server rate-limits and can't do very long routes. For your own:

```bash
tools/setup-brouter.sh            # downloads BRouter + routing data for Europe (or pass a lon/lat box)
docker compose --profile routing up -d
# .env: BROUTER_URL=http://127.0.0.1:17777
```

### Home Assistant

With `MQTT_URL` set, Home Assistant discovers per-rider sensors (`sensor.bike_journey_<rider>_total_distance`,
`…_distance_last_7_days`, `…_total_energy_generated`, `…_total_ride_time`, `…_rides`) and live ride sensors
(`sensor.bike_journey_current_rider`, `…_power`, `…_heart_rate`, `…_speed`, `…_cadence`, `…_grade`,
`…_journey`, `…_journey_progress`). A scoreboard card that sorts all riders:

```yaml
type: markdown
title: 🚴 Bike Journey
content: >
  {% set ns = namespace(r=[]) %}
  {% for s in states.sensor if s.entity_id is search('^sensor\.bike_journey_.+_total_distance$') %}
  {% set base = s.entity_id | replace('_total_distance', '') %}
  {% set ns.r = ns.r + [{'n': s.attributes.friendly_name | replace('Bike Journey ', '') | replace(' Total distance', ''),
     'd': s.state | float(0), 'w': states(base ~ '_distance_last_7_days') | float(0),
     'e': states(base ~ '_total_energy_generated') | float(0)}] %}
  {% endfor %}
  | # | Rider | 7 days | Total | Energy |
  |:-:|:--|--:|--:|--:|
  {% for r in ns.r | sort(attribute='d', reverse=true) -%}
  | {{ loop.index }} | {{ r.n }} | {{ '%.1f' | format(r.w) }} km | {{ '%.1f' | format(r.d) }} km | {{ (r.e * 1000) | round(0) | int }} Wh |
  {% endfor %}
```

## Data sources and credits

- Map tiles © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. The app caches tiles on the server
  (`TILE_CACHE`), so the tile server sees each tile only once; please respect the
  [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) – for heavy use, set `TILE_URL` to another provider.
- Routing: [BRouter](https://github.com/abrensch/brouter) (MIT). Geocoding: [Nominatim](https://nominatim.org/).
- Elevation: EU-DEM 25 m via [OpenTopoData](https://www.opentopodata.org/), Copernicus 90 m via
  [Open-Meteo](https://open-meteo.com/). Weather: Open-Meteo.
- Libraries: Leaflet, MapLibre GL JS, Chart.js, Express, ws, mysql2, openid-client, mqtt.js, pyusb, websockets, bleak, catt.

## Status

A hobby project that grew over a weekend. It is used daily with an ANT+ FE-C trainer. The Bluetooth FTMS and
Cycling Power support has been written against the specifications but **not yet tested with real hardware** –
reports and pull requests are welcome.

## License

[MIT](LICENSE)
