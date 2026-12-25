"use strict";

const { getConfigPath, readState } = require("./roon");
const { DEFAULT_PORT } = require("./local-server");

function getClientConfig() {
  const config = readState(getConfigPath());
  return {
    token: config.serverToken,
    port: Number(process.env.ROON_CLI_PORT || config.serverPort || DEFAULT_PORT),
  };
}

async function requestServer(args, { onEvent, timeoutMs = 30000 } = {}) {
  const { token, port } = getClientConfig();
  if (!token) throw new Error("Roon CLI server is not configured. Start it with 'rcli server start'.");

  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/v1/command`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ args, timeout: timeoutMs }),
      signal: args[0] === "watch" ? undefined : AbortSignal.timeout(timeoutMs + 5000),
    });
  } catch (error) {
    if (error.name === "TimeoutError") throw new Error("Timed out waiting for the Roon CLI server.");
    throw new Error(`Could not connect to the Roon CLI server on 127.0.0.1:${port}. Start it with 'rcli server start'.`);
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || `Roon CLI server returned HTTP ${response.status}.`);
  }

  if (response.headers.get("content-type")?.includes("application/x-ndjson")) {
    return consumeEvents(response, onEvent);
  }

  const payload = await response.json();
  if (payload.error) throw new Error(payload.error);
  return payload.result;
}

async function consumeEvents(response, onEvent = () => {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let resultMessage;

  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = pending.split("\n");
      pending = lines.pop() || "";

      for (const line of lines) {
        if (!line) continue;
        const payload = JSON.parse(line);
        if (payload.error) throw new Error(payload.error);
        if (payload.message) resultMessage = payload.message;
        if (payload.event) onEvent(payload.event);
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  return resultMessage;
}

async function serverStatus() {
  const { token, port } = getClientConfig();
  if (!token) return { running: false };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return { running: false };
    return await response.json();
  } catch {
    return { running: false };
  }
}

async function stopServer() {
  const { token, port } = getClientConfig();
  if (!token) throw new Error("Roon CLI server is not configured or running.");
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/v1/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    throw new Error("Could not connect to the Roon CLI server; it may already be stopped.");
  }
  if (!response.ok) throw new Error(`Roon CLI server returned HTTP ${response.status}.`);
}

module.exports = { requestServer, serverStatus, stopServer };
