'use strict';

/**
 * @fileoverview Persistence helpers for the CLI configuration file. The helpers are exposed
 * via the public Node entry point so consumers can reuse the same on-disk layout.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { DEFAULT_BASE_URL, DEFAULT_APP_CODE } = require('./api');

/**
 * @typedef {Object} ShadeConnectorDeviceCacheEntry
 * @property {string} mac
 * @property {string} [deviceType]
 * @property {string} [deviceAlias]
 * @property {string|null} [parentMac]
 * @property {string} [lastSeen]
 */

/**
 * @typedef {Object} ShadeConnectorLanState
 * @property {Record<string, {token?: string, updatedAt?: string, source?: string}>} [mainTokens]
 * @property {Record<string, {token?: string, updatedAt?: string, source?: string}>} [accessTokens]
 */

/**
 * @typedef {Object} ShadeConnectorConfig
 * @property {string} [baseUrl]
 * @property {string} [appCode]
 * @property {number} [timeout]
 * @property {boolean} [insecure]
 * @property {Record<string, ShadeConnectorDeviceCacheEntry>} [deviceCache]
 * @property {ShadeConnectorLanState} [lan]
 * @property {string} [accessToken]
 * @property {string} [refreshToken]
 */

const CONFIG_FILENAME = '.shadeconnector-cli.json';
const CONFIG_PATH = path.join(os.homedir(), CONFIG_FILENAME);

/**
 * Test whether a file exists.
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function fileExists(filePath) {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Merge user configuration with the default values expected by the CLI.
 * @param {Partial<ShadeConnectorConfig>} [config]
 * @returns {ShadeConnectorConfig}
 */
function withDefaults(config = {}) {
  const merged = {
    baseUrl: DEFAULT_BASE_URL,
    appCode: DEFAULT_APP_CODE,
    timeout: 10000,
    insecure: false,
    deviceCache: {},
    lan: {
      mainTokens: {},
      accessTokens: {},
    },
    ...config,
  };
  if (!merged.deviceCache || typeof merged.deviceCache !== 'object') {
    merged.deviceCache = {};
  }
  if (!merged.lan || typeof merged.lan !== 'object') {
    merged.lan = { mainTokens: {}, accessTokens: {} };
  }
  if (!merged.lan.mainTokens || typeof merged.lan.mainTokens !== 'object') {
    merged.lan.mainTokens = {};
  }
  if (!merged.lan.accessTokens || typeof merged.lan.accessTokens !== 'object') {
    merged.lan.accessTokens = {};
  }
  return merged;
}

/**
 * Load the configuration file from disk (creating default values if missing).
 * @returns {Promise<ShadeConnectorConfig>}
 */
async function loadConfig() {
  if (!(await fileExists(CONFIG_PATH))) {
    return withDefaults();
  }
  try {
    const raw = await fs.promises.readFile(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    return withDefaults(parsed);
  } catch (error) {
    throw new Error(`Failed to read config at ${CONFIG_PATH}: ${error.message}`);
  }
}

/**
 * Persist configuration to disk.
 * @param {ShadeConnectorConfig} config
 * @returns {Promise<void>}
 */
async function saveConfig(config) {
  const data = JSON.stringify(config, null, 2);
  const dir = path.dirname(CONFIG_PATH);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(CONFIG_PATH, `${data}\n`, 'utf8');
}

/**
 * Mutate and persist configuration atomically.
 * @param {(config: ShadeConnectorConfig) => Promise<ShadeConnectorConfig>|ShadeConnectorConfig} mutator
 * @returns {Promise<ShadeConnectorConfig>} updated config
 */
async function updateConfig(mutator) {
  const current = await loadConfig();
  const updated = await mutator({ ...current });
  await saveConfig(withDefaults(updated));
  return loadConfig();
}

/**
 * Update the cached device map with new information from cloud or LAN responses.
 * @param {ShadeConnectorConfig} config
 * @param {ConnectorDevice|ConnectorDevice[]} devices
 * @param {string|null} [parentMac]
 * @returns {ShadeConnectorConfig}
 */
function rememberDevices(config, devices, parentMac = null) {
  const cache = { ...config.deviceCache };

  function record(device, parent) {
    if (!device || !device.mac) {
      return;
    }
    cache[device.mac.toUpperCase()] = {
      mac: device.mac,
      deviceType: device.deviceType,
      deviceAlias: device.deviceAlias,
      parentMac: parent || null,
      lastSeen: new Date().toISOString(),
    };
    if (Array.isArray(device.childs)) {
      device.childs.forEach((child) => record(child, device.mac));
    }
  }

  if (Array.isArray(devices)) {
    devices.forEach((device) => record(device, parentMac));
  } else if (devices && typeof devices === 'object') {
    record(devices, parentMac);
  }

  return { ...config, deviceCache: cache };
}

/**
 * Retrieve a cached device entry by MAC address.
 * @param {ShadeConnectorConfig} config
 * @param {string} mac
 * @returns {ShadeConnectorDeviceCacheEntry|undefined}
 */
function lookupDevice(config, mac) {
  if (!mac) return undefined;
  const cache = config.deviceCache || {};
  return cache[mac.toUpperCase()];
}

/**
 * Merge LAN discovery state returned by {@link module:lan.LanController} into config.
 * @param {ShadeConnectorConfig} config
 * @param {ShadeConnectorLanState} [lanState]
 * @returns {ShadeConnectorConfig}
 */
function mergeLanState(config, lanState = {}) {
  const lan = withDefaults(config).lan;
  const mergedLan = {
    ...lan,
    mainTokens: { ...lan.mainTokens },
    accessTokens: { ...lan.accessTokens },
  };

  if (lanState.mainTokens && typeof lanState.mainTokens === 'object') {
    Object.entries(lanState.mainTokens).forEach(([mac, entry]) => {
      if (!entry) {
        return;
      }
      const normalized = mac.toUpperCase();
      mergedLan.mainTokens[normalized] = {
        token: entry.token || (typeof entry === 'string' ? entry : undefined),
        updatedAt: entry.updatedAt || new Date().toISOString(),
        source: entry.source || 'lan',
      };
    });
  }

  if (lanState.accessTokens && typeof lanState.accessTokens === 'object') {
    Object.entries(lanState.accessTokens).forEach(([mac, entry]) => {
      if (!entry) {
        return;
      }
      const normalized = mac.toUpperCase();
      mergedLan.accessTokens[normalized] = {
        token: entry.token || (typeof entry === 'string' ? entry : undefined),
        updatedAt: entry.updatedAt || new Date().toISOString(),
        source: entry.source || 'lan',
      };
    });
  }

  return {
    ...config,
    lan: mergedLan,
  };
}

module.exports = {
  CONFIG_PATH,
  loadConfig,
  saveConfig,
  updateConfig,
  withDefaults,
  rememberDevices,
  lookupDevice,
  mergeLanState,
};
