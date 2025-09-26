# ShadeConnector CLI Architecture

This document describes the structure, data flow, and key components of the ShadeConnector CLI. The goal is to make maintenance and future feature work straightforward.

## 1. Overview

The CLI provides two control planes for ShadeConnector devices:

1. **Cloud REST API** – mirrors the Android app’s HTTPS calls (login, device list, device control, status queries).
2. **LAN multicast protocol** – reimplements the UDP-based local control layer used by the Connector hub, enabling offline operation once tokens are known.

All state (tokens, cached devices, LAN metadata) lives in a single user-scoped JSON config file (`~/.shadeconnector-cli.json` by default).

```
┌────────────┐       ┌────────────┐       ┌──────────────┐
│ CLI (bin)  │ ───►  │ HTTP (api) │ ───►  │ Cloud API    │
│ commands   │       └────────────┘       └──────────────┘
│            │
│            │ ───►  │ UDP (lan)  │ ───►  │ Connector hub│
└────────────┘       └────────────┘       └──────────────┘
        │
        ▼
  ~/.shadeconnector-cli.json
```

## 2. Modules

### 2.1 `src/api.js`

- Encapsulates Axios-based HTTP client (`ConnectorClient`).
- Implements password hashing (MD5 → Base64 → bcrypt), message ID generation, and helper methods for `login`, `getDevices`, `getDeviceInfo`, and `deviceControl`.
- Exports convenience wrappers used by tests.
- Keeps Axios configuration centralised (timeout, base URL, headers, TLS options).

### 2.2 `src/lan.js`

- Provides `LanController`, an `EventEmitter` handling multicast sockets.
- Responsibilities:
  - Join multicast group (`238.0.0.18`) and manage resend/acknowledgement lifecycle.
  - Derive LAN access tokens via AES-128-ECB using the first 16 chars of the cloud access token (or an overridden device key).
  - Maintain caches of hub tokens and latest device state.
  - Expose high-level operations (`getDeviceList`, `readDeviceState`, `setBlindPosition`, `sendOperation`).
  - Produce a serialisable `getPersistentState()` snapshot used for config persistence.

### 2.3 `src/config.js`

- Manages configuration defaults, disk IO, and merge helpers.
- Structure of persisted config:

```json
{
  "baseUrl": "https://connectoreu.shadeconnector.com:8443",
  "appCode": "92c9c09a-b7b5-4c6c-bbb9-028b761763d9",
  "accessToken": "…",
  "refreshToken": "…",
  "deviceCache": {
    "083A8DA52BCC": { "deviceType": "02000001", … },
    "083A8DA52BCC0001": { … }
  },
  "lan": {
    "mainTokens": {
      "083A8DA52BCC": {
        "token": "…",
        "updatedAt": "2025-09-26T10:00:00Z",
        "source": "heartbeat"
      }
    },
    "accessTokens": {}
  }
}
```

- `rememberDevices` updates the cache after any cloud or LAN status fetch.
- `mergeLanState` merges `LanController` snapshots into persisted config.

### 2.4 `bin/connector.js`

- Defines the CLI via Commander.
- Global flags control base URL, app code, HTTP timeout, TLS strictness, tokens, and LAN behaviour (`--lan-interface`, `--lan-timeout`).
- Commands:
  - `login` – authenticate and store tokens.
  - `devices` – list via cloud REST.
  - `lan-devices` – trigger LAN discovery (non-fatal on timeouts).
  - `open` / `close` – move blinds (cloud by default, `--lan` for multicast; supports `--status`).
  - `status` – fetch a device’s state (cloud or `--lan`).
  - `config-path` – print config location.

Each command uses `instantiateClient`/`instantiateLanControllerInstance` to honour global options. Movement commands guard against accidentally targeting the gateway parent MAC.

## 3. Data flow examples

### 3.1 Cloud `open --mac <child>`

1. Resolve device type from cache or options.
2. Fetch access token (from flag/config).
3. Call `ConnectorClient.deviceControl` with `targetPosition` payload.
4. On success, optionally refresh status (`getDeviceInfo`) and update cache.

### 3.2 LAN `open --mac <child> --lan`

1. Start `LanController` (join multicast group).
2. Ensure a hub token: use cached value or trigger `GetDeviceList`, falling back to passive listening.
3. Generate `AccessToken` by encrypting the hub token with AES key.
4. Broadcast `WriteDevice` packet up to three times; await `WriteDeviceAck` (or timeout error).
5. Optionally request `ReadDevice` for status; update config with new LAN state snapshot.
6. Tear down the socket.

## 4. Error handling

- Cloud requests throw rich errors containing `retCode`/`retMsg` and are displayed as `✖ message`.
- LAN path:
  - Missing AES key → explicit guidance to log in (`Unable to derive LAN device key`).
  - Token acquisition timeouts → `ensureMainToken` rejects, emitted to user.
  - `lan-devices` warns on timeout but continues listening to capture heartbeats.
  - UDP send/receive errors surface via warning logs and rejected promises.

## 5. Tests

Located under `test/` and executed with `npm test` (Node’s built-in test runner).

- `api.test.js` – verifies hashing helpers.
- `lan.test.js` – validates AES token generation matches Android implementation and that token caching serialises correctly.

## 6. Dependencies

| Package | Purpose |
| --- | --- |
| `commander` | CLI parsing |
| `axios` | HTTP client |
| `bcryptjs` | Reproducing Android bcrypt hashing |
| Node stdlib | `crypto`, `dgram`, `events`, `fs`, `path`, `os` |

No native modules are required; the CLI runs on Node.js ≥ 18.

## 7. Future extensions

- Add LAN scene execution and group controls (`LanController.sceneExec`).
- Persist `accessTokens` per child device to reduce repeated AES operations.
- Implement MQTT listener for real-time updates.
- Support token refresh workflow and background LAN daemon mode.
