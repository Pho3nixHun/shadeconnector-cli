'use strict';

/**
 * @fileoverview Multicast LAN controller used to talk directly to Connector hubs. The class is
 * only exported from the Node entry point because it depends on UDP sockets.
 */

const dgram = require('node:dgram');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { ConnectorClient } = require('./api');

const MULTICAST_GROUP = '238.0.0.18';
const TARGET_PORT = 32100;
const LISTEN_PORT = 32101;
const PACK_SEND_COUNT = 3;
const PACK_SEND_SPAN_TIME = 500;
const DEFAULT_ACK_TIMEOUT = 2000;

/**
 * @typedef {Object} LanControllerOptions
 * @property {string} [interfaceAddress]
 * @property {number} [listenPort]
 * @property {number} [targetPort]
 * @property {string} [multicastGroup]
 * @property {number} [packSendCount]
 * @property {number} [packSendSpanTime]
 * @property {number} [ackTimeout]
 * @property {Record<string, {token?: string, updatedAt?: string, source?: string}>} [initialMainTokens]
 * @property {{log?: Function, warn?: Function, error?: Function, debug?: Function}|Console} [logger]
 * @property {string} [deviceKey]
 * @property {string} [accessToken]
 */

/**
 * @typedef {Object} LanSendOptions
 * @property {number} [repeat]
 * @property {number} [span]
 */

/**
 * @typedef {Object} LanAckOptions
 * @property {number} [timeout]
 * @property {boolean} [forceRefresh]
 * @property {number} [repeat]
 * @property {number} [span]
 */

/**
 * @typedef {{ack: Object, accessToken: string}} LanWriteResult
 */

/**
 * @typedef {Object} LanDeviceState
 * @property {string} mac
 * @property {string|null} deviceType
 * @property {Object} data
 * @property {string} updatedAt
 */

/**
 * Pause execution for the given duration.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalise a MAC address string.
 * @param {string} mac
 * @returns {string}
 */
function normalizeMac(mac) {
  return (mac || '').trim().toUpperCase();
}

/**
 * Return the current ISO timestamp.
 * @returns {string}
 */
function nowIso() {
  return new Date().toISOString();
}

/**
 * Reimplementation of the Android LAN multicast protocol.
 *
 * @extends EventEmitter
 * @fires LanController#packet
 * @fires LanController#token
 * @fires LanController#state
 */
class LanController extends EventEmitter {
  /**
   * @param {LanControllerOptions} [options]
   */
  constructor(options = {}) {
    super();
    const {
      interfaceAddress = undefined,
      listenPort = LISTEN_PORT,
      targetPort = TARGET_PORT,
      multicastGroup = MULTICAST_GROUP,
      packSendCount = PACK_SEND_COUNT,
      packSendSpanTime = PACK_SEND_SPAN_TIME,
      ackTimeout = DEFAULT_ACK_TIMEOUT,
      initialMainTokens = {},
      logger = console,
      deviceKey,
      accessToken,
    } = options;

    this.interfaceAddress = interfaceAddress;
    this.listenPort = listenPort;
    this.targetPort = targetPort;
    this.multicastGroup = multicastGroup;
    this.packSendCount = packSendCount;
    this.packSendSpanTime = packSendSpanTime;
    this.ackTimeout = ackTimeout;
    this.logger = logger;
    this._deviceKey = deviceKey || null;
    this.accessToken = accessToken || null;

    this.socket = null;
    this.started = false;
    this.pendingRequests = new Map();
    this.mainTokens = new Map();
    this.deviceStates = new Map();

    Object.entries(initialMainTokens || {}).forEach(([mac, entry]) => {
      if (!entry) return;
      const token = typeof entry === 'string' ? entry : entry.token;
      if (!token) return;
      this.mainTokens.set(normalizeMac(mac), {
        token,
        updatedAt: entry.updatedAt || nowIso(),
        source: entry.source || 'config',
      });
    });
  }

