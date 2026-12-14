import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { quickRunning, startQuickWorker, stopQuickWorker } from "../lib/cloudflare-quick.js";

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
