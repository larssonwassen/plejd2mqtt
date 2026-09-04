const api = require('./api');
const mqtt = require('./mqtt');
const PlejdService = require('./ble.bluez');
const SceneManager = require('./scene.manager');

const version = "0.5.0";

// Environment variables always arrive as strings, so "false" and "0" are both
// truthy. Parse them explicitly rather than relying on JS coercion.
const envInt = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    console.log(`warning: ${name}="${raw}" is not a number, using ${fallback}`);
    return fallback;
  }
  return parsed;
};

const SHUTDOWN_GRACE_MS = 2000;

async function main() {
  console.log('starting Plejd add-on v. ' + version);

  const config = {
    site: process.env.PLEJD_SITE || "Default Site",
    username: process.env.PLEJD_USERNAME || "",
    password: process.env.PLEJD_PASSWORD || "",
    mqttBroker: process.env.MQTT_BROKER || "mqtt://localhost",
    mqttUsername: process.env.MQTT_USERNAME || "",
    mqttPassword: process.env.MQTT_PASSWORD || "",
    connectionTimeout: envInt('BLUETOOTH_TIMEOUT', 2),
    writeQueueWaitTime: envInt('BLUETOOTH_WAIT', 400),
  };

  const plejdApi = new api.PlejdApi(config.site, config.username, config.password);
  const client = new mqtt.MqttClient(config.mqttBroker, config.mqttUsername, config.mqttPassword);

  let shuttingDown = false;
  ['SIGINT', 'SIGHUP', 'SIGTERM'].forEach(signal => {
    process.on(signal, () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log(`Received ${signal}. Cleaning up.`);

      // Never let a wedged broker connection hold the process open; docker
      // would SIGKILL us after its grace period anyway.
      const force = setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS);
      force.unref();

      try {
        client.disconnect(() => process.exit(0));
      } catch (err) {
        console.log('error during shutdown: ' + err);
        process.exit(0);
      }
    });
  });

  await plejdApi.login();
  const site = await plejdApi.getSites();
  const cryptoKey = await plejdApi.getSite(site.site.siteId);
  const devices = plejdApi.getDevices();

  client.on('connected', () => {
    console.log('plejd-mqtt: connected to mqtt.');
    client.discover(devices);
  });

  client.init();

  // init the BLE interface
  const sceneManager = new SceneManager(plejdApi.site, devices);
  const plejd = new PlejdService(cryptoKey, devices, sceneManager, config.connectionTimeout, config.writeQueueWaitTime, true);

  plejd.on('connectFailed', () => {
    console.log('plejd-ble: were unable to connect, will retry connection in 10 seconds.');
    client.setBridgeAvailable(false);
    setTimeout(() => {
      plejd.init();
    }, 10000);
  });

  // A live MQTT socket doesn't mean we can reach the mesh, so entity
  // availability follows the BLE link rather than the broker connection.
  plejd.on('pingFailed', () => {
    client.setBridgeAvailable(false);
  });

  plejd.init();

  plejd.on('authenticated', () => {
    console.log('plejd: connected via bluetooth.');
    client.setBridgeAvailable(true);
  });

  // subscribe to changes from Plejd
  plejd.on('stateChanged', (deviceId, command) => {
    client.updateState(deviceId, command, true);
  });

  plejd.on('sceneTriggered', (deviceId, scene) => {
    client.sceneTriggered(scene);
  });

  // subscribe to changes from HA
  client.on('stateChanged', (device, command) => {
    if (!device) {
      return;
    }
    const deviceId = device.id;

    if (device.type == 'scene') {
      // we're triggering a scene, lets do that and jump out.
      // since scenes aren't "real" devices.
      plejd.triggerScene(device.id);
      return;
    }

    let state = 'OFF';
    let commandObj = {};

    if (typeof command === 'string') {
      // switch command
      state = command;
      commandObj = {
        state: state
      };
    } else {
      state = command.state;
      commandObj = command;
    }

    if (state === 'ON') {
      plejd.turnOn(deviceId, commandObj);
    } else {
      plejd.turnOff(deviceId, commandObj);
    }
  });

  client.on('settingsChanged', (settings) => {
    // Don't log the payload itself; it may carry broker credentials.
    console.log(`settingsChanged for module=${settings && settings.module}`);
    if (settings.module === 'mqtt') {
      client.updateSettings(settings);
    } else if (settings.module === 'ble') {
      plejd.updateSettings(settings);
    } else if (settings.module === 'api') {
      plejdApi.updateSettings(settings);
    }
  });
}

// Without these the process stays alive but idle after a startup failure (bad
// credentials, DNS blip), so docker's restart policy never kicks in.
process.on('unhandledRejection', (err) => {
  console.error('fatal: unhandled rejection:', err);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('fatal: uncaught exception:', err);
  process.exit(1);
});

main().catch((err) => {
  console.error('fatal: startup failed:', err);
  process.exit(1);
});
