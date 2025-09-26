'use strict';

/**
 * @fileoverview Cloud REST client helpers used by both the CLI and library consumers.
 * The module exposes the same hashing and request behaviour implemented by the Android app.
 */

const axios = require('axios');
const bcrypt = require('bcryptjs');
const CryptoJS = require('crypto-js');

/**
 * @typedef {Object} ConnectorLoginResponse
 * @property {string} accessToken
 * @property {string} refreshToken
 * @property {string} [tokenType]
 * @property {string} [retCode]
 * @property {string} [retMsg]
 */

/**
 * @typedef {Object} ConnectorDevice
 * @property {string} mac
 * @property {string} [deviceType]
 * @property {string} [deviceAlias]
 * @property {number|string} [deviceOnline]
 * @property {Object|string} [deviceData]
 * @property {ConnectorDevice[]} [childs]
 */

/**
 * @typedef {Object} ConnectorDeviceInfo
 * @property {string} mac
 * @property {string} [deviceType]
 * @property {string} [deviceAlias]
 * @property {Object|string} [deviceData]
 * @property {Object} [status]
 */

/**
 * @typedef {Object} DeviceCommandOptions
 * @property {string} accessToken
 * @property {string} mac
 * @property {string} deviceType
 * @property {string} [msgId]
 * @property {Object} [commands]
 */

/**
 * @typedef {Object} ConnectorCommandResponse
 * @property {string} [retCode]
 * @property {string} [retMsg]
 * @property {string} [msgId]
 * @property {Object|string|number|boolean|null} [result]
 */

const isNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
const URLCtor = typeof URL === 'function' ? URL : null;

/**
 * Base64-encode a UTF-8 string, supporting both Node.js and browser runtimes.
 * @param {string} str
 * @returns {string}
 */
function base64EncodeUtf8(str) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64');
  }
  if (typeof btoa === 'function') {
    const utf8 = encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
    return btoa(utf8);
  }
  throw new Error('Base64 encoding is not supported in this environment.');
}

const DEFAULT_BASE_URL = 'https://connectoreu.shadeconnector.com:8443';
const DEFAULT_APP_CODE = '92c9c09a-b7b5-4c6c-bbb9-028b761763d9';

/**
 * @typedef {Object} ConnectorClientOptions
 * @property {string} [baseUrl]
 * @property {string} [appCode]
 * @property {number} [timeout]
 * @property {boolean} [insecure]
 */

/**
 * @typedef {Object} LoginOptions
 * @property {boolean|string} [hashPassword=true]
 * @property {('bcrypt'|'md5'|'none')} [hashStrategy]
 */

/**
 * Axios-backed client for the ShadeConnector REST API.
 */
class ConnectorClient {
  constructor(options = {}) {
    const {
      baseUrl = DEFAULT_BASE_URL,
      appCode = DEFAULT_APP_CODE,
      timeout = 10000,
      insecure = false,
    } = options;

    this.baseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    this.appCode = appCode;
    this.timeout = timeout;
    this.insecure = Boolean(insecure);

    const axiosOptions = {
      baseURL: this.baseUrl,
      timeout: this.timeout,
      headers: {
        'User-Agent': 'shadeconnector-cli/0.1',
        Accept: 'application/json, text/plain, */*',
      },
      validateStatus: (status) => status >= 200 && status < 500,
    };

    if (this.insecure && isNode) {
      // Lazily require to keep browser bundles clean
      // eslint-disable-next-line global-require
      const https = require('https');
      axiosOptions.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    }

    this.http = axios.create(axiosOptions);
  }

  /**
   * Calculate the uppercased MD5 hash of an input string.
   * @param {string} password
   * @returns {string}
   */
  static md5(password) {
    return CryptoJS.MD5(password).toString(CryptoJS.enc.Hex).toUpperCase();
  }

  /**
   * Derive the lower-case middle 16 characters of the second MD5 hash.
   * @param {string} password
   * @returns {string}
   */
  static md5Low16(password) {
    const first = ConnectorClient.md5(password);
    const second = CryptoJS.MD5(first).toString(CryptoJS.enc.Hex);
    return second.substring(8, 24).toLowerCase();
  }

