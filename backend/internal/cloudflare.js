import { randomUUID } from "node:crypto";
import db from "../db.js";
import { applyTunnelIngress, assertTunnelHost, closeTunnelIngress, tunnelOrigin } from "../lib/cloudflare-ingress.js";
import { withCloudflareLock, withProxyHostLock } from "../lib/cloudflare-lock.js";
import { quickExecutable, quickRunning, startQuickWorker, stopQuickWorker } from "../lib/cloudflare-quick.js";
import { cloudflareClient, findZone, normalizeHostname, tokenFor } from "../lib/cloudflare.js";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import proxyHostModel from "../models/proxy_host.js";

const accounts = () => db()("cloudflare_account");
const publications = () => db()("cloudflare_publication");
const exclusive = (operation) => withCloudflareLock("publications", operation);
const forHost = (id, operation) => withProxyHostLock(id, () => exclusive(operation));
const decode = (row) => ({ ...row, domains: JSON.parse(row.domains) });
const accountView = (row) => ({ ...decode(row), token_configured: Boolean(tokenFor(row.token_environment)) });
const view = (row) =>
	row
		? {
				hostname: row.hostname,
				account_id: row.account_id,
				status: row.status,
				expires_on: row.expires_on,
			}
		: null;

async function loadAccount(id) {
	const row = await accounts().where({ id }).first();
	if (!row) throw new errs.ItemNotFoundError(id);
	return decode(row);
}

async function loadHost(id) {
	const row = await proxyHostModel.query().where({ id, is_deleted: 0 }).first();
	if (!row) throw new errs.ItemNotFoundError(id);
	return row;
}

async function assertEditable(id) {
	await loadAccount(id);
	if (await publications().where({ account_id: id }).first("id")) {
		throw new errs.ValidationError("Unpublish the domains on this Cloudflare account before changing it.");
	}
}

async function syncIngress(changed, expected, candidate = null) {
	const origin = tunnelOrigin();
	const rows = await publications().where({ status: "active" });
	const entries = [];
	if (candidate) rows.push(candidate);
	for (const row of rows) {
		if (row.mode === "named" && !origin) continue;
		if (row.mode === "quick" && (!quickRunning(row.id) || Date.parse(row.expires_on) <= Date.now())) continue;
		const host = await proxyHostModel.query().where({ id: row.host_id, is_deleted: 0, enabled: 1 }).first();
		if (
			!host ||
			(row.mode === "named" && !host.domain_names.some((name) => normalizeHostname(name) === row.hostname))
		)
			continue;
		entries.push({ row, host });
	}
	await applyTunnelIngress(entries, changed, expected);
}

async function requirePublishableHost(id, mode) {
	const host = await loadHost(id);
	if (!host.enabled) throw new errs.ValidationError("Enable this Proxy Host before publishing a tunnel.");
	if (await publications().where({ host_id: id, mode }).first("id")) {
		throw new errs.ValidationError("Stop or clean up the existing tunnel for this Proxy Host first.");
	}
	await assertTunnelHost(host);
	return host;
}

async function stop(row) {
	await publications().where({ id: row.id }).update({ status: "cleanup_required" });
	let error;
	try {
		await syncIngress(row.id, 404);
	} catch (err) {
		error = err;
	}
	// Close the public side even if Nginx could not be reloaded. Keep a retryable
	// row until both sides have been revoked; never silently orphan routes or DNS.
	if (row.mode === "quick") await stopQuickWorker(row.id);
	else await cloudflareClient(await loadAccount(row.account_id)).unpublish(row);
	if (error) throw error;
	await publications().where({ id: row.id }).del();
}

const quickEnded = (host, id) =>
	forHost(host, async () => {
		const row = await publications().where({ id, mode: "quick" }).first();
		if (row) await stop(row);
	}).catch(() => logger.warn("Quick Tunnel cleanup needs to be retried in Cloudflare settings."));

