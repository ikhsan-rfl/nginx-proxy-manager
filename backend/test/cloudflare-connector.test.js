import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createConnectorSupervisor } from "../lib/cloudflare-connector.js";

const token = "test_connector_token";

async function waitFor(read) {
	const end = Date.now() + 6_000;
	while (Date.now() < end) {
		const result = await read();
		if (result) return result;
		await delay(30);
	}
	assert.fail("Timed out waiting for the connector fixture");
}

async function fixture(t, startupTimeout = 3_000) {
	const supervisor = createConnectorSupervisor({ startupTimeout, retryDelay: 25 });
	const root = await fs.mkdtemp(join(tmpdir(), "npm-connector-fixture-"));
	const executable = join(root, "cloudflared");
	const readyFile = join(root, "ready");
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
  file,
}) + '\\n');
const server = http.createServer((req, res) => {
  res.writeHead(req.url === '/ready' && fs.existsSync(${JSON.stringify(readyFile)}) ? 200 : 503).end();
});
server.listen(0, '127.0.0.1', () => console.error('Starting metrics server on 127.0.0.1:' + server.address().port + '/metrics'));
`,
		{ mode: 0o700 },
	);
	return { supervisor, executable, readyFile, records };
}

test("coalesces connector starts, checks readiness, and keeps the token off argv and env", async (t) => {
	const { supervisor, executable, readyFile, records } = await fixture(t);
	const starting = Promise.all([supervisor.start(executable, 1, token), supervisor.start(executable, 1, token)]);
	const [child] = await waitFor(async () => ((await records()).length ? records() : false));
	assert.equal(supervisor.status(1), "connecting");
	assert(child.correctToken);
	assert.equal(child.mode, 0o600);
	assert.equal(child.privateHome, 0o700);
	assert(!child.credentialOnCommandLine);
	assert(!child.credentialInEnvironment);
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
	const { supervisor, executable, records } = await fixture(t, 700);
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
	await supervisor.stopAll();
	assert.equal(supervisor.status(1), "offline");
	await assert.rejects(fs.access(second.file), { code: "ENOENT" });
});