  /**
   * Generate the Base64 encoded seed consumed by the Android bcrypt routine.
   * @param {string} password
   * @returns {string}
   */
  static passwordSeed(password) {
    const low16 = ConnectorClient.md5Low16(password);
    return base64EncodeUtf8(low16);
  }

  /**
   * Reproduce the Android client-side bcrypt hashing pipeline.
   * @param {string} password
   * @returns {string}
   */
  static encryptPassword(password) {
    const seed = ConnectorClient.passwordSeed(password);
    return bcrypt.hashSync(seed, 10);
  }

  /**
   * Generate a timestamp-based message ID matching the mobile app format.
   * @param {Date} [date]
   * @returns {string}
   */
  static generateMsgId(date = new Date()) {
    const pad = (value, length) => value.toString().padStart(length, '0');
    const year = date.getFullYear();
    const month = pad(date.getMonth() + 1, 2);
    const day = pad(date.getDate(), 2);
    const hours = pad(date.getHours(), 2);
    const minutes = pad(date.getMinutes(), 2);
    const seconds = pad(date.getSeconds(), 2);
    const millis = pad(date.getMilliseconds(), 3);
    return `${year}${month}${day}${hours}${minutes}${seconds}${millis}`;
  }

  /**
   * Authenticate against the Connector cloud service.
   * @param {string} loginName
   * @param {string} password
   * @param {LoginOptions} [options]
  * @returns {Promise<ConnectorLoginResponse>}
   */
  async login(loginName, password, options = {}) {
    if (!loginName || !password) {
      throw new Error('loginName and password are required');
    }

    const { hashPassword = true, hashStrategy } = options;
    let strategy;
    if (hashStrategy) {
      strategy = hashStrategy;
    } else if (typeof hashPassword === 'string') {
      strategy = hashPassword;
    } else {
      strategy = hashPassword ? 'bcrypt' : 'none';
    }

    let passwordValue = password;
    const payload = {
      loginName,
      appCode: this.appCode,
      msgId: ConnectorClient.generateMsgId(),
    };

    switch (strategy) {
      case 'bcrypt':
        passwordValue = ConnectorClient.encryptPassword(password);
        payload.version = 'v2';
        break;
      case 'md5':
        passwordValue = ConnectorClient.md5(password);
        break;
      case 'none':
        passwordValue = password;
        break;
      default:
        throw new Error(`Unsupported hash strategy: ${strategy}`);
    }

    payload.password = passwordValue;

    const response = await this.postForm('/userCenter/user/login', payload);
    return this.assertSuccess(response, 'Login failed');
  }

  /**
   * Exchange an expired access token for a fresh pair.
   * @param {string} accessToken
   * @param {string} refreshToken
  * @returns {Promise<ConnectorLoginResponse>}
   */
  async refreshToken(accessToken, refreshToken) {
    const payload = {
      accessToken,
      refreshToken,
      msgId: ConnectorClient.generateMsgId(),
    };
    const response = await this.postForm('/userCenter/user/refreshToken', payload);
    return this.assertSuccess(response, 'Refresh token failed');
  }

  /**
   * Retrieve all hubs and child devices linked to the account.
   * @param {string} accessToken
  * @returns {Promise<ConnectorDevice[]>} devices
   */
  async getDevices(accessToken) {
    const payload = {
      accessToken,
      msgId: ConnectorClient.generateMsgId(),
    };
    const response = await this.postForm('/userCenter/deviceService/listWithSlaves', payload);
    const data = this.assertSuccess(response, 'Failed to fetch device list');
    return data.devices || [];
  }

  /**
   * Fetch detailed device information and cached state.
   * @param {string} accessToken
   * @param {string} mac
   * @param {string} deviceType
  * @returns {Promise<ConnectorDeviceInfo>}
   */
  async getDeviceInfo(accessToken, mac, deviceType) {
    const payload = {
      accessToken,
      mac,
      deviceType,
      msgId: ConnectorClient.generateMsgId(),
    };
    const response = await this.postForm('/userCenter/deviceService/getDeviceInfo', payload);
    const data = this.assertSuccess(response, 'Failed to fetch device info');
    return data.device || data;
  }