const cloudflare = {
	async accounts() {
		return {
			accounts: (await accounts().orderBy("id")).map(accountView),
			named_available: Boolean(tunnelOrigin()),
			quick_available: Boolean(await quickExecutable()),
		};
	},
	saveAccount(input, id) {
		return exclusive(async () => {
			if (id) await assertEditable(id);
			const name = input.name.trim();
			const domains = input.domains.map(({ name, zone_id }) => ({ name: normalizeHostname(name), zone_id }));
			if (
				!name ||
				domains.some((domain) => !domain.name) ||
				new Set(domains.map((domain) => domain.name)).size !== domains.length
			) {
				throw new errs.ValidationError("Enter an account name and unique, valid Cloudflare domain names.");
			}
			const rows = await accounts().select("id", "name", "account_id", "tunnel_id");
			if (
				rows.some(
					(row) =>
						row.id !== id &&
						(row.name.toLowerCase() === name.toLowerCase() ||
							(row.account_id === input.account_id && row.tunnel_id === input.tunnel_id)),
				)
			) {
				throw new errs.ValidationError("That account name or tunnel is already configured in NPM.");
			}
			const profile = {
				name,
				domains,
				account_id: input.account_id,
				tunnel_id: input.tunnel_id,
				token_environment: input.token_environment,
			};
			await cloudflareClient(profile).verify();
			const stored = { ...profile, domains: JSON.stringify(domains) };
			if (id) await accounts().where({ id }).update(stored);
			else await accounts().insert(stored);
			return accountView(
				await accounts().where({ account_id: profile.account_id, tunnel_id: profile.tunnel_id }).first(),
			);
		});
	},
	deleteAccount(id) {
		return exclusive(async () => {
			await assertEditable(id);
			await accounts().where({ id }).del();
		});
	},
	async publications(id) {
		await loadHost(id);
		let rows = await publications().where({ host_id: id });
		const expired = rows.find(
			(row) =>
				row.mode === "quick" &&
				row.status === "active" &&
				(!quickRunning(row.id) || Date.parse(row.expires_on) <= Date.now()),
		);
		if (expired) {
			await quickEnded(id, expired.id);
			rows = await publications().where({ host_id: id });
		}
		return {
			named: view(rows.find((row) => row.mode === "named")),
			quick: view(rows.find((row) => row.mode === "quick")),
		};
	},
	publishNamed(hostId, input) {
		return forHost(hostId, async () => {
			const service = tunnelOrigin();
			if (!service)
				throw new errs.ConfigurationError(
					"Set CLOUDFLARE_NAMED_TUNNELS=true and run the named connector in NPM’s network namespace.",
				);
			const host = await requirePublishableHost(hostId, "named");
			const profile = await loadAccount(input.account_id);
			const hostname = normalizeHostname(input.hostname);
			const zone = hostname && findZone(hostname, profile.domains);
			if (!zone || !host.domain_names.some((name) => normalizeHostname(name) === hostname)) {
				throw new errs.ValidationError(
					"Choose an exact hostname from this Proxy Host covered by the selected Cloudflare account.",
				);
			}
			if (await publications().where({ hostname }).first("id"))
				throw new errs.ValidationError("This hostname is already published.");
			const client = cloudflareClient(profile);
			const row = {
				id: randomUUID(),
				host_id: hostId,
				mode: "named",
				hostname,
				account_id: profile.id,
				zone_id: zone.zone_id,
				status: "pending",
				expires_on: null,
			};
			const previous = await client.prepare(row, await publications().where({ account_id: profile.id }));
			await publications().insert(row);
			try {
				// Until the private alias is installed, even a live Cloudflare DNS record cannot reach the app.
				await client.publish(row, service, previous);
				await syncIngress(row.id, 204, row);
				await publications().where({ id: row.id }).update({ status: "active" });
				return view({ ...row, status: "active" });
			} catch (err) {
				await closeTunnelIngress(row.id);
				await publications().where({ id: row.id }).update({ status: "cleanup_required" });
				throw err;
			}
		});
	},
	startQuick(hostId, { duration }) {
		return forHost(hostId, async () => {
			const executable = await quickExecutable();
			if (!executable)
				throw new errs.ConfigurationError(
					"Set CLOUDFLARED_PATH to an executable cloudflared binary inside NPM.",
				);
			await requirePublishableHost(hostId, "quick");
			if ((await publications().where({ mode: "quick" }).select("id").limit(4)).length === 4) {
				throw new errs.ValidationError("Stop another Quick Tunnel before starting a new one (limit: four).");
			}
			const row = {
				id: randomUUID(),
				host_id: hostId,
				mode: "quick",
				hostname: null,
				account_id: null,
				zone_id: null,
				status: "pending",
				expires_on: null,
			};
			await publications().insert(row);
			try {
				const ready = await startQuickWorker(executable, row.id, duration, () => {
					void quickEnded(hostId, row.id);
				});
				const active = { ...ready, status: "active" };
				await syncIngress(row.id, 204, { ...row, ...active });
				await publications().where({ id: row.id }).update(active);
				return view({ ...row, ...active });
			} catch (err) {
				await closeTunnelIngress(row.id);
				await publications().where({ id: row.id }).update({ status: "cleanup_required" });
				await stop(row).catch(() => {});
				throw err;
			}
		});
	},
	unpublish(id, mode) {
		return forHost(id, async () => {
			const row = await publications().where({ host_id: id, mode }).first();
			if (row) await stop(row);
		});
	},
	async reconcile() {
		// Workers terminate on IPC disconnect; do not resurrect any temporary URL after a restart.
		await publications().where({ mode: "quick" }).del();
		await publications().where({ status: "pending" }).update({ status: "cleanup_required" });
		await syncIngress();
	},
};

export default cloudflare;
