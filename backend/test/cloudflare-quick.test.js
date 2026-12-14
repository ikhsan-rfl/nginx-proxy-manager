import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { quickConnectorHealth, quickRunning, startQuickWorker, stopQuickWorker } from "../lib/cloudflare-quick.js";

test("a Quick link needs a registered connection and stops with its supervised process", async (t) => {
	const dir = await fs.mkdtemp(join(tmpdir(), "npm-tunnel-fixture-"));
	const executable = join(dir, "cloudflared-fixture");
	const id = randomUUID();
	t.after(async () => {
		await stopQuickWorker(id);
		await fs.rm(dir, { force: true, recursive: true });
	});
	await fs.writeFile(
		executable,
		`#!/usr/bin/env node
if (!process.argv.includes('--http-host-header') || !process.argv.includes('npm-${id}.invalid')) process.exit(1);
console.log('INF | https://unit-test.trycloudflare.com |');
setTimeout(() => console.log('INF Registered tunnel connection connIndex=0'), 60);
setInterval(() => {}, 1000);
`,
		{ mode: 0o700 },
	);
	const start = Date.now();
	const result = await startQuickWorker(executable, id, 15, () => {});
	assert.equal(result.hostname, "unit-test.trycloudflare.com");
	assert(Date.parse(result.expires_on) - start >= 15 * 60_000);
	assert.equal(quickRunning(id), true);
	await stopQuickWorker(id);
	assert.equal(quickRunning(id), false);
});

test("observes a Quick connector's local metrics without restarting it when readiness is lost", async (t) => {
	const dir = await fs.mkdtemp(join(tmpdir(), "npm-quick-metrics-fixture-"));
	const executable = join(dir, "cloudflared-fixture");
	const offline = join(dir, "offline");
	const id = randomUUID();
	t.after(async () => {
		await stopQuickWorker(id);
		await fs.rm(dir, { force: true, recursive: true });
	});
	await fs.writeFile(
		executable,
		`#!${process.execPath}
const http = require('node:http');
const fs = require('node:fs');
const server = http.createServer((req, res) => {
  if (req.url === '/ready') {
    res.writeHead(fs.existsSync(${JSON.stringify(offline)}) ? 503 : 200).end('{"readyConnections":1}');
    return;
  }
  res.end('cloudflared_tunnel_server_locations{connection_id="0",edge_location="SIN"} 1\\ncloudflared_tunnel_total_requests 42\\ncloudflared_tunnel_request_errors 0\\n');
});
server.listen(0, '127.0.0.1', () => {
  console.log('Starting metrics server on 127.0.0.1:' + server.address().port + '/metrics');
  console.log('INF | https://metrics-test.trycloudflare.com |');
  console.log('INF Registered tunnel connection connIndex=0');
});
`,
		{ mode: 0o700 },
	);
	let exits = 0;
	const publication = await startQuickWorker(executable, id, 15, () => exits++);
	assert.deepEqual(Object.keys(publication), ["hostname", "expires_on"]);
	const waitForStatus = async (status) => {
		const end = Date.now() + 10_000;
		while (Date.now() < end) {
			const snapshot = quickConnectorHealth(id);
			if (snapshot?.status === status) return snapshot;
			await delay(30);
		}
		assert.fail(`Quick connector did not report ${status}`);
	};
	assert.deepEqual(await waitForStatus("connected"), {
		status: "connected",
		metrics: { edge_locations: ["SIN"], active_connections: 1, total_requests: 42, request_errors: 0 },
	});
	await fs.writeFile(offline, "");
	assert.deepEqual(await waitForStatus("offline"), { status: "offline", metrics: null });
	assert.equal(exits, 0);
	assert.equal(quickRunning(id), true);
	await stopQuickWorker(id);
	assert.equal(exits, 1);
	assert.equal(quickConnectorHealth(id), null);
});
