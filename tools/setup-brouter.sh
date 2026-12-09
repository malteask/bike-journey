#!/bin/bash
# Prepares ./data/brouter for the optional local BRouter server (docker compose --profile routing).
# Usage: tools/setup-brouter.sh [lon_min lon_max lat_min lat_max]   (default: Europe; segments are 5x5 degree tiles)
#   world: tools/setup-brouter.sh -180 180 -90 90   (~10 GB)
set -euo pipefail
VER=1.7.10
D=${BROUTER_DIR:-./data/brouter}
LON_MIN=${1:--25}; LON_MAX=${2:-45}; LAT_MIN=${3:-30}; LAT_MAX=${4:-75}
mkdir -p "$D/segments4" "$D/customprofiles" "$D/profiles"
cd "$D"
if [ ! -f brouter.jar ]; then
  curl -sL -o brouter.zip "https://github.com/abrensch/brouter/releases/download/v$VER/brouter-$VER.zip"
  unzip -q -o brouter.zip -d dist && cp "dist/brouter-$VER/brouter-$VER-all.jar" brouter.jar && cp dist/brouter-$VER/profiles2/* profiles/
fi
# Bike Journey profiles: ferries very expensive (land routes win, islands still reachable) or forbidden
cd profiles
sed -e 's/^  switch route=ferry                        10$/  switch route=ferry                        1/' car-eco.brf > bj-roads-ferry.brf
sed -e 's/switch allow_ferries 5.67 10000/switch allow_ferries 60 10000/' fastbike.brf > bj-bike-ferry.brf
sed -e '0,/^assign caraccess$/s//assign caraccess0/' -e 's/^assign caraccess_destination/assign caraccess = if route=ferry then 0 else caraccess0\n\nassign caraccess_destination/' car-eco.brf > bj-roads.brf
sed -e 's/^assign allow_ferries         = true/assign allow_ferries         = false/' fastbike.brf > bj-bike.brf
cd ../segments4
for lon in $(seq $(( (LON_MIN/5)*5 )) 5 $(( LON_MAX-1 ))); do
  for lat in $(seq $(( (LAT_MIN/5)*5 )) 5 $(( LAT_MAX-1 ))); do
    [ $lon -lt 0 ] && x="W$(( -lon ))" || x="E$lon"; [ $lat -lt 0 ] && y="S$(( -lat ))" || y="N$lat"
    t="${x}_${y}.rd5"; [ -s "$t" ] && continue
    curl -sf -o "$t.part" "https://brouter.de/brouter/segments4/$t" && mv "$t.part" "$t" && echo "got $t" || rm -f "$t.part"
    sleep 1
  done
done
echo "Done. Start it with: docker compose --profile routing up -d   and set BROUTER_URL=http://127.0.0.1:17777"