  /**
   * Join the multicast group and begin processing packets.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.started) {
      return;
    }
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    await new Promise((resolve, reject) => {
      let resolved = false;

      const handleError = (error) => {
        if (!resolved) {
          reject(error);
        } else {
          this.logger.error?.('LAN socket error:', error);
          this.emit('error', error);
        }
      };

      this.socket.once('error', handleError);
      this.socket.bind(this.listenPort, () => {
        resolved = true;
        try {
          this.socket.addMembership(this.multicastGroup, this.interfaceAddress);
          this.socket.setMulticastLoopback(true);
          if (typeof this.socket.setMulticastTTL === 'function') {
            this.socket.setMulticastTTL(32);
          }
        } catch (error) {
          reject(error);
          return;
        }
        this.socket.off('error', handleError);
        this.socket.on('error', handleError);
        this.socket.on('message', (message, rinfo) => this.handleIncoming(message, rinfo));
        this.started = true;
        resolve();
      });
    });
  }

  /**
   * Close the underlying socket.
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this.socket) {
      return;
    }
    await new Promise((resolve) => {
      this.socket.close(() => {
        this.started = false;
        this.socket = null;
        resolve();
      });
    });
  }

  /**
   * Resolve the 16-byte AES key used for LAN access tokens.
   * @returns {string}
   */
  getDeviceKey() {
    if (this._deviceKey && this._deviceKey.length >= 16) {
      return this._deviceKey.substring(0, 16);
    }
    if (!this.accessToken || this.accessToken.length < 16) {
      throw new Error('Unable to derive LAN device key. Please login to obtain an access token.');
    }
    return this.accessToken.substring(0, 16);
  }

  /**
   * @param {Buffer} buffer
   * @param {number} [blockSize]
   * @returns {Buffer}
   * @private
   */
  padToBlock(buffer, blockSize = 16) {
    if (buffer.length % blockSize === 0) {
      return buffer;
    }
    const padded = Buffer.alloc(Math.ceil(buffer.length / blockSize) * blockSize);
    buffer.copy(padded);
    return padded;
  }

  /**
   * Generate an encrypted `AccessToken` payload for a WriteDevice command.
   * @param {string} mainToken
   * @returns {string}
   */
  generateAccessToken(mainToken) {
    if (!mainToken) {
      throw new Error('Main device token is required to generate a LAN access token.');
    }
    const key = Buffer.from(this.getDeviceKey(), 'utf8');
    const plaintext = this.padToBlock(Buffer.from(mainToken, 'utf8'));
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return encrypted.toString('hex').toUpperCase();
  }

