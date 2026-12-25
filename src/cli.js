#!/usr/bin/env node
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { startServer } = require("./local-server");
const { requestServer, serverStatus, stopServer } = require("./local-client");

const HELP = `roon-cli (rcli) - control and browse Roon

Usage:
  rcli server [start|status|stop]
  rcli <command> [arguments] [options]

Persistent server:
  server start                           Start Roon Extension and keep it connected
  server status                          Show server and Core connection status
  server stop                            Stop the local server

Zones and outputs:
  zones [--json]                         List zones and now-playing state
  outputs [--json]                       List outputs and volume capabilities
  control <zone> <play|pause|playpause|stop|previous|next>
  play-album <zone-or-output> <album name>
  pause-all
  mute-all <mute|unmute>
  volume <output> <set|up|down|relative|step> [value]
  mute <output> [mute|unmute|toggle]
  seek <zone> <seconds> [--relative]
  settings <zone> [--shuffle true|false] [--auto-radio true|false] [--loop disabled|loop|loop_one|next]
  standby <output> [--control-key key]
  toggle-standby <output> [--control-key key]
  switch <output> [--control-key key]
  transfer <from-zone> <to-zone>
  group <output> [output ...]
  ungroup <output> [output ...]
  play-from-here <zone> <queue-item-id>
  watch <zones|outputs|queue> [zone]
  queue <zone> [--count 100]

Library and artwork:
  browse [hierarchy] [--hierarchy name] [--item-key key] [--input text] [--pop-all]
         [--pop-levels n] [--refresh-list] [--session-key key] [--zone-id id]
         [--display-offset n] [--offset n] [--count n] [--level n]
  browse-load [hierarchy] [--session-key key] [--display-offset n]
              [--offset n] [--count n] [--level n]
  image <image-key> --out <file> [--scale fit|fill|stretch]
        [--width n] [--height n] [--format image/jpeg|image/png]

General options:
  --json                                Print machine-readable JSON
  --timeout <milliseconds>              Wait for Core connection (default: 30000)
  -h, --help                            Show this help

Start the server once with "rcli server start"; keep it running while using
other rcli commands. It listens only on localhost and keeps a single Core
connection alive. Use "rcli server status" to check it, or "rcli server stop"
to stop it. Run the server in the foreground under systemd on a Raspberry Pi.

Use the zone/output ID or its exact display name. Authorization and local server
credentials are stored in the user's OS config folder. Enable Roon CLI in Roon's
Settings > Setup > Extensions the first time.
`;

const BOOLEAN_OPTIONS = new Set(["json", "pop-all", "relative", "refresh-list"]);
const COMMANDS = new Set([
  "zones", "outputs", "pause-all", "mute-all", "control", "volume", "mute", "seek",
  "settings", "standby", "toggle-standby", "switch", "transfer", "group", "ungroup",
  "play-from-here", "play-album", "browse", "browse-load", "image", "queue", "watch",
]);

function parseArgs(args) {
  const positional = [];
  const options = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    const equalIndex = arg.indexOf("=");
    const key = arg.slice(2, equalIndex === -1 ? undefined : equalIndex);
    if (!key) throw new Error("Empty option name.");
    if (equalIndex !== -1) {
      options[key] = arg.slice(equalIndex + 1);
    } else if (BOOLEAN_OPTIONS.has(key)) {
      options[key] = true;
    } else {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Option --${key} requires a value.`);
      }
      options[key] = value;
      index += 1;
    }
  }

  return { positional, options };
}

function boolOption(value, optionName) {
  if (value === undefined) return undefined;
  if (value === true || value === "true") return true;
  if (value === "false") return false;
  throw new Error(`--${optionName} must be true or false.`);
}

function numberOption(value, name, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number.`);
  return number;
}

function integerOption(value, name, fallback) {
  const number = numberOption(value, name, fallback);
  if (number !== undefined && !Number.isInteger(number)) throw new Error(`${name} must be an integer.`);
  return number;
}

