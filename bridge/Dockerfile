FROM python:3.12-slim
LABEL app=bike-journey-bridge
# libusb for the ANT+ USB stick; Bluetooth goes through the host's BlueZ over D-Bus (mount /run/dbus)
RUN apt-get update && apt-get install -y --no-install-recommends libusb-1.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /bridge
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY bike_bridge.py ble.py ./
ENV PYTHONUNBUFFERED=1
EXPOSE 8765
CMD ["python", "bike_bridge.py"]
