const EventEmitter = require('events');
const mqtt = require('mqtt');
const _ = require('lodash');

const startTopic = 'homeassistant/status';

// #region logging
let debug = process.env.PLEJD_DEBUG ? 'console' : '';

const getLogger = () => {
  const consoleLogger = msg => console.log('plejd-mqtt', msg);
  if (debug === 'console') {
    return consoleLogger;
  }
  return _.noop;
};

const logger = getLogger();
// #endregion

// #region discovery

const discoveryPrefix = 'homeassistant';

const getSubscribePath = () => 'homeassistant/+/plejd/#';

const getPath = ({ id, type }) => `homeassistant/${type}/plejd/${id}`;
const getConfigPath = (plug) => `${getPath(plug)}/config`;
const getStateTopic = (device) => `${getPath(device)}/state`
const getCommandTopic = (device) => `${getPath(device)}/set`
const getAvailabilityTopic = (device) => `${getPath(device)}/availability`
const getBridgeAvailabilityTopic = () => `plejd/bridge/availability`;
const getSceneEventTopic = () => `plejd/event/scene`;
const getSettingsTopic = () => `plejd/settings`;

const getDiscoveryPayload = device => {
  const nameParts = []
  if (device.room?.title) {
    nameParts.push(device.room.title)
  }
  nameParts.push(device.name)
  const name = nameParts.join(' ')

  if (device.type == 'scene') {
    return {
      schema: 'json',
      name,
      unique_id: `plejd.scene.${device.id}`,
      object_id: `plejd_scene_${device.id}`,
      command_topic: getCommandTopic(device),
      availability: [
        { topic: getBridgeAvailabilityTopic() },
        { topic: getAvailabilityTopic(device) },
      ],
      availability_mode: 'all',
      optimistic: false,
    }
  }

  const payload = {
    schema: 'json',
    name,
    unique_id: `plejd.${device.serialNumber}.${device.outputIndex}`,
    object_id: `plejd_${device.serialNumber}_${device.outputIndex}`,
    state_topic: getStateTopic(device),
    command_topic: getCommandTopic(device),
    availability: [
      { topic: getBridgeAvailabilityTopic() },
      { topic: getAvailabilityTopic(device) },
    ],
    availability_mode: 'all',
    optimistic: false,
    device: {
      identifiers: device.serialNumber,
      manufacturer: 'Plejd',
      model: device.typeName,
      name: device.serialNumber,
      sw_version: device.version,
      suggested_area: device.room?.title,
    }
  }
  if (device.type === 'switch') {
    // Switches publish a plain ON/OFF state (see updateState), which matches
    // the MQTT switch defaults. No JSON schema or value_template.
    delete payload.schema
  } else {
    payload.brightness_value_template = '{{ value_json.brightness }}'
    payload.state_value_template = '{{ value_json.state }}'
    payload.brightness = device.dimmable
    // Required since HA 2025.3: lights must declare their color modes.
    payload.supported_color_modes = [device.dimmable ? 'brightness' : 'onoff']
  }
  return payload
};

// #endregion

class MqttClient extends EventEmitter {
  constructor(mqttBroker, username, password) {
    super();

    this.mqttBroker = mqttBroker;
    this.username = username;
    this.password = password;
    this.devices = [];
    // "Available" means we can actually reach the mesh, so this stays false
    // until BLE authentication succeeds.
    this.bridgeAvailable = false;
  }

