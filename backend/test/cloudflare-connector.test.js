import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createConnectorSupervisor } from "../lib/cloudflare-connector.js";

const token = "test_connector_token";

async function waitFor(read) {
	const end = Date.now() + 10_000;
	while (Date.now() < end) {
		const result = await read();
		if (result) return result;
		await delay(30);
	}
	assert.fail("Timed out waiting for the connector fixture");
}

async function fixture(t, { startupTimeout = 3_000, watchdogTimeout } = {}) {
	const supervisor = createConnectorSupervisor({ startupTimeout, retryDelay: 25, watchdogTimeout });
	const root = await fs.mkdtemp(join(tmpdir(), "npm-connector-fixture-"));
	const executable = join(root, "cloudflared");
	const readyFile = join(root, "ready");
	const hungFile = join(root, "hung");
	const launches = join(root, "launches");
	const records = async () =>
		(await fs.readFile(launches, "utf8").catch(() => ""))
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	t.after(async () => {
		await supervisor.stopAll();
		await fs.rm(root, { force: true, recursive: true });
	});
	await fs.writeFile(
		executable,
		`#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const file = args[args.indexOf('--token-file') + 1];
const token = fs.readFileSync(file, 'utf8');
fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({
  pid: process.pid,
  mode: fs.statSync(file).mode & 0o777,
  privateHome: fs.statSync(process.env.HOME).mode & 0o777,
  credentialOnCommandLine: args.includes(token),
  credentialInEnvironment: Object.values(process.env).includes(token),
  correctToken: token === ${JSON.stringify(token)},
  protocol: args[args.indexOf('--protocol') + 1],
  metricsBind: args[args.indexOf('--metrics') + 1],
  noAutoupdate: args.includes('--no-autoupdate'),
  file,
}) + '\\n');
const server = http.createServer((req, res) => {
  if (req.url === '/metrics') {
    const data = [
      'cloudflared_tunnel_server_locations{connection_id="0",edge_location="sin"} 1',
      'cloudflared_tunnel_server_locations{connection_id="0",edge_location="OLD"} 0',
      'cloudflared_tunnel_server_locations{connection_id="1",edge_location="SIN"} 1',
      'cloudflared_tunnel_server_locations{connection_id="3",edge_location="bad.example"} 1',
      'cloudflared_tunnel_total_requests 1.7e3',
      'cloudflared_tunnel_request_errors 0',
      'unrelated_sensitive_metric{value="ignored"} 1'
    ];
    res.writeHead(200).end(data.join('\\n'));
    return;
  }
  if (req.url === '/ready' && fs.existsSync(${JSON.stringify(hungFile)})) return;
  if (req.url === '/ready' && fs.existsSync(${JSON.stringify(readyFile)})) {
    res.writeHead(200).end(JSON.stringify({readyConnections: 2, connectorId: 'not-returned'}));
    return;
  }
  res.writeHead(503).end();
});
server.listen(0, '127.0.0.1', () => console.error('Starting metrics server on 127.0.0.1:' + server.address().port + '/metrics'));
`,
		{ mode: 0o700 },
	);
	return { supervisor, executable, readyFile, hungFile, records };
}

test("coalesces connector starts, checks readiness, and keeps the token off argv and env", async (t) => {
	const { supervisor, executable, readyFile, records } = await fixture(t);
	const starting = Promise.all([supervisor.start(executable, 1, token), supervisor.start(executable, 1, token)]);
	const [child] = await waitFor(async () => ((await records()).length ? records() : false));
	assert.equal(supervisor.status(1), "connecting");
	assert.deepEqual(supervisor.snapshot(1).recovery, {
		connected_since: null,
		last_interruption: null,
		watchdog_restarts: 0,
	});
	assert(child.correctToken);
	assert.equal(child.mode, 0o600);
	assert.equal(child.privateHome, 0o700);
	assert(!child.credentialOnCommandLine);
	assert(!child.credentialInEnvironment);
	assert.equal(child.protocol, "auto");
	assert.equal(child.metricsBind, "127.0.0.1:0");
	assert(child.noAutoupdate);
	await fs.writeFile(readyFile, "");
	await starting;
	assert.equal(supervisor.status(1), "connected");
	assert.equal((await records()).length, 1);
	await fs.rm(readyFile);
	await waitFor(() => supervisor.status(1) === "offline");
	await supervisor.stop(1);
	await assert.rejects(fs.access(child.file), { code: "ENOENT" });
});

