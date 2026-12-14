import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	connectorMetricsPort,
	connectorMetricsSnapshot,
	readConnectorEndpoint,
	scrapeConnectorMetrics,
} from "./cloudflare-connector-metrics.js";

const [executable, timeout] = process.argv.slice(2);
const startupTimeout = Number(timeout);
if (
	!process.send ||
	!executable ||
	!isAbsolute(executable) ||
	!Number.isInteger(startupTimeout) ||
	startupTimeout < 1
) {
	process.exit(1);
}

let home;
let child;
let initialized = false;
let stopping = false;
let force;
let probeTimer;
let startupTimer;

function stop() {
	if (stopping) return;
	stopping = true;
	clearTimeout(probeTimer);
	clearTimeout(startupTimer);
	if (!initialized) process.exit(0);
	if (child) {
		child.kill("SIGTERM");
		force = setTimeout(() => child.kill("SIGKILL"), 2_000);
	}
}

process.once("disconnect", stop);
process.once("SIGTERM", stop);

async function run(token) {
	if (typeof token !== "string" || !/^[a-z0-9_+/.=-]{1,8192}$/i.test(token)) return;
	home = await fs.mkdtemp(join(tmpdir(), "npm-managed-tunnel-"));
	const tokenFile = join(home, "token");
	const config = join(home, "config.yml");
	await fs.writeFile(tokenFile, token, { flag: "wx", mode: 0o600 });
	await fs.writeFile(config, "{}\n", { flag: "wx", mode: 0o600 });
	if (stopping) return;
	child = spawn(
		executable,
		[
			"tunnel",
			"--config",
			config,
			"--no-autoupdate",
			"--protocol",
			"auto",
			"--loglevel",
			"info",
			"--metrics",
			"127.0.0.1:0",
			"run",
			"--token-file",
			tokenFile,
		],
		{
			cwd: home,
			env: { HOME: home, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	startupTimer = setTimeout(stop, startupTimeout);
	let port;
	let connected = false;
	let metrics = null;
	let nextScrape = 0;
	const report = (status, snapshot = null) => {
		if (process.connected) process.send({ status, metrics: snapshot }, () => {});
	};
	const check = async () => {
		const ready = await readConnectorEndpoint(port, "/ready", 4_096);
		if (stopping || !child) return;
		if (ready === null) {
			if (connected) report("offline");
			connected = false;
			metrics = null;
			nextScrape = 0;
		} else {
			// cloudflared has consumed the token by the time its edge readiness succeeds.
			if (startupTimer) await fs.rm(tokenFile, { force: true }).catch(() => {});
			if (stopping || !child) return;
			clearTimeout(startupTimer);
			startupTimer = null;
			connected = true;
			const now = performance.now();
			if (now >= nextScrape) {
				nextScrape = now + 5_000;
				// Readiness and supervision are independent of the optional metrics scrape.
				void scrapeConnectorMetrics(port).then((sample) => {
					if (!stopping && connected) metrics = sample;
				});
			}
			report("connected", connectorMetricsSnapshot(ready, metrics));
		}
		probeTimer = setTimeout(check, startupTimer ? 300 : 2_000);
	};
	for (const stream of [child.stdout, child.stderr]) {
		let tail = "";
		stream.on("data", (chunk) => {
			if (port || stopping) return;
			const text = tail + chunk.toString("utf8");
			tail = text.slice(-128);
			port = connectorMetricsPort(text);
			if (port) void check();
		});
	}
	await new Promise((resolve) => {
		child.once("error", () => {});
		child.once("close", resolve);
	});
}

process.once("message", async (message) => {
	initialized = true;
	try {
		await run(message?.token);
	} finally {
		child = null;
		clearTimeout(probeTimer);
		clearTimeout(startupTimer);
		clearTimeout(force);
		if (home) await fs.rm(home, { recursive: true, force: true }).catch(() => {});
		if (process.connected) process.disconnect();
	}
});
