"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startServer } = require("../src/local-server");

test("keeps one Core connection open while commands and watches use localhost API", async (t) => {
  const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "roon-cli-test-")), "config.json");
  t.after(() => fs.rmSync(path.dirname(configPath), { recursive: true, force: true }));

  const core = { core_id: "core-1", display_name: "Test Core" };
  const receivedCores = [];
  let unsubscribeCount = 0;
  const service = await startServer(async (receivedCore, args, onEvent) => {
    receivedCores.push(receivedCore);
    if (args[0] === "watch") {
      onEvent({ event: "Subscribed", zones: [] });
      return { message: "Watching zones", unsubscribe: () => { unsubscribeCount += 1; } };
    }
    return { connectedCore: receivedCore.core_id, command: args[0] };
  }, {
    configPath,
    portOverride: 0,
    createExtension(onPaired) {
      return {
        start_discovery() {
          onPaired(core);
        },
        stop_discovery() {},
        disconnect_all() {},
      };
    },
    log() {},
  });
  t.after(() => service.stop());

  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const url = `http://127.0.0.1:${service.port}`;
  const headers = {
    authorization: `Bearer ${config.serverToken}`,
    "content-type": "application/json",
  };

  const unauthorized = await fetch(`${url}/v1/status`);
  assert.equal(unauthorized.status, 401);

  const status = await fetch(`${url}/v1/status`, { headers });
  assert.deepEqual(await status.json(), {
    running: true,
    connected: true,
    core: { id: "core-1", name: "Test Core" },
    port: service.port,
  });

  for (const command of ["zones", "outputs"]) {
    const response = await fetch(`${url}/v1/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ args: [command] }),
    });
    assert.deepEqual(await response.json(), {
      result: { connectedCore: "core-1", command },
    });
  }
  assert.equal(receivedCores.length, 2);
  assert.ok(receivedCores.every((receivedCore) => receivedCore === core));

  const watch = await fetch(`${url}/v1/command`, {
    method: "POST",
    headers,
    body: JSON.stringify({ args: ["watch", "zones"] }),
  });
  const reader = watch.body.getReader();
  const firstChunk = await reader.read();
  const initialLines = new TextDecoder().decode(firstChunk.value).trim().split("\n").map(JSON.parse);
  assert.ok(initialLines.some((line) => line.event?.event === "Subscribed"));
  assert.ok(initialLines.some((line) => line.message === "Watching zones"));

  await service.stop();
  const finalChunk = await reader.read();
  assert.equal(finalChunk.done, true);
  assert.equal(unsubscribeCount, 1);
});
