import { fork } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import errs from "./error.js";

const workerPath = fileURLToPath(new URL("./cloudflare-connector-worker.js", import.meta.url));
const failed = () =>
	new errs.ConfigurationError(
		"The managed Cloudflare connector could not connect. Check cloudflared (2025.4.0 or newer) and outbound access.",
	);

// Each worker has its own Unix process group. Reap the connector as well if a
// worker is terminated too abruptly to handle its IPC disconnect.
function killGroup(worker) {
	if (!worker.pid) return;
	try {
		process.kill(-worker.pid, "SIGKILL");
	} catch (err) {
		if (err.code !== "ESRCH") worker.kill("SIGKILL");
	}
}

function createConnectorSupervisor({ startupTimeout = 30_000, retryDelay = 1_000, watchdogTimeout = 120_000 } = {}) {
	const entries = new Map();
	const stopping = new Map();

	function settle(entry, ready) {
		for (const waiter of entry.waiters) {
			clearTimeout(waiter.timeout);
			if (ready) waiter.resolve();
			else waiter.reject(failed());
		}
		entry.waiters.clear();
	}

	function markOffline(entry) {
		if (entry.connectedSince !== null) {
			entry.interruptionStarted = performance.now();
			entry.connectedSince = null;
		}
		entry.status = "offline";
		entry.metrics = null;
	}

	function markConnected(entry, metrics, now) {
		if (entry.connectedSince === null) {
			entry.connectedSince = new Date().toISOString();
			if (entry.interruptionStarted !== null) {
				entry.lastInterruption = {
					recovered_at: entry.connectedSince,
					duration_ms: Math.round(now - entry.interruptionStarted),
				};
				entry.interruptionStarted = null;
			}
		}
		entry.status = "connected";
		entry.metrics = metrics;
	}

	function snapshot(entry) {
		if (!entry) return { status: "offline", metrics: null };
		return {
			status: entry.status,
			metrics: entry.metrics,
			recovery: {
				connected_since: entry.connectedSince,
				last_interruption: entry.lastInterruption,
				watchdog_restarts: entry.watchdogRestarts,
			},
		};
	}

	function launch(entry) {
		if (entries.get(entry.id) !== entry || entry.worker || entry.retry) return;
		entry.status = "connecting";
		const worker = fork(workerPath, [entry.executable, String(startupTimeout)], {
			detached: true,
			execArgv: [],
			env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		entry.worker = worker;
		entry.exited = new Promise((resolve) => {
			worker.once("exit", (code, signal) => resolve({ code, signal }));
			worker.on("error", () => {
				if (!worker.pid) resolve({ code: 1 });
				else if (worker.connected) worker.disconnect();
			});
		});
		let watchdog;
		let force;
		let healthySince;
		let watchdogRestart = false;
		const watch = (timeout) => {
			clearTimeout(watchdog);
			watchdog = setTimeout(() => {
				if (entries.get(entry.id) !== entry || entry.worker !== worker) return;
				watchdogRestart = true;
				markOffline(entry);
				// Keep the desire to run; reap the old worker before the normal restart path.
				force = setTimeout(() => killGroup(worker), 3_000);
				if (worker.connected) worker.disconnect();
			}, timeout);
			watchdog.unref();
		};
		if (entry.keepAlive) watch(startupTimeout + watchdogTimeout);
		worker.on("message", (message) => {
			if (entries.get(entry.id) !== entry || entry.worker !== worker || !worker.connected) return;
			if (message?.status === "connected") {
				const now = performance.now();
				healthySince ??= now;
				if (now - healthySince >= 60_000) entry.failures = 0;
				markConnected(entry, message.metrics, now);
				entry.keepAlive = true;
				watch(watchdogTimeout);
				settle(entry, true);
			} else if (message?.status === "offline" && entry.keepAlive) {
				healthySince = undefined;
				markOffline(entry);
			}
		});
		void entry.exited.then(({ code, signal }) => {
			clearTimeout(watchdog);
			clearTimeout(force);
			if (signal || (code !== null && code !== 0)) killGroup(worker);
			entry.worker = null;
			if (entries.get(entry.id) !== entry) return;
			markOffline(entry);
			if (!entry.keepAlive) {
				entries.delete(entry.id);
				settle(entry, false);
				return;
			}
			const delay = Math.min(30_000, retryDelay * 2 ** Math.min(entry.failures++, 5));
			entry.retry = setTimeout(() => {
				entry.retry = null;
				if (watchdogRestart) entry.watchdogRestarts++;
				launch(entry);
			}, delay);
			entry.retry.unref();
		});
		worker.send({ token: entry.token }, (err) => {
			if (err && worker.connected) worker.disconnect();
		});
	}

	function entryFor(executable, id, token) {
		if (
			!Number.isSafeInteger(id) ||
			id < 1 ||
			typeof executable !== "string" ||
			!isAbsolute(executable) ||
			typeof token !== "string" ||
			!/^[a-z0-9_+/.=-]{1,8192}$/i.test(token)
		) {
			throw failed();
		}
		const existing = entries.get(id);
		if (existing) {
			if (existing.executable !== executable || existing.token !== token) {
				throw new errs.ConfigurationError(
					"Stop this managed Cloudflare connector before changing its credentials.",
				);
			}
			return existing;
		}
		const entry = {
			id,
			executable,
			token,
			status: "offline",
			metrics: null,
			connectedSince: null,
			interruptionStarted: null,
			lastInterruption: null,
			watchdogRestarts: 0,
			keepAlive: false,
			failures: 0,
			waiters: new Set(),
		};
		entries.set(id, entry);
		return entry;
	}

	async function start(executable, id, token) {
		const previous = stopping.get(id);
		if (previous) await previous;
		const entry = entryFor(executable, id, token);
		if (entry.status === "connected") return;
		launch(entry);
		await new Promise((resolve, reject) => {
			const waiter = { resolve, reject };
			waiter.timeout = setTimeout(() => {
				entry.waiters.delete(waiter);
				reject(failed());
				if (!entry.keepAlive && !entry.waiters.size) void stop(id);
			}, startupTimeout + 3_000);
			entry.waiters.add(waiter);
		});
	}

	async function restore(executable, id, token) {
		const previous = stopping.get(id);
		if (previous) await previous;
		const entry = entryFor(executable, id, token);
		entry.keepAlive = true;
		launch(entry);
	}

	async function stop(id) {
		const entry = entries.get(id);
		if (!entry) return stopping.get(id);
		entries.delete(id);
		clearTimeout(entry.retry);
		settle(entry, false);
		const worker = entry.worker;
		if (!worker) return;
		// IPC is already disconnected here. Wait for the worker to be reaped, not for another IPC close event.
		const stopped = entry.exited.finally(() => stopping.delete(id));
		stopping.set(id, stopped);
		const force = setTimeout(() => killGroup(worker), 3_000);
		if (worker.connected) worker.disconnect();
		try {
			await stopped;
		} finally {
			clearTimeout(force);
		}
	}

	return {
		start,
		restore,
		stop,
		status: (id) => entries.get(id)?.status ?? "offline",
		snapshot: (id) => snapshot(entries.get(id)),
		health: () => Array.from(entries.values(), (entry) => ({ connection_id: entry.id, ...snapshot(entry) })),
		stopAll: async () => {
			await Promise.all([...entries.keys(), ...stopping.keys()].map(stop));
		},
	};
}

const supervisor = createConnectorSupervisor();
const startManagedConnector = supervisor.start;
const restoreManagedConnector = supervisor.restore;
const stopManagedConnector = supervisor.stop;
const managedConnectorSnapshot = supervisor.snapshot;
const managedConnectorHealth = supervisor.health;
const stopManagedConnectors = supervisor.stopAll;

export {
	createConnectorSupervisor,
	managedConnectorHealth,
	managedConnectorSnapshot,
	restoreManagedConnector,
	startManagedConnector,
	stopManagedConnector,
	stopManagedConnectors,
};
