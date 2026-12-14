import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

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
const stop = () => {
	if (stopping) return;
	stopping = true;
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
let connected = false;
const onLine = (line) => {
	if (stopping || expiry) return;
	let message = line;
	try {
		message = JSON.parse(line).message;
	} catch {
		/* cloudflared defaults to console logs */
	}
	if (typeof message !== "string") return;
	const match = message.match(/(?:^|\s)https:\/\/([a-z0-9-]+\.trycloudflare\.com)(?:\s|$)/);
	if (match) hostname = match[1];
	if (/(?:^|\s)Registered tunnel connection(?:\s|$)/.test(message)) connected = true;
	if (hostname && connected && process.connected) {
		clearTimeout(deadline);
		const life = duration * 60_000;
		expiry = setTimeout(stop, life);
		process.send({ hostname, expires_on: new Date(Date.now() + life).toISOString() });
	}
};
for (const stream of [connector.stdout, connector.stderr]) createInterface({ input: stream }).on("line", onLine);
connector.once("error", stop);
connector.once("close", async () => {
	clearTimeout(deadline);
	clearTimeout(expiry);
	clearTimeout(fallback);
	await fs.rm(home, { recursive: true, force: true });
	if (process.connected) process.disconnect();
});