function call(service, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      service[method](...args, (error, body) => {
        if (error) reject(new Error(`${method} failed: ${error}`));
        else resolve(body);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function rowsFrom(body, key) {
  if (!body || !Array.isArray(body[key])) {
    throw new Error(`Roon returned an unexpected response (missing ${key}).`);
  }
  return body[key];
}

function findByIdOrName(items, value, kind) {
  const exactId = items.find((item) => item.zone_id === value || item.output_id === value);
  if (exactId) return exactId;

  const matches = items.filter((item) => item.display_name === value);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`More than one ${kind} is named "${value}"; use its ID.`);
  throw new Error(`No ${kind} matches "${value}".`);
}

async function getZones(transport) {
  return rowsFrom(await call(transport, "get_zones"), "zones");
}

async function getOutputs(transport) {
  return rowsFrom(await call(transport, "get_outputs"), "outputs");
}

async function resolveZone(transport, value) {
  return findByIdOrName(await getZones(transport), value, "zone");
}

async function resolveOutput(transport, value) {
  return findByIdOrName(await getOutputs(transport), value, "output");
}

async function resolveZoneOrOutput(transport, value) {
  return findByIdOrName(
    [...(await getZones(transport)), ...(await getOutputs(transport))],
    value,
    "zone or output",
  );
}

function print(value, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else if (typeof value === "string") {
    process.stdout.write(`${value}\n`);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      const title = item.display_name || item.title || item.zone_id || item.output_id || "(untitled)";
      const subtitle = item.subtitle
        || item.now_playing?.two_line?.line2
        || item.now_playing?.one_line?.line1
        || item.state
        || "";
      const id = item.zone_id || item.output_id || item.item_key;
      process.stdout.write(`${title}${subtitle ? ` - ${subtitle}` : ""}${id ? ` [${id}]` : ""}\n`);
    }
  } else if (value && Array.isArray(value.items)) {
    if (value.list?.title) process.stdout.write(`${value.list.title}\n`);
    for (const item of value.items) {
      const subtitle = item.subtitle ? ` - ${item.subtitle}` : "";
      const key = item.item_key ? ` [${item.item_key}]` : "";
      process.stdout.write(`${item.title || "(untitled)"}${subtitle}${key}\n`);
    }
  } else if (value && value.path && value.content_type) {
    process.stdout.write(`Saved ${value.content_type} to ${value.path}\n`);
  } else if (value !== undefined) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

function parseJsonOption(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} must be valid JSON.`);
  }
}

function validateBrowseLoadOptions(offset, count, level, displayOffset) {
  if (offset < 0 || (count !== undefined && count <= 0) || (level !== undefined && level < 0)
    || (displayOffset !== undefined && displayOffset < 0)) {
    throw new Error("--offset, --level, and --display-offset must be non-negative; --count must be greater than zero.");
  }
}

async function dispatch(core, command, positional, options, onEvent) {
  const transport = core.services.RoonApiTransport;
  const browse = core.services.RoonApiBrowse;
  const image = core.services.RoonApiImage;
  const target = (index, label) => {
    if (!positional[index]) throw new Error(`Missing ${label}.`);
    return positional[index];
  };
  const finish = async (promise) => (await promise) ?? "OK";

  switch (command) {
    case "zones":
      return getZones(transport);
    case "outputs":
      return getOutputs(transport);
    case "pause-all":
      return finish(call(transport, "pause_all"));
    case "mute-all":
      if (!["mute", "unmute"].includes(target(0, "mute or unmute"))) {
        throw new Error("mute-all expects 'mute' or 'unmute'.");
      }
      return finish(call(transport, "mute_all", positional[0]));
    case "control": {
      const zone = await resolveZone(transport, target(0, "zone"));
      const action = target(1, "transport action");
      if (!["play", "pause", "playpause", "stop", "previous", "next"].includes(action)) {
        throw new Error(`Unsupported transport action "${action}".`);
      }
      return finish(call(transport, "control", zone, action));
    }
    case "play-album": {
      const zoneOrOutput = await resolveZoneOrOutput(transport, target(0, "zone or output"));
      if (positional.length < 2) throw new Error("play-album requires an album name.");
      const albumName = positional.slice(1).join(" ");
      const zoneId = zoneOrOutput.zone_id || zoneOrOutput.output_id;

      await call(browse, "browse", {
        hierarchy: "search",
        input: albumName,
        pop_all: true,
        zone_or_output_id: zoneId,
      });
      const search = await call(browse, "load", {
        hierarchy: "search",
        offset: 0,
        count: 200,
      });
      const searchItems = (search?.items || []).filter((item) =>
        item.item_key && item.hint !== "header");
      const normalize = (value) => String(value || "").trim().toLowerCase();
      const wanted = normalize(albumName);
      let matches = searchItems.filter((item) => normalize(item.title) === wanted);
      if (matches.length === 0) {
        matches = searchItems.filter((item) => normalize(item.title).includes(wanted));
      }

      if (matches.length === 0) {
        throw new Error(`No album matching "${albumName}" was found.`);
      }
      if (matches.length > 1) {
        const choices = [...new Set(matches.map((item) => item.title))].slice(0, 10).join(", ");
        throw new Error(`More than one album matched "${albumName}" (${choices}); be more specific.`);
      }

      const albumBrowse = await call(browse, "browse", {
        hierarchy: "search",
        item_key: matches[0].item_key,
        zone_or_output_id: zoneId,
      });
      const album = await call(browse, "load", {
        hierarchy: "search",
        offset: 0,
        count: 200,
      });
      const browseItems = Array.isArray(albumBrowse?.list?.items) ? albumBrowse.list.items : [];
      const actions = [...browseItems, ...(album?.items || [])]
        .filter((item) => item.item_key && item.hint !== "header");
      const action = actions.find((item) => /^(play album|play now|start album|start now|play)$/i.test(item.title))
        || actions.find((item) => /^(play|start)\b/i.test(item.title))
        || actions.find((item) => item.hint === "action" && /\b(play|start)\b/i.test(item.title));
      if (!action) {
        const available = actions.map((item) => item.title).filter(Boolean);
        const detail = available.length ? ` Available items: ${available.slice(0, 12).join(", ")}.` : "";
        throw new Error(`Found "${matches[0].title}", but Roon did not return a recognizable playable album action.${detail}`);
      }

      await call(browse, "browse", {
        hierarchy: "search",
        item_key: action.item_key,
        zone_or_output_id: zoneId,
      });
      return `Playing "${matches[0].title}".`;
    }
    case "volume": {
      const output = await resolveOutput(transport, target(0, "output"));
      const action = target(1, "volume action");
      const input = positional[2];
      if (action === "set") {
        if (input === undefined) throw new Error("volume set requires a value.");
        const value = numberOption(input, "Volume", undefined);
        return finish(call(transport, "change_volume", output, "absolute", value));
      }
      if (action === "up" || action === "down") {
        const magnitude = numberOption(input, "Volume step", 1);
        if (magnitude < 0) throw new Error("Volume step must not be negative.");
        const step = (action === "up" ? 1 : -1) * magnitude;
        const how = output.volume?.type === "incremental" ? "relative" : "relative_step";
        return finish(call(transport, "change_volume", output, how, step));
      }
      if (action === "relative" || action === "step") {
        if (input === undefined) throw new Error(`volume ${action} requires a value.`);
        const value = numberOption(input, "Volume change", undefined);
        return finish(call(transport, "change_volume", output, action === "step" ? "relative_step" : "relative", value));
      }
      throw new Error("volume action must be set, up, down, relative, or step.");
    }
    case "mute": {
      const output = await resolveOutput(transport, target(0, "output"));
      let how = positional[1] || "mute";
      if (how === "toggle") {
        if (typeof output.volume?.is_muted !== "boolean") {
          throw new Error("This output does not report its mute state; use mute or unmute explicitly.");
        }
        how = output.volume.is_muted ? "unmute" : "mute";
      }
      if (!["mute", "unmute"].includes(how)) throw new Error("mute expects mute, unmute, or toggle.");
      return finish(call(transport, "mute", output, how));
    }
    case "seek": {
      const zone = await resolveZoneOrOutput(transport, target(0, "zone or output"));
      const seconds = numberOption(positional[1], "Seek position", undefined);
      if (seconds === undefined) throw new Error("seek requires a position in seconds.");
      return finish(call(transport, "seek", zone, options.relative ? "relative" : "absolute", seconds));
    }
    case "settings": {
      const zone = await resolveZoneOrOutput(transport, target(0, "zone or output"));
      const settings = {};
      const shuffle = boolOption(options.shuffle, "shuffle");
      const autoRadio = boolOption(options["auto-radio"], "auto-radio");
      if (shuffle !== undefined) settings.shuffle = shuffle;
      if (autoRadio !== undefined) settings.auto_radio = autoRadio;
      if (options.loop !== undefined) {
        if (!["disabled", "loop", "loop_one", "next"].includes(options.loop)) {
          throw new Error("--loop must be disabled, loop, loop_one, or next.");
        }
        settings.loop = options.loop;
      }
      if (options.settings !== undefined) {
        const supplied = parseJsonOption(options.settings, "--settings");
        if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
          throw new Error("--settings must be a JSON object.");
        }
        Object.assign(settings, supplied);
      }
      if (Object.keys(settings).length === 0) throw new Error("Provide at least one setting to change.");
      return finish(call(transport, "change_settings", zone, settings));
    }
    case "standby":
    case "toggle-standby":
    case "switch": {
      const output = await resolveOutput(transport, target(0, "output"));
      const method = {
        standby: "standby",
        "toggle-standby": "toggle_standby",
        switch: "convenience_switch",
      }[command];
      const callOptions = options["control-key"] ? { control_key: options["control-key"] } : {};
      return finish(call(transport, method, output, callOptions));
    }
    case "transfer": {
      const from = await resolveZoneOrOutput(transport, target(0, "source zone"));
      const to = await resolveZoneOrOutput(transport, target(1, "destination zone"));
      return finish(call(transport, "transfer_zone", from, to));
    }
    case "group":
    case "ungroup": {
      if (positional.length === 0 || (command === "group" && positional.length < 2)) {
        throw new Error(command === "group"
          ? "group requires at least two outputs."
          : "ungroup requires at least one output.");
      }
      const outputs = await Promise.all(positional.map((value) => resolveOutput(transport, value)));
      const method = command === "group" ? "group_outputs" : "ungroup_outputs";
      return finish(call(transport, method, outputs));
    }
    case "play-from-here": {
      const zone = await resolveZoneOrOutput(transport, target(0, "zone or output"));
      const queueItemId = integerOption(target(1, "queue item ID"), "Queue item ID", undefined);
      return finish(call(transport, "play_from_here", zone, queueItemId));
    }
    case "browse": {
      const hierarchy = options.hierarchy || positional[0] || "browse";
      const browseOptions = { hierarchy };
      if (options["item-key"] !== undefined) browseOptions.item_key = options["item-key"];
      if (options.input !== undefined) browseOptions.input = options.input;
      if (options["pop-all"]) browseOptions.pop_all = true;
      if (options["pop-levels"] !== undefined) {
        browseOptions.pop_levels = integerOption(options["pop-levels"], "--pop-levels", undefined);
        if (browseOptions.pop_levels < 0) throw new Error("--pop-levels must be non-negative.");
      }
      if (options["refresh-list"]) browseOptions.refresh_list = true;
      if (options["zone-id"]) browseOptions.zone_or_output_id = options["zone-id"];
      if (options["session-key"] !== undefined) browseOptions.multi_session_key = options["session-key"];
      const displayOffset = integerOption(options["display-offset"], "--display-offset", undefined);
      if (displayOffset !== undefined) browseOptions.set_display_offset = displayOffset;
      const result = await call(browse, "browse", browseOptions);
      if (result?.action === "message") {
        return { action: result.action, message: result.message, is_error: result.is_error };
      }
      if (result?.action !== "list") return result;
      const loadOptions = { hierarchy, offset: integerOption(options.offset, "--offset", 0) };
      const count = integerOption(options.count, "--count", undefined);
      const level = integerOption(options.level, "--level", undefined);
      const loadDisplayOffset = integerOption(options["display-offset"], "--display-offset", undefined);
      if (options["session-key"] !== undefined) loadOptions.multi_session_key = options["session-key"];
      if (loadDisplayOffset !== undefined) loadOptions.set_display_offset = loadDisplayOffset;
      validateBrowseLoadOptions(loadOptions.offset, count, level, loadDisplayOffset);
      if (count !== undefined) loadOptions.count = count;
      if (level !== undefined) loadOptions.level = level;
      const loaded = await call(browse, "load", loadOptions);
      return { list: loaded.list || result.list, offset: loaded.offset, items: loaded.items };
    }
    case "browse-load": {
      const hierarchy = options.hierarchy || positional[0] || "browse";
      const loadOptions = { hierarchy, offset: integerOption(options.offset, "--offset", 0) };
      const count = integerOption(options.count, "--count", undefined);
      const level = integerOption(options.level, "--level", undefined);
      const displayOffset = integerOption(options["display-offset"], "--display-offset", undefined);
      if (options["session-key"] !== undefined) loadOptions.multi_session_key = options["session-key"];
      if (displayOffset !== undefined) loadOptions.set_display_offset = displayOffset;
      validateBrowseLoadOptions(loadOptions.offset, count, level, displayOffset);
      if (count !== undefined) loadOptions.count = count;
      if (level !== undefined) loadOptions.level = level;
      return call(browse, "load", loadOptions);
    }
    case "image": {
      const imageKey = target(0, "image key");
      if (!options.out) throw new Error("image requires --out <file>.");
      if (options.scale !== undefined && !["fit", "fill", "stretch"].includes(options.scale)) {
        throw new Error("--scale must be fit, fill, or stretch.");
      }
      if (options.format !== undefined && !["image/jpeg", "image/png"].includes(options.format)) {
        throw new Error("--format must be image/jpeg or image/png.");
      }
      const imageOptions = {};
      for (const key of ["scale", "width", "height", "format"]) {
        if (options[key] !== undefined) imageOptions[key] = key === "width" || key === "height"
          ? integerOption(options[key], `--${key}`, undefined)
          : options[key];
      }
      if (options.scale && (imageOptions.width === undefined || imageOptions.height === undefined)) {
        throw new Error("--scale requires both --width and --height.");
      }
      if ([imageOptions.width, imageOptions.height].some((value) => value !== undefined && value <= 0)) {
        throw new Error("--width and --height must be greater than zero.");
      }
      const result = await new Promise((resolve, reject) => {
        image.get_image(imageKey, imageOptions, (error, contentType, data) => {
          if (error) reject(new Error(`get_image failed: ${error}`));
          else resolve({ contentType, data });
        });
      });
      const outputPath = path.resolve(options.out);
      await fs.writeFile(outputPath, result.data);
      return { path: outputPath, content_type: result.contentType };
    }
    case "queue": {
      const zone = await resolveZoneOrOutput(transport, target(0, "zone or output"));
      const count = integerOption(options.count, "--count", 100);
      if (count <= 0) throw new Error("--count must be greater than zero.");
      return subscribeOnce((callback) => transport.subscribe_queue(zone, count, callback));
    }
    case "watch": {
      const kind = target(0, "subscription type");
      if (kind === "zones") {
        const subscription = transport.subscribe_zones((event, data) => {
          const value = { event, ...data };
          if (onEvent) onEvent(value);
          else print(value, options.json);
        });
        return onEvent
          ? { message: "Watching zones; press Ctrl-C to stop.", unsubscribe: () => subscription.unsubscribe() }
          : "Watching zones; press Ctrl-C to stop.";
      }
      if (kind === "outputs") {
        const subscription = transport.subscribe_outputs((event, data) => {
          const value = { event, ...data };
          if (onEvent) onEvent(value);
          else print(value, options.json);
        });
        return onEvent
          ? { message: "Watching outputs; press Ctrl-C to stop.", unsubscribe: () => subscription.unsubscribe() }
          : "Watching outputs; press Ctrl-C to stop.";
      }
      if (kind === "queue") {
        const zone = await resolveZoneOrOutput(transport, target(1, "zone or output"));
        const count = integerOption(options.count, "--count", 100);
        if (count <= 0) throw new Error("--count must be greater than zero.");
        const subscription = transport.subscribe_queue(zone, count, (event, data) => {
          const value = { event, ...data };
          if (onEvent) onEvent(value);
          else print(value, options.json);
        });
        return onEvent
          ? { message: "Watching queue; press Ctrl-C to stop.", unsubscribe: () => subscription.unsubscribe() }
          : "Watching queue; press Ctrl-C to stop.";
      }
      throw new Error("watch expects zones, outputs, or queue.");
    }
    default:
      throw new Error(`Unknown command "${command}". Run "rcli --help" to see available commands.`);
  }
}

function subscribeOnce(subscribe) {
  return new Promise((resolve, reject) => {
    let subscription;
    try {
      subscription = subscribe((event, data) => {
        if (event === "NetworkError" || event === "InvalidRequest") {
          reject(new Error(`Queue subscription failed: ${event}`));
          subscription?.unsubscribe();
          return;
        }
        if (event === "Subscribed" || event === "Changed") {
          resolve({ event, ...data });
          subscription?.unsubscribe();
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function executeCommand(core, args, onEvent) {
  const [command, ...rest] = args;
  if (!COMMANDS.has(command)) {
    throw new Error(`Unknown command "${command}". Run "rcli --help" to see available commands.`);
  }
  const { positional, options } = parseArgs(rest);
  return dispatch(core, command, positional, options, onEvent);
}

async function handleServerCommand(args) {
  const action = args[0] || "start";
  if (args.length > 1 || !["start", "status", "stop"].includes(action)) {
    throw new Error("Usage: rcli server [start|status|stop]");
  }

  if (action === "start") {
    await startServer(executeCommand);
    return;
  }
  if (action === "stop") {
    await stopServer();
    process.stdout.write("Roon CLI server stopping.\n");
    return;
  }

  const status = await serverStatus();
  if (!status.running) {
    process.stdout.write("Roon CLI server is not running.\n");
    return;
  }
  process.stdout.write(status.connected
    ? `Roon CLI server is running on 127.0.0.1:${status.port}, connected to "${status.core.name}".\n`
    : `Roon CLI server is running on 127.0.0.1:${status.port}, waiting for a Roon Core.\n`);
}

async function main(args = process.argv.slice(2)) {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }

  const [command, ...rest] = args;
  if (command === "server") {
    await handleServerCommand(rest);
    return;
  }
  if (!COMMANDS.has(command)) {
    throw new Error(`Unknown command "${command}". Run "rcli --help" to see available commands.`);
  }
  const { options } = parseArgs(rest);
  const timeoutMs = numberOption(options.timeout, "--timeout", 30000);
  if (timeoutMs <= 0) throw new Error("--timeout must be greater than zero.");
  const result = await requestServer(args, {
    timeoutMs,
    onEvent: (value) => {
      if (value.message) process.stdout.write(`${value.message}\n`);
      else if (value.event) print(value.event, options.json);
    },
  });
  if (command !== "watch") print(result, options.json);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`rcli: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseArgs,
  boolOption,
  numberOption,
  integerOption,
  dispatch,
  executeCommand,
};
