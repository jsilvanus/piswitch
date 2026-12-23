import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { MockAdapter } from "../src/adapters/mock-adapter.js";
import { loadConfig } from "../src/config.js";
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from "../src/access.js";

const KEYS = {
  PISWITCH_KEY_VIEW: "key-view",
  PISWITCH_KEY_CONTENT_CREATION: "key-content",
  PISWITCH_KEY_OPERATE: "key-operate",
  PISWITCH_KEY_SETUP: "key-setup",
  PISWITCH_KEY_ADMIN: "key-admin",
};

// The test client comes from 127.0.0.1 (loopback is exempt), so the allow-list names another address.
function appFor(mode: "off" | "log" | "on", extra: Record<string, string> = {}) {
  const config = loadConfig({
    PISWITCH_BACKEND: "mock",
    PISWITCH_AUTH_ALLOWED_HOSTS: "10.255.255.1",
    PISWITCH_API_KEY: "legacy-key",
    PISWITCH_ACCESS_ENFORCE: mode,
    ...KEYS,
    ...extra,
  });
  return buildApp(config, new MockAdapter()).app;
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

test("access: flag, keys, classes", () => {
  assert.equal(readEnforceMode({}, "PISWITCH"), "off");
  const keys = readAccessKeys(KEYS, "PISWITCH");
  assert.equal(levelFromAuthorization("Bearer key-operate", keys), "operate");
  assert.equal(routeLevel("PUT", "/api/v1/video-mixer/program"), "operate");
  assert.equal(routeLevel("POST", "/api/v1/atem/cut"), "operate");
  assert.equal(routeLevel("PUT", "/api/v1/video-mixer/routing"), "setup");
  assert.equal(routeLevel("PUT", "/api/v1/atem/media/stills/:slot"), "content-creation");
  assert.equal(routeLevel("GET", "/api/v1/video-mixer"), "view");
  assert.equal(routeLevel("PATCH", "/api/v1/unlisted"), "admin");
  assert.equal(decide("PUT", "/api/v1/video-mixer/program", "Bearer key-view", keys).status, 403);
  assert.equal(decide("PUT", "/api/v1/video-mixer/program", undefined, keys).status, 401);
});

test("access off: legacy key behaves as before", async (t) => {
  const app = appFor("off");
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/v1/video-mixer" })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut", headers: auth("legacy-key") })).statusCode, 200);
});

test("access log: refused requests are still served", async (t) => {
  const app = appFor("log");
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut", headers: auth("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut" })).statusCode, 200);
});

test("access on: levels enforced, legacy key ignored, health open", async (t) => {
  const app = appFor("on");
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/v1/video-mixer" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/v1/video-mixer", headers: auth("legacy-key") })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/v1/video-mixer", headers: auth("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut", headers: auth("key-view") })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut", headers: auth("key-operate") })).statusCode, 200);
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/video-mixer/routing", headers: auth("key-operate"), payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/video-mixer/routing", headers: auth("key-setup"), payload: {} })).statusCode !== 403, true);
});

test("access on: allow-listed hosts stay exempt", async (t) => {
  const app = appFor("on", { PISWITCH_AUTH_ALLOWED_HOSTS: "127.0.0.1" });
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/video-mixer/cut" })).statusCode, 200);
});
