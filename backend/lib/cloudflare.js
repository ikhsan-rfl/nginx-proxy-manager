// Cloudflare credentials and API responses stay on the backend. Never forward vendor errors:
// they can contain request details. All paths below consist of validated identifiers.
import errs from "./error.js";

const ID = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TOKEN_ENV = /^CLOUDFLARE_API_TOKEN_[A-Z0-9_]{1,48}$/;

function normalizeHostname(value) {
	if (typeof value !== "string") return null;
	const name = value.trim().toLowerCase().replace(/\.$/, "");
	const labels = name.split(".");
	if (
		name.length > 253 ||
		labels.length < 2 ||
		!/[a-z]/.test(labels.at(-1)) ||
		labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		return null;
	return name;
}

function findZone(hostname, domains) {
	return domains.reduce((best, domain) => {
		const name = domain.name;
		return (!best || name.length > best.name.length) && (hostname === name || hostname.endsWith(`.${name}`))
			? domain
			: best;
	}, null);
}

function tokenFor(environment) {
	if (!TOKEN_ENV.test(environment)) return null;
	const token = process.env[environment]?.trim();
	return token && /^[\w.-]+$/.test(token) ? token : null;
}

function aliasFor(id) {
	if (!UUID.test(id)) throw new errs.ValidationError("Invalid Cloudflare publication identifier.");
	return `npm-${id}.invalid`;
}
const dnsComment = (id) => `Nginx Proxy Manager tunnel ${id}`;
const ownedRoute = (route, row) =>
	route.hostname === row.hostname &&
	!route.path &&
	route.service === "http://127.0.0.1:9180" &&
	route.originRequest?.httpHostHeader === aliasFor(row.id);

function cloudflareClient(profile, fetchImpl = fetch) {
	if (!ID.test(profile.account_id) || !UUID.test(profile.tunnel_id)) {
		throw new errs.ValidationError("Invalid Cloudflare account or tunnel ID.");
	}
	const token = tokenFor(profile.token_environment);
	if (!token)
		throw new errs.ConfigurationError(
			"Set the configured Cloudflare API token environment variable on the server.",
		);
	const tunnel = `/accounts/${profile.account_id}/cfd_tunnel/${profile.tunnel_id}`;
	const zonePath = (id) => {
		if (!ID.test(id)) throw new errs.ValidationError("Invalid Cloudflare zone ID.");
		return `/zones/${id}`;
	};
	const request = async (path, method = "GET", body = undefined, allowMissing = false) => {
		let response;
		let payload;
		try {
			response = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
			});
			if (allowMissing && response.status === 404) return null;
			payload = await response.json();
		} catch {
			throw new errs.ConfigurationError(
				"Could not complete the request to Cloudflare. Check the connection and retry.",
			);
		}
		if (!response.ok || payload?.success !== true) {
			throw new errs.ConfigurationError(
				`Cloudflare rejected the request (HTTP ${response.status}). Check the token permissions and configuration.`,
			);
		}
		return payload.result;
	};
	const listDns = async (row) => {
		const path = `${zonePath(row.zone_id)}/dns_records`;
		const records = await request(`${path}?${new URLSearchParams({ "name.exact": row.hostname })}`);
		if (!Array.isArray(records)) throw new errs.ConfigurationError("Cloudflare returned unexpected DNS records.");
		return records;
	};
	const getConfig = async () => {
		const result = await request(`${tunnel}/configurations`, "GET", undefined, true);
		const config = result?.config ?? {};
		const ingress = config.ingress ?? [];
		if (!Array.isArray(ingress))
			throw new errs.ConfigurationError("Cloudflare returned an unexpected tunnel configuration.");
		return { config, ingress };
	};
	const putConfig = (config) => request(`${tunnel}/configurations`, "PUT", { config });
	const target = `${profile.tunnel_id}.cfargotunnel.com`;
	return {
		async verify() {
			const info = await request(tunnel);
			if (
				info?.id !== profile.tunnel_id ||
				info?.deleted_at ||
				!(info?.config_src === "cloudflare" || info?.remote_config === true)
			) {
				throw new errs.ValidationError(
					"Select an existing remotely managed tunnel in this Cloudflare account.",
				);
			}
			await Promise.all(
				profile.domains.map(async (domain) => {
					const zone = await request(zonePath(domain.zone_id));
					if (zone?.account?.id !== profile.account_id || normalizeHostname(zone?.name) !== domain.name) {
						throw new errs.ValidationError(
							"A configured domain does not match its Cloudflare zone and account.",
						);
					}
				}),
			);
		},
		async prepare(row, rows) {
			if ((await listDns(row)).length) {
				throw new errs.ValidationError(
					"A DNS record already exists for this hostname. NPM will not overwrite it.",
				);
			}
			const { config, ingress } = await getConfig();
			const last = ingress.at(-1);
			if (
				ingress.length &&
				(last.hostname ||
					last.path ||
					last.service !== "http_status:404" ||
					ingress.slice(0, -1).some((route) => !rows.some((owned) => ownedRoute(route, owned))))
			) {
				throw new errs.ValidationError(
					"Use a dedicated tunnel with a 404 fallback and no manually managed routes.",
				);
			}
			return { config, ingress };
		},
		async publish(row, service, previous) {
			const route = { hostname: row.hostname, service, originRequest: { httpHostHeader: aliasFor(row.id) } };
			await putConfig({
				...previous.config,
				ingress: [
					...previous.ingress.slice(0, -1),
					route,
					previous.ingress.at(-1) ?? { service: "http_status:404" },
				],
			});
			await request(`${zonePath(row.zone_id)}/dns_records`, "POST", {
				name: row.hostname,
				type: "CNAME",
				content: target,
				proxied: true,
				ttl: 1,
				comment: dnsComment(row.id),
			});
		},
		async unpublish(row) {
			const { config, ingress } = await getConfig();
			const remaining = ingress.filter((route) => !ownedRoute(route, row));
			if (remaining.length !== ingress.length) {
				await putConfig({
					...config,
					ingress: remaining.length ? remaining : [{ service: "http_status:404" }],
				});
			}
			for (const record of await listDns(row)) {
				if (
					ID.test(record.id) &&
					record.name === row.hostname &&
					record.type === "CNAME" &&
					record.content === target &&
					record.comment === dnsComment(row.id)
				) {
					await request(`${zonePath(row.zone_id)}/dns_records/${record.id}`, "DELETE", undefined, true);
				}
			}
		},
	};
}

export { aliasFor, cloudflareClient, findZone, normalizeHostname, tokenFor };
