"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RoonApi = require("node-roon-api");
const RoonApiBrowse = require("node-roon-api-browse");
const RoonApiImage = require("node-roon-api-image");
const RoonApiTransport = require("node-roon-api-transport");

function getConfigPath() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "roon-cli", "config.json");
  }

  const configRoot = process.env.XDG_CONFIG_HOME
    ? path.resolve(process.env.XDG_CONFIG_HOME)
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : path.join(os.homedir(), ".config");
  return path.join(configRoot, "roon-cli", "config.json");
}

function readState(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`Could not read Roon authorization state at ${filePath}: ${error.message}`);
  }
}

function updateState(filePath, update) {
  const config = readState(filePath);
  update(config);
  writeState(filePath, config);
  return config;
}

function writeState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
  } catch (error) {
    throw new Error(`Could not save Roon authorization state at ${filePath}: ${error.message}`);
  }
}

function createRoonExtension(onPaired, onUnpaired) {
  const configPath = getConfigPath();
  const roon = new RoonApi({
    extension_id: "com.roonlabs.cli",
    display_name: "Roon CLI",
    display_version: "0.1.0",
    publisher: "Roon CLI",
    email: "roon-cli@localhost",
    log_level: "none",
    get_persisted_state: () => readState(configPath).roonstate || {},
    set_persisted_state: (state) => {
      const config = readState(configPath);
      config.roonstate = state;
      writeState(configPath, config);
    },
    core_paired: onPaired,
    core_unpaired: onUnpaired,
  });

  roon.init_services({
    required_services: [RoonApiBrowse, RoonApiImage, RoonApiTransport],
  });
  return roon;
}

module.exports = { createRoonExtension, getConfigPath, readState, updateState };