  /**
   * Issue a control command to a device via the cloud API.
   * @param {Object} params
   * @param {string} params.accessToken
   * @param {string} params.mac
   * @param {string} params.deviceType
   * @param {string} [params.msgId]
   * @param {Object} [params.commands]
  * @returns {Promise<ConnectorCommandResponse>}
   */
  async deviceControl({
    accessToken,
    mac,
    deviceType,
    msgId,
    commands = {},
  }) {
    if (!accessToken) throw new Error('accessToken is required');
    if (!mac) throw new Error('mac is required');
    if (!deviceType) throw new Error('deviceType is required');

    const payload = {
      accessToken,
      mac,
      deviceType,
      msgId: msgId || ConnectorClient.generateMsgId(),
      ...commands,
    };

    const response = await this.postForm('/userCenter/deviceService/deviceControl', payload);
    return this.assertSuccess(response, 'Device control command failed');
  }

  /**
   * Internal helper to send form-encoded POST requests.
  * @template T
   * @param {string} path
   * @param {Object} params
  * @returns {Promise<T>}
   * @private
   */
  async postForm(path, params) {
    let resolvedUrl;
    if (URLCtor) {
      resolvedUrl = new URLCtor(path, this.baseUrl).toString();
    } else {
      const { URL: NodeURL } = require('url');
      resolvedUrl = new NodeURL(path, this.baseUrl).toString();
    }
    const formData = new URLSearchParams();
    Object.entries(params || {}).forEach(([key, value]) => {
      if (value === undefined || value === null) {
        return;
      }
      if (Array.isArray(value) || typeof value === 'object') {
        formData.append(key, JSON.stringify(value));
      } else {
        formData.append(key, String(value));
      }
    });

    const response = await this.http.post(resolvedUrl, formData.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    return response.data;
  }

  /**
   * Validate the standard Connector API envelope.
  * @template {Record<string, any>} T
  * @param {T} data
   * @param {string} [fallbackMessage]
  * @returns {T}
   * @private
   */
  assertSuccess(data, fallbackMessage = 'Request failed') {
    if (!data || typeof data !== 'object') {
      throw new Error(`${fallbackMessage}: empty response`);
    }

    const { retCode, retMsg } = data;
    if (retCode === undefined || retCode === null) {
      return data;
    }

    if (retCode === '20000' || retCode === '0000') {
      return data;
    }

    const message = retMsg || fallbackMessage;
    const error = new Error(`${fallbackMessage}: [${retCode}] ${message}`);
    error.retCode = retCode;
    error.retMsg = retMsg;
    throw error;
  }
}

// Simple CLI wrappers
const client = new ConnectorClient();

/**
 * Convenience function mirroring {@link ConnectorClient#login}.
 * @param {string} username
 * @param {string} password
 * @returns {Promise<string|null>} access token when successful.
 */
async function login(username, password) {
  const result = await client.login(username, password);
  return result && result.accessToken ? result.accessToken : null;
}

/**
 * Wrapper around {@link ConnectorClient#getDevices} using the shared client instance.
 * @param {string} token
 * @returns {Promise<ConnectorDevice[]>}
 */
async function getDevices(token) {
  return await client.getDevices(token);
}

/**
 * Set the `targetPosition` of a blind via the cloud API.
 * @param {string} token
 * @param {string} mac
 * @param {string} type
 * @param {number} position
 * @returns {Promise<ConnectorCommandResponse>}
 */
async function setBlindPosition(token, mac, type, position) {
  return await client.deviceControl({
    accessToken: token,
    mac,
    deviceType: type,
    commands: { targetPosition: position },
  });
}

/**
 * Fetch device status via {@link ConnectorClient#getDeviceInfo}.
 * @param {string} token
 * @param {string} mac
 * @param {string} type
 * @returns {Promise<ConnectorDeviceInfo>}
 */
async function getDeviceStatus(token, mac, type) {
  return await client.getDeviceInfo(token, mac, type);
}

module.exports = {
  ConnectorClient,
  DEFAULT_BASE_URL,
  DEFAULT_APP_CODE,
  login,
  getDevices,
  setBlindPosition,
  getDeviceStatus,
};
