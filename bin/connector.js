#!/usr/bin/env node
'use strict';

const { program } = require('commander');
const path = require('path');
const pkg = require('../package.json');
const { ConnectorClient } = require('../src/api');
const {
  CONFIG_PATH,
  loadConfig,
  saveConfig,
  withDefaults,
  rememberDevices,
  updateConfig,
  lookupDevice,
  mergeLanState,
} = require('../src/config');
const { LanController } = require('../src/lan');

function wrapAction(handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      if (error && error.retCode) {
        console.error(`✖ ${error.message}`);
      } else {
        console.error(`✖ ${error.message || error}`);
      }
      process.exitCode = 1;
    }
  };
}

function parseIntOption(value, defaultValue) {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

function parseDeviceData(deviceData) {
  if (!deviceData) {
    return {};
  }
  if (typeof deviceData === 'string') {
    try {
      return JSON.parse(deviceData);
    } catch (error) {
      return {};
    }
  }
  if (typeof deviceData === 'object') {
    return deviceData;
  }
  return {};
}

function mapDeviceForDisplay(device, parentMac = null) {
  if (!device) {
    return {};
  }
  const state = parseDeviceData(device.deviceData);
  const normalized = {};
  Object.keys(state).forEach((key) => {
    normalized[key.toLowerCase()] = state[key];
  });
  const channel = parentMac && device.mac?.startsWith(parentMac)
    ? device.mac.slice(parentMac.length)
    : null;
  return {
    mac: device.mac,
    parent: parentMac,
    channel: channel || null,
    alias: device.deviceAlias,
    type: device.deviceType,
    online: device.deviceOnline === 1 || device.deviceOnline === '1',
    status: device.status,
    currentPosition: normalized.currentposition ?? state.currentPosition ?? null,
    targetPosition: normalized.targetposition ?? state.targetPosition ?? null,
    operation: normalized.operation ?? state.operation ?? null,
    batteryLevel: normalized.batterylevel ?? state.batteryLevel ?? null,
  };
}

function flattenDevices(devices, parentMac = null, acc = []) {
  if (!Array.isArray(devices)) {
    return acc;
  }
  devices.forEach((device) => {
    if (!device) {
      return;
    }
    acc.push({ device, parentMac });
    if (Array.isArray(device.childs) && device.childs.length > 0) {
      flattenDevices(device.childs, device.mac, acc);
    }
  });
  return acc;
}

async function instantiateClient(globalOptions = {}) {
  const config = await loadConfig();
  const baseUrl = globalOptions.baseUrl || config.baseUrl;
  const appCode = globalOptions.appCode || config.appCode;
  const timeout = globalOptions.timeout ? parseIntOption(globalOptions.timeout, config.timeout) : config.timeout;
  const insecure = globalOptions.insecure !== undefined ? Boolean(globalOptions.insecure) : Boolean(config.insecure);

  const client = new ConnectorClient({ baseUrl, appCode, timeout, insecure });
  return { client, config, baseUrl, appCode, timeout, insecure };
}

async function getAccessToken(options, config) {
  if (options.token) {
    return options.token;
  }
  if (config.accessToken) {
    return config.accessToken;
  }
  throw new Error('No access token available. Please run "shadeconnector login" first or provide --token.');
}

const DEFAULT_LAN_ACK_TIMEOUT = 2500;
const DEFAULT_LAN_DISCOVERY_WINDOW = 2500;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function instantiateLanControllerInstance(config, globalOptions, accessToken) {
  const ackTimeout = globalOptions && globalOptions.lanTimeout !== undefined
    ? parseIntOption(globalOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT)
    : DEFAULT_LAN_ACK_TIMEOUT;

  const controller = new LanController({
    interfaceAddress: globalOptions && globalOptions.lanInterface,
    ackTimeout,
    accessToken,
    initialMainTokens: (config.lan && config.lan.mainTokens) || {},
  });
  await controller.start();
  return controller;
}

function buildLanDeviceRow(mac, deviceType, state = {}, cached = null) {
  const device = {
    mac,
    deviceType,
    deviceAlias: cached ? cached.deviceAlias : null,
    deviceOnline: 1,
    deviceData: JSON.stringify(state),
  };
  return mapDeviceForDisplay(device, cached ? cached.parentMac : null);
}

program
  .name('shadeconnector')
  .description('Control ShadeConnector blinds from the command line')
  .version(pkg.version)
  .option('--base-url <url>', 'Override the Connector API base URL')
  .option('--app-code <code>', 'Override the app code used during authentication')
  .option('--timeout <ms>', 'HTTP timeout in milliseconds')
  .option('--insecure', 'Allow self-signed TLS certificates')
  .option('--token <accessToken>', 'Provide an access token explicitly (overrides stored token)')
  .option('--lan-interface <address>', 'Bind LAN multicast to the specified local interface address')
  .option('--lan-timeout <ms>', 'Override the LAN acknowledgement timeout in milliseconds');

program
  .command('login')
  .description('Authenticate with the Connector cloud and store the access token')
  .requiredOption('-u, --username <loginName>', 'Login name (usually your email)')
  .requiredOption('-p, --password <password>', 'Account password')
  .option('--hashed', 'Treat the supplied password as already hashed (no client-side hashing)')
  .option('--md5', 'Hash the password with legacy MD5 strategy instead of bcrypt')
  .option('--no-save', 'Perform login without updating the local config file')
  .action(wrapAction(async (options, command) => {
    const mergedOptions = command.optsWithGlobals();
    const { client, config, baseUrl, appCode, timeout, insecure } = await instantiateClient(mergedOptions);
    const strategy = options.hashed ? 'none' : (options.md5 ? 'md5' : 'bcrypt');
    const result = await client.login(options.username, options.password, { hashStrategy: strategy });

    console.log('✔ Login successful');
    console.log(`  Access token: ${result.accessToken}`);
    console.log(`  Refresh token: ${result.refreshToken}`);
    console.log(`  Strategy: ${strategy}`);

    if (options.save) {
      const updated = withDefaults({
        ...config,
        baseUrl,
        appCode,
        timeout,
        insecure,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        loginName: options.username,
        tokenUpdatedAt: new Date().toISOString(),
      });
      await saveConfig(updated);
      console.log(`  Tokens saved to ${CONFIG_PATH}`);
    } else {
      console.log('  Tokens not saved (per --no-save)');
    }
  }));

program
  .command('devices')
  .description('List devices associated with the account')
  .option('--json', 'Print raw JSON output')
  .action(wrapAction(async (options, command) => {
    const mergedOptions = command.optsWithGlobals();
    const { client, config } = await instantiateClient(mergedOptions);
    const accessToken = await getAccessToken(mergedOptions, config);

    const devices = await client.getDevices(accessToken);
    const flattened = flattenDevices(devices);

    if (options.json) {
      console.log(JSON.stringify(devices, null, 2));
    } else {
      const rows = flattened.map(({ device, parentMac }) => mapDeviceForDisplay(device, parentMac));
      if (rows.length === 0) {
        console.log('No devices found.');
      } else {
        console.table(rows);
      }
    }

    await updateConfig((prev) => rememberDevices(prev, devices));
  }));

program
  .command('lan-devices')
  .description('Discover devices and LAN tokens by listening to the multicast protocol')
  .option('--json', 'Print JSON output')
  .option('--listen <ms>', 'Time to listen for additional LAN packets after requesting the device list')
  .action(wrapAction(async (options, command) => {
    const mergedOptions = command.optsWithGlobals();
    const { config } = await instantiateClient(mergedOptions);
    const accessToken = await getAccessToken(mergedOptions, config);

    const listenMs = options.listen !== undefined
      ? parseIntOption(options.listen, DEFAULT_LAN_DISCOVERY_WINDOW)
      : DEFAULT_LAN_DISCOVERY_WINDOW;

    const lan = await instantiateLanControllerInstance(config, mergedOptions, accessToken);
    try {
      try {
        await lan.getDeviceList({
          timeout: mergedOptions.lanTimeout ? parseIntOption(mergedOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT) : DEFAULT_LAN_ACK_TIMEOUT,
        });
      } catch (error) {
        console.warn(`⚠ LAN GetDeviceList request failed: ${error.message || error}. Falling back to passive listening.`);
      }

      await wait(listenMs);

      const state = lan.getPersistentState();
      const tokens = state.mainTokens || {};
      const entries = Object.entries(tokens);

      if (entries.length === 0) {
        console.log('No LAN devices discovered. Ensure you are on the same LAN as the Connector hub.');
      } else if (options.json) {
        console.log(JSON.stringify(tokens, null, 2));
      } else {
        const rows = entries.map(([mac, entry]) => {
          const cached = lookupDevice(config, mac);
          return {
            mac,
            alias: cached ? cached.deviceAlias : null,
            updatedAt: entry.updatedAt,
            source: entry.source,
            token: entry.token,
          };
        });
        console.table(rows);
      }

      await updateConfig((prev) => mergeLanState(prev, state));
    } finally {
      await lan.stop();
    }
  }));

function createMovementCommand(name, defaultPosition) {
  return program
    .command(name)
    .description(`${name.charAt(0).toUpperCase()}${name.slice(1)} the blinds by sending a targetPosition command`)
    .requiredOption('--mac <mac>', 'Device MAC address')
    .option('--type <deviceType>', 'Device type code (auto-resolved from cache when available)')
    .option('--position <0-100>', 'Target position override (0=fully open, 100=fully closed)', (value) => parseIntOption(value, defaultPosition))
    .option('--status', 'Fetch device status after the command completes')
    .option('--lan', 'Send the command using the LAN multicast protocol instead of the cloud API')
    .action(wrapAction(async (options, command) => {
      const mergedOptions = command.optsWithGlobals();
      const { client, config } = await instantiateClient(mergedOptions);
      const accessToken = await getAccessToken(mergedOptions, config);

      const mac = options.mac;
      const cached = lookupDevice(config, mac);
      const deviceType = options.type || (cached && cached.deviceType);
      if (!deviceType) {
        throw new Error('deviceType is required. Provide --type or run "shadeconnector devices" once to populate the cache.');
      }

      if (deviceType === '02000001') {
        throw new Error('The provided MAC refers to a multi-channel gateway. Use one of its child device MACs (e.g. 083a8da52bcc0001). Run "shadeconnector devices --json" to list them.');
      }

      const position = options.position !== undefined ? options.position : defaultPosition;
      if (position < 0 || position > 100) {
        throw new Error('Position must be between 0 and 100.');
      }

      if (options.lan) {
        const lan = await instantiateLanControllerInstance(config, mergedOptions, accessToken);
        try {
          const { ack } = await lan.setBlindPosition(mac, deviceType, position, {
            timeout: mergedOptions.lanTimeout ? parseIntOption(mergedOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT) : DEFAULT_LAN_ACK_TIMEOUT,
          });
          const msgId = ack && (ack.msgId || ack.msgID);
          console.log(`✔ LAN command acknowledged${msgId ? ` (msgId=${msgId})` : ''}. targetPosition=${position}`);

          let statusDevice = null;
          if (options.status) {
            try {
              const stateAck = await lan.readDeviceState(mac, deviceType, {
                timeout: mergedOptions.lanTimeout ? parseIntOption(mergedOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT) : DEFAULT_LAN_ACK_TIMEOUT,
                forceRefresh: false,
              });
              const stateData = stateAck && stateAck.data ? stateAck.data : {};
              const entry = buildLanDeviceRow(mac, deviceType, stateData, cached || null);
              console.table([entry]);
              statusDevice = {
                mac,
                deviceType,
                deviceAlias: cached ? cached.deviceAlias : null,
                deviceData: JSON.stringify(stateData),
                deviceOnline: 1,
              };
            } catch (error) {
              console.warn('⚠ Failed to fetch LAN status:', error.message || error);
            }
          }

          await updateConfig((prev) => {
            let next = mergeLanState(prev, lan.getPersistentState());
            if (statusDevice) {
              next = rememberDevices(next, [statusDevice], cached ? cached.parentMac : null);
            }
            return next;
          });
        } finally {
          await lan.stop();
        }
        return;
      }

      await client.deviceControl({
        accessToken,
        mac,
        deviceType,
        commands: { targetPosition: position },
      });

      console.log(`✔ Command accepted. targetPosition=${position}`);

      if (options.status) {
        const detail = await client.getDeviceInfo(accessToken, mac, deviceType);
        const entry = mapDeviceForDisplay(detail, cached ? cached.parentMac : null);
        console.table([entry]);
        await updateConfig((prev) => rememberDevices(prev, [detail], cached ? cached.parentMac : null));
      }
    }));
}

createMovementCommand('open', 0);
createMovementCommand('close', 100);

program
  .command('status')
  .description('Fetch details for a single device')
  .requiredOption('--mac <mac>', 'Device MAC address')
  .option('--type <deviceType>', 'Device type code (auto-resolved from cache when available)')
  .option('--json', 'Print raw JSON output')
  .option('--lan', 'Use the LAN multicast protocol instead of the cloud API')
  .action(wrapAction(async (options, command) => {
    const mergedOptions = command.optsWithGlobals();
    const { client, config } = await instantiateClient(mergedOptions);
    const accessToken = await getAccessToken(mergedOptions, config);

    const mac = options.mac;
    const cached = lookupDevice(config, mac);
    const deviceType = options.type || (cached && cached.deviceType);
    if (!deviceType) {
      throw new Error('deviceType is required. Provide --type or run "shadeconnector devices" to populate the cache.');
    }

    if (options.lan) {
      const lan = await instantiateLanControllerInstance(config, mergedOptions, accessToken);
      try {
        await lan.ensureMainToken(mac, {
          timeout: mergedOptions.lanTimeout ? parseIntOption(mergedOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT) : DEFAULT_LAN_ACK_TIMEOUT,
        });
        const stateAck = await lan.readDeviceState(mac, deviceType, {
          timeout: mergedOptions.lanTimeout ? parseIntOption(mergedOptions.lanTimeout, DEFAULT_LAN_ACK_TIMEOUT) : DEFAULT_LAN_ACK_TIMEOUT,
          forceRefresh: false,
        });
        const state = stateAck && stateAck.data ? stateAck.data : {};
        const entry = buildLanDeviceRow(mac, deviceType, state, cached || null);

        if (options.json) {
          console.log(JSON.stringify({ mac, deviceType, state, source: 'lan', ack: stateAck }, null, 2));
        } else {
          console.table([entry]);
        }

        await updateConfig((prev) => {
          let next = mergeLanState(prev, lan.getPersistentState());
          const pseudo = {
            mac,
            deviceType,
            deviceAlias: cached ? cached.deviceAlias : null,
            deviceData: JSON.stringify(state),
            deviceOnline: 1,
          };
          next = rememberDevices(next, [pseudo], cached ? cached.parentMac : null);
          return next;
        });
      } finally {
        await lan.stop();
      }
      return;
    }

    const detail = await client.getDeviceInfo(accessToken, mac, deviceType);

    const entry = mapDeviceForDisplay(detail, cached ? cached.parentMac : null);
    await updateConfig((prev) => rememberDevices(prev, [detail], cached ? cached.parentMac : null));

    if (options.json) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    console.table([entry]);
  }));

program
  .command('config-path')
  .description('Print the configuration file path used by the CLI')
  .action(() => {
    console.log(CONFIG_PATH);
  });

program.parseAsync(process.argv);
