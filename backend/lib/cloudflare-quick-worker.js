import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import {
	connectorMetricsPort,
	connectorMetricsSnapshot,
	readConnectorEndpoint,
	scrapeConnectorMetrics,
} from "./cloudflare-connector-metrics.js";

const [executable, alias, lifetime] = process.argv.slice(2);
const duration = Number(lifetime);
if (
	!process.send ||
	!isAbsolute(executable) ||
	!/^npm-[a-f0-9-]{36}\.invalid$/.test(alias) ||
	![15, 30, 60].includes(duration)
) {
	process.exit(1);
}

const home = await fs.mkdtemp(join(tmpdir(), "npm-quick-"));
let connector;
let stopping = false;
let fallback;
let expiry;
let metricsTimer;
const stop = () => {
	if (stopping) return;
	stopping = true;
	clearTimeout(metricsTimer);
	if (!connector) return;
	connector.kill("SIGTERM");
	fallback = setTimeout(() => connector.kill("SIGKILL"), 2_000);
};
process.once("disconnect", stop);
process.once("SIGTERM", stop);
if (!process.connected) {
	await fs.rm(home, { recursive: true, force: true });
	process.exit(1);
}
connector = spawn(
	executable,
	[
		"tunnel",
		"--no-autoupdate",
		"--metrics",
		"127.0.0.1:0",
		"--url",
		"http://127.0.0.1:9180",
		"--http-host-header",
		alias,
	],
	{
		cwd: home,
		env: { HOME: home, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
		stdio: ["ignore", "pipe", "pipe"],
	},
);
const deadline = setTimeout(stop, 35_000);
let hostname;
let port;
let connected = false;
const sampleHealth = async () => {
	const ready = await readConnectorEndpoint(port, "/ready", 4_096);
	const metrics = ready === null ? null : await scrapeConnectorMetrics(port);
	if (stopping || !process.connected) return;
	const health =
		ready === null
			? { status: "offline", metrics: null }
			: { status: "connected", metrics: connectorMetricsSnapshot(ready, metrics) };
	process.send({ health }, () => {});
	metricsTimer = setTimeout(sampleHealth, 5_000);
};
const onLine = (line) => {
	if (stopping || (expiry && port)) return;
	let message = line;
	try {
		message = JSON.parse(line).message;
	} catch {
		/* cloudflared defaults to console logs */
	}
	if (typeof message !== "string") return;
	if (!port) {
		port = connectorMetricsPort(message);
		if (expiry && port) void sampleHealth();
	}
	if (expiry) return;
	const match = message.match(/(?:^|\s)https:\/\/([a-z0-9-]+\.trycloudflare\.com)(?:\s|$)/);
	if (match) hostname = match[1];
	if (/(?:^|\s)Registered tunnel connection(?:\s|$)/.test(message)) connected = true;
	if (hostname && connected && process.connected) {
		clearTimeout(deadline);
		const life = duration * 60_000;
		expiry = setTimeout(stop, life);
		process.send({ hostname, expires_on: new Date(Date.now() + life).toISOString() });
		if (port) void sampleHealth();
	}
};
for (const stream of [connector.stdout, connector.stderr]) createInterface({ input: stream }).on("line", onLine);
connector.once("error", stop);
connector.once("close", async () => {
	stopping = true;
	clearTimeout(metricsTimer);
	clearTimeout(deadline);
	clearTimeout(expiry);
	clearTimeout(fallback);
	await fs.rm(home, { recursive: true, force: true });
	if (process.connected) process.disconnect();
});
