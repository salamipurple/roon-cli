"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseArgs, boolOption, numberOption, integerOption, dispatch } = require("../src/cli");

test("parses positional arguments, flags, and equals-form options", () => {
  assert.deepEqual(parseArgs([
    "Living Room",
    "--json",
    "--count", "25",
    "--input=Blue Note",
  ]), {
    positional: ["Living Room"],
    options: { json: true, count: "25", input: "Blue Note" },
  });
});

test("requires values for non-boolean options", () => {
  assert.throws(() => parseArgs(["--count"]), /requires a value/);
});

test("validates boolean and numeric option values", () => {
  assert.equal(boolOption("false", "shuffle"), false);
  assert.throws(() => boolOption("yes", "shuffle"), /true or false/);
  assert.equal(numberOption("2.5", "Volume", 1), 2.5);
  assert.throws(() => numberOption("nope", "Volume", 1), /must be a number/);
  assert.throws(() => integerOption("2.5", "Count", 1), /must be an integer/);
});

test("volume commands resolve outputs and use relative increments", async () => {
  const calls = [];
  const core = {
    services: {
      RoonApiTransport: {
        get_outputs(callback) {
          callback(false, { outputs: [{
            output_id: "output-1",
            display_name: "Desk",
            volume: { type: "incremental" },
          }] });
        },
        change_volume(output, how, value, callback) {
          calls.push({ output, how, value });
          callback(false);
        },
      },
    },
  };

  assert.equal(await dispatch(core, "volume", ["Desk", "up"], {}), "OK");
  assert.deepEqual(calls, [{
    output: { output_id: "output-1", display_name: "Desk", volume: { type: "incremental" } },
    how: "relative",
    value: 1,
  }]);
});

test("browse commands load the selected hierarchy after browsing", async () => {
  const calls = [];
  const core = {
    services: {
      RoonApiBrowse: {
        browse(options, callback) {
          calls.push(["browse", options]);
          callback(false, { action: "list", list: { title: "Albums" } });
        },
        load(options, callback) {
          calls.push(["load", options]);
          callback(false, {
            list: { title: "Albums" },
            offset: 0,
            items: [{ title: "Kind of Blue", item_key: "album-1" }],
          });
        },
      },
    },
  };

  const result = await dispatch(core, "browse", ["albums"], {
    "pop-all": true,
    "pop-levels": "2",
    "refresh-list": true,
    "session-key": "session-1",
    "zone-id": "zone-1",
    "display-offset": "5",
    offset: "10",
    count: "20",
    level: "1",
  });
  assert.deepEqual(calls, [
    ["browse", {
      hierarchy: "albums",
      pop_all: true,
      pop_levels: 2,
      refresh_list: true,
      multi_session_key: "session-1",
      zone_or_output_id: "zone-1",
      set_display_offset: 5,
    }],
    ["load", {
      hierarchy: "albums",
      offset: 10,
      multi_session_key: "session-1",
      set_display_offset: 5,
      count: 20,
      level: 1,
    }],
  ]);
  assert.equal(result.items[0].item_key, "album-1");
});

test("play-album searches, selects, and plays an album by name", async () => {
  const calls = [];
  const core = {
    services: {
      RoonApiTransport: {
        get_zones(callback) {
          callback(false, { zones: [{ zone_id: "zone-1", display_name: "Living Room" }] });
        },
        get_outputs(callback) {
          callback(false, { outputs: [] });
        },
      },
      RoonApiBrowse: {
        browse(options, callback) {
          calls.push(["browse", options]);
          callback(false, { action: "list" });
        },
        load(options, callback) {
          calls.push(["load", options]);
          if (options.count === 200 && calls.filter((call) => call[0] === "load").length === 1) {
            callback(false, {
              items: [{ title: "Kind of Blue", subtitle: "Miles Davis", item_key: "album-1" }],
            });
            return;
          }
          callback(false, {
            items: [{ title: "Play Now", item_key: "play-1", hint: "action" }],
          });
        },
      },
    },
  };

  const result = await dispatch(core, "play-album", ["Living Room", "Kind", "of", "Blue"], {});
  assert.equal(result, 'Playing "Kind of Blue".');
  assert.deepEqual(calls, [
    ["browse", {
      hierarchy: "search",
      input: "Kind of Blue",
      pop_all: true,
      zone_or_output_id: "zone-1",
    }],
    ["load", { hierarchy: "search", offset: 0, count: 200 }],
    ["browse", {
      hierarchy: "search",
      item_key: "album-1",
      zone_or_output_id: "zone-1",
    }],
    ["load", { hierarchy: "search", offset: 0, count: 200 }],
    ["browse", {
      hierarchy: "search",
      item_key: "play-1",
      zone_or_output_id: "zone-1",
    }],
  ]);
});

test("play-album recognizes an action supplied with the browse result", async () => {
  let loadCount = 0;
  const core = {
    services: {
      RoonApiTransport: {
        get_zones(callback) {
          callback(false, { zones: [{ zone_id: "zone-1", display_name: "Living Room" }] });
        },
        get_outputs(callback) {
          callback(false, { outputs: [] });
        },
      },
      RoonApiBrowse: {
        browse(options, callback) {
          if (options.input) {
            callback(false, { action: "list" });
          } else if (options.item_key === "album-1") {
            callback(false, { action: "list", list: { items: [{ title: "Play Album", item_key: "play-1", hint: "action" }] } });
          } else {
            callback(false, { action: "list" });
          }
        },
        load(options, callback) {
          loadCount += 1;
          if (loadCount === 1) {
            callback(false, { items: [{ title: "Stardust", item_key: "album-1" }] });
          } else {
            callback(false, { items: [] });
          }
        },
      },
    },
  };

  assert.equal(await dispatch(core, "play-album", ["Living Room", "Stardust"], {}), 'Playing "Stardust".');
});

test("browse-load directly exposes the API load request", async () => {
  let actualOptions;
  const core = {
    services: {
      RoonApiBrowse: {
        load(options, callback) {
          actualOptions = options;
          callback(false, { offset: 5, items: [] });
        },
      },
    },
  };

  await dispatch(core, "browse-load", ["playlists"], { offset: "5", count: "10" });
  assert.deepEqual(actualOptions, { hierarchy: "playlists", offset: 5, count: 10 });
});
