"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { createRoonExtension, getConfigPath, readState, updateState } = require("./roon");

const DEFAULT_PORT = 48321;
const MAX_REQUEST_SIZE = 1024 * 1024;

function getServerConfig(configPath = getConfigPath()) {
  const config = readState(configPath);
  const port = Number(process.env.ROON_CLI_PORT || config.serverPort || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ROON_CLI_PORT must be an integer between 1 and 65535.");
  }
  return {
    token: config.serverToken,
    port,
  };
}

function ensureServerToken(configPath = getConfigPath()) {
  const config = readState(configPath);
  const serverConfig = getServerConfig(configPath);
  const token = config.serverToken || crypto.randomBytes(32).toString("hex");
  updateState(configPath, (current) => {
    current.serverToken = token;
    current.serverPort = serverConfig.port;
  });
  return token;
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_SIZE) {
        reject(Object.assign(new Error("Request body exceeds 1 MiB."), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function isAuthorized(request, token) {
  const authorization = request.headers.authorization || "";
  const match = authorization.match(/^Bearer ([0-9a-f]{64})$/);
  if (!match) return false;
  const supplied = Buffer.from(match[1], "hex");
  const expected = Buffer.from(token, "hex");
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function isWatchCommand(args) {
  return args[0] === "watch";
}

async function startServer(executeCommand, {
  log = console.log,
  configPath = getConfigPath(),
  createExtension = createRoonExtension,
  portOverride,
} = {}) {
  const token = ensureServerToken(configPath);
  const { port: configuredPort } = getServerConfig(configPath);
  let port = portOverride ?? configuredPort;
  let core = null;
  let closing = false;
  const coreWaiters = new Set();
  const activeWatches = new Set();
  let roon;

  const waitForCore = (timeoutMs) => {
    if (core) return Promise.resolve(core);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      const timer = setTimeout(() => {
        coreWaiters.delete(waiter);
        reject(new Error(
          `No authorized Roon Core was found within ${timeoutMs} ms. Check that Roon is running and enable Roon CLI in Roon's extension settings.`,
        ));
      }, timeoutMs);
      waiter.resolve = (value) => {
        clearTimeout(timer);
        coreWaiters.delete(waiter);
        resolve(value);
      };
      waiter.reject = (error) => {
        clearTimeout(timer);
        coreWaiters.delete(waiter);
        reject(error);
      };
      coreWaiters.add(waiter);
    });
  };

  const server = http.createServer(async (request, response) => {
    if (!isAuthorized(request, token)) {
      sendJson(response, 401, { error: "Unauthorized." });
      return;
    }

    if (request.method === "GET" && request.url === "/v1/status") {
      sendJson(response, 200, {
        running: true,
        connected: Boolean(core),
        core: core ? { id: core.core_id, name: core.display_name } : null,
        port,
      });
      return;
    }

    if (request.method === "POST" && request.url === "/v1/stop") {
      sendJson(response, 200, { stopped: true });
      setImmediate(() => void stop());
      return;
    }

    if (request.method !== "POST" || request.url !== "/v1/command") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    let payload;
    try {
      payload = await readJson(request);
      if (!payload || !Array.isArray(payload.args) || !payload.args.every((arg) => typeof arg === "string")) {
        sendJson(response, 400, { error: "Expected an args array of strings." });
        return;
      }
    } catch (error) {
      sendJson(response, error.status || 400, { error: error.message });
      return;
    }

    const isWatch = isWatchCommand(payload.args);
    let unsubscribe;
    if (isWatch) {
      response.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      response.flushHeaders();
    }

    try {
      const commandTimeout = Number(payload.timeout) || 30000;
      const activeCore = await waitForCore(commandTimeout);
      const result = await executeCommand(activeCore, payload.args, (event) => {
        if (!response.destroyed && isWatch) response.write(`${JSON.stringify({ event })}\n`);
      });

      if (isWatch && result && typeof result.unsubscribe === "function") {
        unsubscribe = result.unsubscribe;
        let closePromise;
        const closeWatch = () => {
          if (closePromise) return closePromise;
          activeWatches.delete(closeWatch);
          unsubscribe?.();
          closePromise = new Promise((resolve) => {
            if (response.destroyed) resolve();
            else response.end(resolve);
          });
          return closePromise;
        };
        activeWatches.add(closeWatch);
        response.on("close", closeWatch);
        if (response.destroyed) closeWatch();
        response.write(`${JSON.stringify({ message: result.message })}\n`);
        return;
      }

      if (isWatch) sendNdjson(response, { result });
      else sendJson(response, 200, { result });
    } catch (error) {
      if (isWatch) sendNdjson(response, { error: error.message });
      else sendJson(response, 500, { error: error.message });
    }
  });

  const stop = async () => {
    if (closing) return;
    closing = true;
    await Promise.all([...activeWatches].map((closeWatch) => closeWatch()));
    for (const waiter of coreWaiters) waiter.reject(new Error("Roon CLI server is stopping."));
    roon?.stop_discovery();
    roon?.disconnect_all();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections?.();
    await closed;
    log("Roon CLI server stopped.");
  };

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  try {
    roon = createExtension(
      (pairedCore) => {
        core = pairedCore;
        for (const waiter of coreWaiters) waiter.resolve(pairedCore);
        log(`Connected to Roon Core "${pairedCore.display_name}".`);
      },
      (unpairedCore) => {
        if (core?.core_id === unpairedCore.core_id) core = null;
        log(`Disconnected from Roon Core "${unpairedCore.display_name}".`);
      },
    );
    roon.start_discovery();
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
  const actualPort = server.address().port;
  port = actualPort;
  updateState(configPath, (config) => {
    config.serverPort = actualPort;
  });

  const onSignal = () => void stop();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  log(`Roon CLI server listening on 127.0.0.1:${actualPort}.`);
  log("Keep this process running; rcli commands will reuse its Roon connection.");

  return {
    port: actualPort,
    stop: async () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await stop();
    },
  };
}

function sendNdjson(response, value) {
  if (response.destroyed) return;
  response.write(`${JSON.stringify(value)}\n`);
  response.end();
}

module.exports = { startServer, getServerConfig, DEFAULT_PORT };
