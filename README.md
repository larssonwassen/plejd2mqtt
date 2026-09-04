# Plejd2MQTT
A docker container that works as a translator between [Home Assistant](https://home-assistant.io) and [Plejd](https://www.plejd.com) devices via MQTT.

This is just a standalone variant of [hassio-plejd](https://github.com/icanos/hassio-plejd/tree/master/plejd) which can be run in a separate container and doesn't need the Home Assistant supervisor.

I've removed some dead code and added availability tracking. I.e. lights will become unavailable when the container stops.


**Note that I have not tested all the functionality.
This is provided as-is.**

## Usage

Configuration is done via environment variables

Parameter | Description
--- | ---
`PLEJD_SITE` | The name of your site in the Plejd app
`PLEJD_USERNAME` | Your Plejd app username
`PLEJD_PASSWORD` | Your Plejd app password
`MQTT_BROKER` | MQTT broker URI. (default: `mqtt://localhost`)
`MQTT_USERNAME` | MQTT broker username
`MQTT_PASSWORD` | MQTT broker password
`BLUETOOTH_TIMEOUT` | Seconds to wait for BLE discovery/connect (default: `2`)
`BLUETOOTH_WAIT` | Milliseconds between write-queue drains (default: `400`)
`PLEJD_DEBUG` | Set to any non-empty value for verbose per-event logging. Off by default — when on, every state broadcast from the mesh is logged, which fills the container log quickly.
`PLEJD_SITE_DUMP_PATH` | Debug only. Writes the raw Plejd site payload to this path. **The payload contains your mesh crypto key in plaintext** — leave unset unless you are debugging, and delete the file afterwards.

The Plejd2MQTT container requires access to `/var/run/dbus` for bluetooth access.

Note: `PLEJD_INCLUDE_ROOMS_AS_LIGHT` was documented by earlier versions but was
never implemented — it is no longer read.


## Example docker-compose file:

```yaml
version: "3"

services:
  mqtt:
    image: eclipse-mosquitto:latest


  plejd2mqtt:
    build: ./plejd2mqtt
    restart: unless-stopped
    volumes:
      - /var/run/dbus:/var/run/dbus
    environment:
      PLEJD_SITE: My Home
      PLEJD_USERNAME: me@example.com
      PLEJD_PASSWORD: ${MY_PLEJD_PASSWORD}
      MQTT_BROKER: mqtt://mqtt
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

```

Note: state is published non-retained. This bridge can only learn device state
from mesh broadcasts, so it has no authoritative state to publish at startup;
retaining state would pin Home Assistant to a stale value.

Set the `logging` options: this bridge logs every state broadcast from the mesh,
and the default unbounded `json-file` driver will happily grow to hundreds of
megabytes.

## Requirements

Node.js 20 or later (the container image is built on `node:22-alpine`, the newest Node with 32-bit ARM (armv7) images).