  init() {
    const self = this;

    this.client = mqtt.connect(this.mqttBroker, {
      username: this.username,
      password: this.password,
      // Published by the broker if we drop without a clean disconnect (crash,
      // docker kill, power loss). A clean end() discards it, which is why
      // disconnect() still publishes 'offline' explicitly.
      will: {
        topic: getBridgeAvailabilityTopic(),
        payload: 'offline',
        qos: 1,
        retain: true,
      },
    });

    this.client.on('connect', () => {
      logger('connected to MQTT.');
      this.publishBridgeAvailability();

      this.client.subscribe(startTopic, (err) => {
        if (err) {
          logger('error: unable to subscribe to ' + startTopic);
        }

        self.emit('connected');
      });

      this.client.subscribe(getSubscribePath(), (err) => {
        if (err) {
          logger('error: unable to subscribe to control topics');
        }
      });

      this.client.subscribe(getSettingsTopic(), (err) => {
        if (err) {
          console.log('error: could not subscribe to settings topic');
        }
      });
    });

    this.client.on('message', (topic, message) => {
      //const command = message.toString();
      const command = message.toString().substring(0, 1) === '{'
        ? JSON.parse(message.toString())
        : message.toString();

      if (topic === startTopic && message.toString() === "online") {
        logger('home assistant has started. lets do discovery.');
        setTimeout(() => self.emit('connected'), 2000);
      } else if (topic === getSettingsTopic()) {
        self.emit('settingsChanged', command);
      } else if (topic.endsWith('/set')) {
        const device = self.devices.find(x => getCommandTopic(x) === topic);
        self.emit('stateChanged', device, command);
      }
    });
  }

  updateSettings(settings) {
    if (settings.debug) {
      debug = 'console';
    }
    else {
      debug = '';
    }
  }

  setBridgeAvailable(available) {
    if (this.bridgeAvailable === available) {
      return;
    }
    this.bridgeAvailable = available;
    console.log('plejd-mqtt: bridge is ' + (available ? 'online' : 'offline'));
    this.publishBridgeAvailability();
  }

  publishBridgeAvailability() {
    if (!this.client) {
      return;
    }
    this.client.publish(
      getBridgeAvailabilityTopic(),
      this.bridgeAvailable ? 'online' : 'offline',
      { qos: 1, retain: true }
    );
  }

  disconnect(callback) {
    console.log('plejd-mqtt: disconnecting, marking ' + this.devices.length + ' device(s) offline.');

    if (!this.client) {
      callback();
      return;
    }

    this.devices.forEach((device) => {
      this.client.publish(
        getAvailabilityTopic(device),
        'offline',
        { retain: true }
      );
    });

    this.bridgeAvailable = false;
    this.publishBridgeAvailability();

    // force=false, so queued availability messages are flushed before closing.
    this.client.end(false, {}, callback);
  }

  discover(devices) {
    this.devices = devices;

    const self = this;
    logger('sending discovery of ' + devices.length + ' device(s).');

    devices.forEach((device) => {
      logger(`sending discovery for ${device.name}`);

      let payload = getDiscoveryPayload(device);
      console.log(`plejd-mqtt: discovered ${device.type} (${device.typeName}) named ${device.name} with PID ${device.id}.`);

      self.client.publish(
        getConfigPath(device),
        JSON.stringify(payload),
        { retain: true }
      );
      setTimeout(
        () => self.client.publish(getAvailabilityTopic(device), 'online', { retain: true }),
        2000
      );
    });
  }

  updateState(deviceId, data, deviceInitiated) {
    const device = this.devices.find(x => x.id === deviceId);

    if (!device) {
      logger('error: ' + deviceId + ' is not handled by us.');
      return;
    }

    const state = data.state == 1 ? 'ON' : 'OFF';
    let payload = null;
    if (device.type === 'switch') {
      payload = state;
    } else if (device.dimmable) {
      // Plejd reports its lowest dim level ("min" in the app) as brightness 0.
      // HA's MQTT JSON light ignores brightness 0 and keeps the previous value,
      // so an ON light at min would show a stale brightness. Report 1 instead.
      let brightness = data.brightness;
      if (state === 'ON' && brightness === 0) {
        brightness = 1;
      }
      payload = JSON.stringify({ state, brightness });
    } else {
      payload = JSON.stringify({ state });
    }

    logger(`Device ${deviceId} (${device.room?.title} ${device.name}) updateState: ${payload}`);
    this.client.publish(getStateTopic(device), payload, { retain: true });

    if (deviceInitiated) {
      this.client.publish(getAvailabilityTopic(device), 'online', { retain: true });
    }
  }

  sceneTriggered(scene) {
    this.client.publish(getSceneEventTopic(), JSON.stringify({ scene }));
  }
}

module.exports = { MqttClient };