  /**
   * Broadcast a packet to the multicast group, optionally repeating it.
   * @param {Object} payload
  * @param {LanSendOptions} [options]
   * @returns {Promise<void>}
   * @private
   */
  async sendPacket(payload, options = {}) {
    if (!this.started) {
      await this.start();
    }
    const {
      repeat = this.packSendCount,
      span = this.packSendSpanTime,
    } = options;
    const message = Buffer.from(JSON.stringify(payload));
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      await new Promise((resolve, reject) => {
        this.socket.send(message, this.targetPort, this.multicastGroup, (error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
      if (attempt < repeat - 1) {
        await delay(span);
      }
    }
    this.emit('sent', payload);
  }

  /**
   * Track an outbound message awaiting an acknowledgement.
   * @param {string|number|null} msgId
   * @param {string[]} ackTypes
   * @param {number} [timeout]
   * @returns {() => Promise<Object>}
   * @private
   */
  registerPending(msgId, ackTypes, timeout = this.ackTimeout) {
    if (!msgId) {
      return () => {};
    }
    const key = String(msgId);
    if (this.pendingRequests.has(key)) {
      throw new Error(`Pending request with msgId ${key} already registered.`);
    }

    let timer = null;
    let settled = false;

    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingRequests.delete(key);
        reject(new Error(`LAN request ${key} timed out after ${timeout} ms`));
      }, timeout);

      this.pendingRequests.set(key, {
        ackTypes: Array.isArray(ackTypes) && ackTypes.length > 0 ? ackTypes.map((t) => t.toLowerCase()) : null,
        resolve: (packet) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.pendingRequests.delete(key);
          resolve(packet);
        },
        reject: (error) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.pendingRequests.delete(key);
          reject(error);
        },
      });
    });

    return async () => {
      try {
        return await promise;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    };
  }

  /**
   * Send a packet and resolve once the matching acknowledgement arrives.
   * @param {Object} packet
   * @param {string[]} ackTypes
  * @param {LanAckOptions} [options]
   * @returns {Promise<Object>}
   * @private
   */
  async sendWithAck(packet, ackTypes, options = {}) {
    const msgId = packet.msgID || packet.msgId || ConnectorClient.generateMsgId();
    packet.msgID = msgId;
    packet.msgId = msgId;
    const waitForAck = this.registerPending(msgId, ackTypes, options.timeout);
    try {
      await this.sendPacket(packet, options);
    } catch (error) {
      const pending = this.pendingRequests.get(String(msgId));
      if (pending) {
        pending.reject(error);
      }
      throw error;
    }
    return waitForAck();
  }

  /**
   * Request the latest device list from the hub.
  * @param {LanAckOptions} [options]
   * @returns {Promise<Object>}
   */
  async getDeviceList(options = {}) {
    const packet = {
      msgType: 'GetDeviceList',
    };
    return this.sendWithAck(packet, ['GetDeviceListAck'], options);
  }

  /**
   * Request the current state for a single device via LAN.
   * @param {string} mac
   * @param {string} deviceType
  * @param {LanAckOptions} [options]
   * @returns {Promise<Object>}
   */
  async readDeviceState(mac, deviceType, options = {}) {
    if (!mac || !deviceType) {
      throw new Error('mac and deviceType are required to read device state');
    }
    const packet = {
      msgType: 'ReadDevice',
      mac,
      deviceType,
    };
    return this.sendWithAck(packet, ['ReadDeviceAck'], options);
  }

  /**
   * Resolve or wait for the hub token corresponding to a device MAC.
   * @param {string} mac
   * @param {LanAckOptions} [options]
   * @returns {Promise<string>}
   */
  async ensureMainToken(mac, options = {}) {
    const normalized = normalizeMac(mac);
    const cached = this.mainTokens.get(normalized);
    if (cached && cached.token) {
      return cached.token;
    }

    const { timeout = 3000, forceRefresh = true } = options;

    const waitForToken = new Promise((resolve, reject) => {
      let settled = false;
      const handleToken = (payload) => {
        if (settled) {
          return;
        }
        if (payload.mac === normalized) {
          settled = true;
          cleanup();
          resolve(payload.token);
        }
      };

      const timeoutId = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for LAN token for ${normalized}`));
      }, timeout);

      const cleanup = () => {
        clearTimeout(timeoutId);
        this.off('token', handleToken);
      };

      this.on('token', handleToken);
    });

    if (forceRefresh) {
      this.getDeviceList().catch((error) => {
        this.logger.warn?.('Failed to refresh device list over LAN:', error.message || error);
      });
    }

    return waitForToken;
  }

  /**
   * Send a `targetPosition` command to a blind over LAN.
   * @param {string} mac
   * @param {string} deviceType
   * @param {number} position
   * @param {LanAckOptions} [options]
   * @returns {Promise<LanWriteResult>}
   */
  async setBlindPosition(mac, deviceType, position, options = {}) {
    if (position < 0 || position > 100) {
      throw new Error('Position must be between 0 and 100.');
    }
    const token = await this.ensureMainToken(mac, options);
    const accessToken = this.generateAccessToken(token);
    const packet = {
      msgType: 'WriteDevice',
      mac,
      deviceType,
      AccessToken: accessToken,
      data: {
        targetPosition: position,
      },
    };

    const ack = await this.sendWithAck(packet, ['WriteDeviceAck'], options);
    return { ack, accessToken };
  }

  /**
   * Send a generic payload over LAN.
   * @param {string} mac
   * @param {string} deviceType
   * @param {Object} payload
   * @param {LanAckOptions} [options]
   * @returns {Promise<LanWriteResult>}
   */
  async sendOperation(mac, deviceType, payload, options = {}) {
    const token = await this.ensureMainToken(mac, options);
    const accessToken = this.generateAccessToken(token);
    const packet = {
      msgType: 'WriteDevice',
      mac,
      deviceType,
      AccessToken: accessToken,
      data: payload,
    };
    const ack = await this.sendWithAck(packet, ['WriteDeviceAck'], options);
    return { ack, accessToken };
  }

  /**
   * Process an incoming packet.
   * @param {Buffer} buffer
  * @param {import('node:dgram').RemoteInfo} rinfo
   * @returns {void}
   * @private
   */
  handleIncoming(buffer, rinfo) {
    let text = buffer.toString('utf8');
    if (!text) {
      return;
    }
    text = text.trim();
    if (!text.startsWith('{') || !text.endsWith('}')) {
      return;
    }
    let packet;
    try {
      packet = JSON.parse(text);
    } catch (error) {
      this.logger.debug?.('Failed to parse LAN packet:', error.message);
      return;
    }

    const msgType = (packet.msgType || packet.msgtype || '').trim();
    const msgId = packet.msgID || packet.msgId || packet.msgid || null;
    const mac = normalizeMac(packet.mac || packet.Mac || '');

    if (packet.data && typeof packet.data === 'string') {
      try {
        packet.data = JSON.parse(packet.data);
      } catch (error) {
        // keep original string
      }
    }

    if (msgType) {
      packet.msgType = msgType;
    }
    if (msgId) {
      packet.msgId = msgId;
    }
    if (mac) {
      packet.mac = mac;
    }

    this.emit('packet', packet, rinfo);

    switch (msgType) {
      case 'Heartbeat':
      case 'GetDeviceListAck':
        this.captureMainToken(mac, packet.token, msgType);
        break;
      case 'ReadDeviceAck':
      case 'Report':
        if (mac && packet.data) {
          this.deviceStates.set(mac, {
            mac,
            deviceType: packet.deviceType || packet.device_type || null,
            data: packet.data,
            updatedAt: nowIso(),
          });
          this.emit('state', this.deviceStates.get(mac));
        }
        break;
      default:
        break;
    }

    if (msgId) {
      const pending = this.pendingRequests.get(String(msgId));
      if (pending) {
        if (!pending.ackTypes || pending.ackTypes.includes(msgType.toLowerCase())) {
          pending.resolve(packet);
        }
      }
    }
  }

  /**
   * Cache a token emitted by the hub.
   * @param {string} mac
   * @param {string} token
   * @param {string} [source]
   * @returns {void}
   * @private
   */
  captureMainToken(mac, token, source = 'heartbeat') {
    if (!mac || !token) {
      return;
    }
    const normalized = normalizeMac(mac);
    const current = this.mainTokens.get(normalized);
    if (!current || current.token !== token) {
      this.mainTokens.set(normalized, {
        token,
        updatedAt: nowIso(),
        source,
      });
      this.emit('token', { mac: normalized, token, source });
    } else {
      this.mainTokens.set(normalized, {
        ...current,
        updatedAt: nowIso(),
        source,
      });
    }
  }

  /**
   * Return the cached token for a MAC address, if any.
   * @param {string} mac
   * @returns {string|null}
   */
  getMainToken(mac) {
    const normalized = normalizeMac(mac);
    const entry = this.mainTokens.get(normalized);
    return entry ? entry.token : null;
  }

  /**
   * Return the cached device state emitted by `ReadDeviceAck` or `Report`.
   * @param {string} mac
   * @returns {LanDeviceState|null}
   */
  getDeviceState(mac) {
    return this.deviceStates.get(normalizeMac(mac)) || null;
  }

  /**
   * Serialise the LAN caches for persistence.
   * @returns {{mainTokens: Record<string, {token: string, updatedAt: string, source: string}>}}
   */
  getPersistentState() {
    const mainTokens = {};
    this.mainTokens.forEach((value, key) => {
      mainTokens[key] = {
        token: value.token,
        updatedAt: value.updatedAt,
        source: value.source,
      };
    });
    return {
      mainTokens,
    };
  }
}

module.exports = {
  LanController,
  MULTICAST_GROUP,
  TARGET_PORT,
  LISTEN_PORT,
  PACK_SEND_COUNT,
  PACK_SEND_SPAN_TIME,
};
