import { fork } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { aliasFor, normalizeHostname } from "./cloudflare.js";
import errs from "./error.js";

const workers = new Map();
const workerPath = fileURLToPath(new URL("./cloudflare-quick-worker.js", import.meta.url));
const quickError = () =>
	new errs.ConfigurationError("Quick Tunnel did not connect. Check cloudflared and outbound access to Cloudflare.");

async function quickExecutable() {
	const path = process.env.CLOUDFLARED_PATH;
	if (!path || !isAbsolute(path) || Number(process.env.NPM_ADMIN_PORT) === 9180) return null;
	try {
		if (!(await fs.stat(path)).isFile()) return null;
		await fs.access(path, constants.X_OK);
		return path;
	} catch {
		return null;
	}
}

function startQuickWorker(executable, id, duration, onExit) {
	return new Promise((resolve, reject) => {
		const worker = fork(workerPath, [executable, aliasFor(id), String(duration)], {
			execArgv: [],
			env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const entry = { worker, health: null };
		workers.set(id, entry);
		let published = false;
		const ready = setTimeout(() => {
			if (worker.connected) worker.disconnect();
			reject(quickError());
		}, 40_000);
		worker.on("message", (result) => {
			if (published) {
				if (result?.health) entry.health = result.health;
				return;
			}
			clearTimeout(ready);
			if (
				typeof result?.hostname === "string" &&
				normalizeHostname(result.hostname) === result.hostname &&
				result.hostname.endsWith(".trycloudflare.com") &&
				Number.isFinite(Date.parse(result.expires_on))
			) {
				published = true;
				resolve({ hostname: result.hostname, expires_on: result.expires_on });
			} else {
				if (worker.connected) worker.disconnect();
				reject(quickError());
			}
		});
		worker.once("error", () => {
			clearTimeout(ready);
			reject(quickError());
		});
		worker.once("exit", () => {
			clearTimeout(ready);
			workers.delete(id);
			reject(quickError());
			onExit();
		});
	});
}

async function stopQuickWorker(id) {
	const worker = workers.get(id)?.worker;
	if (!worker) return;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => reject(quickError()), 5_000);
		worker.once("exit", () => {
			clearTimeout(timeout);
			resolve();
		});
		if (worker.connected) worker.disconnect();
	});
}

const quickRunning = (id) => workers.get(id)?.worker.connected === true;
const quickConnectorHealth = (id) => (quickRunning(id) ? workers.get(id).health : null);

export { quickConnectorHealth, quickExecutable, quickRunning, startQuickWorker, stopQuickWorker };