test("failed initial registration stops the worker; invalid inputs cannot launch it", async (t) => {
	const { supervisor, executable, records } = await fixture(t, { startupTimeout: 700 });
	await assert.rejects(supervisor.start("cloudflared", 1, token), /could not connect/);
	await assert.rejects(supervisor.start(executable, 1, "token\nunsafe"), /could not connect/);
	assert.equal((await records()).length, 0);
	await assert.rejects(supervisor.start(executable, 1, token), /could not connect/);
	assert.equal(supervisor.status(1), "offline");
	const [child] = await records();
	if (child) await assert.rejects(fs.access(child.file), { code: "ENOENT" });
});

test("restores a desired connector after exit without starting duplicates", async (t) => {
	const { supervisor, executable, readyFile, records } = await fixture(t);
	await fs.writeFile(readyFile, "");
	await supervisor.restore(executable, 1, token);
	await waitFor(() => supervisor.status(1) === "connected");
	const [first] = await records();
	process.kill(first.pid, "SIGTERM");
	const second = await waitFor(async () => (await records())[1]);
	assert.notEqual(second.pid, first.pid);
	await waitFor(() => supervisor.status(1) === "connected");
	const { recovery } = supervisor.snapshot(1);
	assert.equal(recovery.watchdog_restarts, 0);
	assert.equal(recovery.last_interruption.recovered_at, recovery.connected_since);
	assert(recovery.last_interruption.duration_ms >= 0);
	await supervisor.stopAll();
	assert.equal(supervisor.status(1), "offline");
	await assert.rejects(fs.access(second.file), { code: "ENOENT" });
});

test("publishes only current edge codes and allowlisted local counters", async (t) => {
	const { supervisor, executable, readyFile } = await fixture(t);
	await fs.writeFile(readyFile, "");
	await supervisor.start(executable, 3, token);
	const connectedSince = supervisor.snapshot(3).recovery.connected_since;
	assert(Number.isFinite(Date.parse(connectedSince)));
	await waitFor(() => supervisor.health()[0]?.metrics?.total_requests === 1_700);
	assert.deepEqual(supervisor.health(), [
		{
			connection_id: 3,
			status: "connected",
			metrics: { edge_locations: ["SIN"], active_connections: 2, total_requests: 1_700, request_errors: 0 },
			recovery: { connected_since: connectedSince, last_interruption: null, watchdog_restarts: 0 },
		},
	]);
	await fs.rm(readyFile);
	await waitFor(() => supervisor.status(3) === "offline");
	assert.deepEqual(supervisor.health(), [
		{
			connection_id: 3,
			status: "offline",
			metrics: null,
			recovery: { connected_since: null, last_interruption: null, watchdog_restarts: 0 },
		},
	]);
});

test("recycles a live but disconnected connector after the grace period, not after a brief outage", async (t) => {
	const { supervisor, executable, readyFile, hungFile, records } = await fixture(t, { watchdogTimeout: 7_000 });
	await fs.writeFile(readyFile, "");
	await supervisor.start(executable, 1, token);
	const [first] = await records();
	const initiallyConnected = supervisor.snapshot(1).recovery.connected_since;

	await fs.rm(readyFile);
	await waitFor(() => supervisor.status(1) === "offline");
	await fs.writeFile(readyFile, "");
	await waitFor(() => supervisor.status(1) === "connected");
	assert.equal((await records()).length, 1);
	const afterReconnect = supervisor.snapshot(1).recovery;
	assert.notEqual(afterReconnect.connected_since, initiallyConnected);
	assert.equal(afterReconnect.last_interruption.recovered_at, afterReconnect.connected_since);
	assert(afterReconnect.last_interruption.duration_ms > 0);
	assert.equal(afterReconnect.watchdog_restarts, 0);

	// A live process that stops answering readiness should also be recycled.
	await fs.writeFile(hungFile, "");
	await waitFor(() => supervisor.status(1) === "offline");
	assert.equal((await records()).length, 1);
	const next = await waitFor(async () => (await records())[1]);
	assert.notEqual(next.pid, first.pid);
	assert.throws(() => process.kill(first.pid, 0), { code: "ESRCH" });
	await fs.rm(hungFile);
	await waitFor(() => supervisor.status(1) === "connected");
	const afterWatchdog = supervisor.snapshot(1).recovery;
	assert.equal(afterWatchdog.watchdog_restarts, 1);
	assert.equal(afterWatchdog.last_interruption.recovered_at, afterWatchdog.connected_since);
	assert.notEqual(afterWatchdog.connected_since, afterReconnect.connected_since);
	assert(afterWatchdog.last_interruption.duration_ms >= 1_000);
	assert.deepEqual(supervisor.health()[0].recovery, afterWatchdog);
	await supervisor.stop(1);
	assert.deepEqual(supervisor.health(), []);
	assert.equal(supervisor.snapshot(1).recovery, undefined);
	await delay(80);
	assert.equal((await records()).length, 2);
});
