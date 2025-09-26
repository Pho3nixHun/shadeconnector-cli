# Reverse Engineering Notes

This document captures the key findings gathered from decompiling the Connector Android application (Connector 2.9.5) and inspecting its resources. It serves as a reference for the CLI implementation and any future automation work against the ecosystem.

## 1. Application configuration

| Setting | Value | Source |
| --- | --- | --- |
| Default cloud domain | `connectoreu.shadeconnector.com` | `decompiled/resources/AndroidManifest.xml` + `SDKConfig` |
| HTTPS port | `8443` | `SDKConfig.API_HTTPS_URL` |
| HTTP port | `8091` | `SDKConfig.API_URL` |
| MQTT endpoints | SSL: `connectoreu.shadeconnector.com:3443`, TCP: `connectoreu.shadeconnector.com:3010` | `SDKConfig` |
| App code | `92c9c09a-b7b5-4c6c-bbb9-028b761763d9` | `SDKConfig` |
| Multicast group | `238.0.0.18` | `MulticastManager` |
| Multicast ports | Target `32100`, Bind `32101` | `MulticastManager` |

The manifest leaves `DEVICE_KEY`, `DOMAIN_NAME`, and `DOMAIN_DEVICE_NAME` empty. At runtime these fall back to the defaults above.

## 2. Authentication flow

`ID3Sdk.login` ultimately posts to `/userCenter/user/login`. The Android client uses a layered hashing scheme implemented in `xh1`:

1. MD5 the password (uppercase hex).
2. MD5 the result again, then take the middle 16 lowercase characters (`md5Low16`).
3. Convert the 16 characters to Base64.
4. Bcrypt the Base64 string (`$2a$10$...`).
5. Submit the bcrypt string with `version=v2`.

Legacy fallback strategies exist (`md5`, `none`), but modern accounts reject them. Tokens returned include `accessToken`, `refreshToken`, and `tokenType`.

The first 16 characters of the `accessToken` are reused as an AES key whenever `SDKConfig.DEVICE_KEY` is empty (the default). This is critical for LAN control (`LanControl.getDeviceKey`).

## 3. Device listing & control (cloud API)

Main endpoints defined in `Api.java` / Retrofit interfaces:

- `POST /userCenter/deviceService/listWithSlaves` – returns hubs (“parent” devices) and their `childs` list.
- `POST /userCenter/deviceService/deviceControl` – accepts `mac`, `deviceType`, `targetPosition`, and optional `operation` fields.
- `POST /userCenter/deviceService/getDeviceInfo` – retrieves the last known state for a specific device.

Relevant response fields:

| Field | Meaning |
| --- | --- |
| `deviceOnline` | 1 if reachable |
| `deviceData` | JSON blob with keys like `currentPosition`, `targetPosition`, `operation`, `batteryLevel` |
| `childs` | Array of virtual MACs ending with channel numbers (e.g. `083A8DA52BCC0001`) |

Cloud control returns `retCode = 20000` (success) or error codes such as `20012` (invalid parameters) or `20104` (auth failure). Only child MACs accept `targetPosition`; sending the command to the hub MAC triggers `20012`.

## 4. LAN multicast protocol

Classes: `LanControl`, `MulticastManager`, `Utils`, and `Cmd` describe the local multicast behaviour.

### 4.1 Packet types

| Message | Direction | Notes |
| --- | --- | --- |
| `Heartbeat` | Hub → multicast | Includes `mac`, `deviceType`, `token`, and `data` with status deltas. Occurs every ~5s. |
| `GetDeviceList` / `GetDeviceListAck` | Controller ↔ hub | Ack contains `token` for the hub and a list of child devices. |
| `ReadDevice` / `ReadDeviceAck` | Controller ↔ hub | Returns full `deviceData`. |
| `WriteDevice` / `WriteDeviceAck` | Controller ↔ hub | Performs control commands. Requires `AccessToken` field. |
| `SceneExec` / `SceneExecAck` | Controller ↔ hub | Scene operations (not yet implemented in CLI). |
| `Report` | Hub → multicast | Push updates after commands. |

### 4.2 LAN access tokens

- `MulticastManager` tracks the `token` from `Heartbeat`/`GetDeviceListAck` in `tokenMap` (keyed by MAC).
- `LanControl.getAccessToken(mac)` encrypts the `token` using AES-128-ECB with the device key (`SDKConfig.DEVICE_KEY` or the first 16 chars of the cloud access token).
- Encryption helper is `Utils.generateLanControlAccessToken` (delegates to `AESUtils.encryptAES2HexString`). The ciphertext is hex uppercase.
- When prior cached tokens exist, `LanControl` verifies them with `Utils.parseLanControlAccessToken`; if the hub token has rotated, a new one is generated.
- Packets are retransmitted `PACK_SEND_COUNT` times (default 3) spaced `PACK_SEND_SPAN_TIME` ms apart (default 500 ms).

### 4.3 State handling

`MulticastManager.doDeviceState` merges incoming JSON (status) into a cached device record and notifies `SDKListener`. The JSON keys are camelCase but often converted to lowercase when displayed in logs/UI. The CLI mirrors this normalisation for consistent output.

## 5. Additional observations

- MQTT: The app includes MQTT clients (`org.eclipse.paho`) but they are dormant in the analysed flows; LAN + REST cover the primary automation paths.
- Scenes & rules: `sceneExec` uses LAN tokens, iterating until it finds a valid token among scene members. Scene definitions live in `DataManager.getScene`.
- BLE/UDP provisioning: `BleManager` and `UdpManager` mention `DEVICE_KEY`, confirming the key reuse pattern.
- Security: LAN commands rely entirely on confidentiality of the cloud access token (or a stored AES key). Anyone with the first 16 characters can control the hub locally.

These findings informed the Node.js CLI implementation (`src/api.js`, `src/lan.js`), allowing both cloud REST access and LAN multicast control.
