'use strict';

/**
 * @fileoverview Node.js entry point extending the browser-safe exports with LAN helpers and
 * configuration utilities.
 */

const core = require('./index');
const { LanController } = require('./lan');
const config = require('./config');

module.exports = {
  ...core,
  LanController,
  config,
};
