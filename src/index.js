'use strict';

/**
 * @fileoverview Browser-friendly entry point exporting the cloud REST helpers.
 */

const {
  ConnectorClient,
  DEFAULT_BASE_URL,
  DEFAULT_APP_CODE,
  login,
  getDevices,
  setBlindPosition,
  getDeviceStatus,
} = require('./api');

module.exports = {
  ConnectorClient,
  DEFAULT_BASE_URL,
  DEFAULT_APP_CODE,
  login,
  getDevices,
  setBlindPosition,
  getDeviceStatus,
};
