import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { isWebhookCounter } from "./webhook-counter.mjs";

const read = (name) => readFileSync(new URL("../../" + name, import.meta.url), "utf8");
const compose = read("docker-compose.yml");
const producer = read("packages/core/src/webhooks/delivery-counters.ts");
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 90_000 }).trim();

test("the scanner reads a bounded, expiring hash produced by the app", async () => {
  const images = [...compose.matchAll(/^ +image: (redis:[0-9.]+-alpine@sha256:[0-9a-f]{64})$/gm)];
  assert.equal(images.length, 1);
  const fields = [...producer.split("] as const;")[0].matchAll(/^\s*"([a-zA-Z]+)",$/gm)].map(m => m[1]);
  assert.equal(fields.length, 7);
  const script = producer.match(/"(redis\.call\('HINCRBY'.+?)"/)?.[1];
  assert.ok(script);
  const id = docker("run", "-d", "--rm", "--network", "none", images[0][1],
    "redis-server", "--save", "", "--appendonly", "no");
  assert.match(id, /^[0-9a-f]{64}$/);
  try {
    const cli = (...args) => JSON.parse(docker("exec", id, "redis-cli", "--json", ...args.map(String)));
    for (let i = 0; i < 30; i++) {
      try { if (cli("PING") === "PONG") break; } catch { /* starting */ }
      await wait(100);
    }
    const hour = Math.floor(Number(cli("TIME")[0]) / 3600);
    const key = `bitovp:webhook-outcomes:v1:${randomUUID()}:${hour}`;
    const check = () => isWebhookCounter({ call(command, ...args) {
      assert.equal(command, "EVAL_RO");
      return cli(command, ...args);
    } }, key);
    assert.equal(await check(), false);
    for (const field of fields) assert.equal(cli("EVAL", script, 1, key, field), 1);
    const snapshot = cli("HGETALL", key);
    const deadline = cli("PEXPIRETIME", key);
    assert.ok(deadline > 0);
    assert.equal(await check(), true);
    assert.deepEqual(cli("HGETALL", key), snapshot);
    assert.equal(cli("PEXPIRETIME", key), deadline);
    cli("HDEL", key, ...fields.slice(1));
    assert.equal(await check(), true);
    cli("HSET", key, "owner", "1");
    assert.equal(await check(), false);
    cli("HDEL", key, "owner");
    for (const value of ["0", "-1", "1.1", "9223372036854775808", "1".repeat(200)]) {
      cli("HSET", key, fields[0], value);
      assert.equal(await check(), false);
    }
    cli("HSET", key, fields[0], "1");
    cli("PEXPIRE", key, 8_000_000);
    assert.equal(await check(), false);
    cli("PERSIST", key);
    assert.equal(await check(), false);
    cli("SET", key, "1", "EX", 60);
    assert.equal(await check(), false);
  } finally {
    docker("rm", "--force", "--volumes", id);
  }
});
