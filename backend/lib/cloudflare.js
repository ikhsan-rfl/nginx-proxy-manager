// Cloudflare credentials and raw API responses stay on the backend. Report only fixed diagnostic fields.
// All paths below consist of validated identifiers.
import errs from "./error.js";

const ID = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TOKEN_ENV = /^CLOUDFLARE_API_TOKEN_[A-Z0-9_]{1,48}$/;
const API_BASE = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const FALLBACK_SERVICE = "http_status:404";

const isHexId = (value) => typeof value === "string" && ID.test(value);
const isCloudflareTunnelId = (value) => typeof value === "string" && UUID.test(value);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// RFC 6750 bearer syntax also accepts OAuth access tokens, not just Cloudflare API keys.
const isBearerToken = (value) => typeof value === "string" && value.length <= 8192 && /^[\w.~+/-]+=*$/.test(value);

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
	if (typeof environment !== "string" || !TOKEN_ENV.test(environment)) return null;
	const token = process.env[environment]?.trim();
	return token && /^[\w.-]+$/.test(token) ? token : null;
}

function assertAccountId(id) {
	if (!isHexId(id)) throw new errs.ValidationError("Invalid Cloudflare account ID.");
}

function tunnelCollection(accountId) {
	assertAccountId(accountId);
	return `/accounts/${accountId}/cfd_tunnel`;
}

function tunnelPath(accountId, tunnelId) {
	const collection = tunnelCollection(accountId);
	if (!isCloudflareTunnelId(tunnelId)) throw new errs.ValidationError("Invalid Cloudflare tunnel ID.");
	return `${collection}/${tunnelId}`;
}

function zonePath(id) {
	if (!isHexId(id)) throw new errs.ValidationError("Invalid Cloudflare zone ID.");
	return `/zones/${id}`;
}

async function readJson(response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing API response body.");
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let text = "";
	try {
		if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES)
			throw new Error("API response too large.");
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) throw new Error("API response too large.");
			text += decoder.decode(value, { stream: true });
		}
		return JSON.parse(text + decoder.decode());
	} finally {
		// Don't wait on cancellation after hitting the size limit, even if the peer stalls.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function unknownCreateOutcome() {
	const error = new errs.ConfigurationError(
		"Cloudflare tunnel creation could not be confirmed. Check for the exact tunnel name before retrying.",
	);
	error.cloudflareOutcomeUnknown = true;
	return error;
}

function rejectedRequest(status) {
	return new errs.ConfigurationError(
		`Cloudflare rejected the request (HTTP ${status}). Check the token permissions and configuration.`,
	);
}

// Only summaries created here can reach the Cloudflare debug response or logs.
const diagnostics = new WeakMap();
const debugEnabled = () => process.env.DEBUG === "true";

function withDiagnostic(error, summarize) {
	if (debugEnabled()) diagnostics.set(error, summarize());
	return error;
}

function getCloudflareErrorDebug(error) {
	return debugEnabled() ? diagnostics.get(error) : undefined;
}

function requestOperation(path) {
	const [endpoint] = path.split("?", 1);
	if (endpoint.endsWith("/configurations")) return "tunnel_configuration";
	if (endpoint.endsWith("/token")) return "tunnel_connector_token";
	if (endpoint.includes("/dns_records")) return "dns_records";
	return endpoint.startsWith("/zones") ? "zones" : "tunnels";
}

function cloudflareApi(token, fetchImpl) {
	return async (path, { method = "GET", body, allowMissing = false, createsTunnel = false, signal } = {}) => {
		const report = (error, reason, status, payload) =>
			withDiagnostic(error, () => ({
				operation: requestOperation(path),
				method,
				reason,
				http_status: status,
				error_codes: Array.isArray(payload?.errors)
					? payload.errors
							.slice(0, 10)
							.map((item) => item?.code)
							.filter(Number.isSafeInteger)
					: [],
			}));
		let response;
		try {
			response = await fetchImpl(`${API_BASE}${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: "error",
				signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT),
			});
			if (response.redirected) {
				void response.body?.cancel().catch(() => {});
				throw new Error("Unexpected API redirect.");
			}
		} catch {
			const error = createsTunnel
				? unknownCreateOutcome()
				: new errs.ConfigurationError(
						"Could not complete the request to Cloudflare. Check the connection and retry.",
					);
			throw report(error, "request_failed");
		}
		const status = response.status;
		if (!response.ok) {
			if (allowMissing && status === 404) {
				void response.body?.cancel().catch(() => {});
				return null;
			}
			let payload;
			if (debugEnabled()) payload = await readJson(response).catch(() => undefined);
			else void response.body?.cancel().catch(() => {});
			const error =
				createsTunnel && (status === 408 || status >= 500) ? unknownCreateOutcome() : rejectedRequest(status);
			throw report(error, "http_error", status, payload);
		}
		if (method === "DELETE" && status === 204) return null;
		let payload;
		try {
			payload = await readJson(response);
		} catch {
			const error = createsTunnel
				? unknownCreateOutcome()
				: new errs.ConfigurationError(
						"Cloudflare returned an unreadable response or exceeded its size or time limit.",
					);
			throw report(error, "unreadable_response", status);
		}
		if (payload?.success !== true) {
			throw report(
				createsTunnel ? unknownCreateOutcome() : rejectedRequest(status),
				"api_error",
				status,
				payload,
			);
		}
		return { result: payload.result, result_info: payload.result_info, status };
	};
}

async function* listPages(request, path, filters) {
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT);
	for (let page = 1; page <= MAX_PAGES; page += 1) {
		const query = new URLSearchParams({ ...filters, page, per_page: PAGE_SIZE });
		const { result, result_info: info = {} } = await request(`${path}?${query}`, { signal });
		const {
			page: reportedPage = page,
			per_page: perPage = PAGE_SIZE,
			total_pages: totalPages,
			total_count: totalCount,
		} = info ?? {};
		if (
			!isRecord(info) ||
			!Array.isArray(result) ||
			reportedPage !== page ||
			!Number.isSafeInteger(perPage) ||
			perPage < 1 ||
			perPage > PAGE_SIZE ||
			result.length > perPage ||
			(totalPages !== undefined && (!Number.isSafeInteger(totalPages) || totalPages < 0)) ||
			(totalCount !== undefined && (!Number.isSafeInteger(totalCount) || totalCount < 0))
		) {
			throw new errs.ConfigurationError("Cloudflare returned an unexpected list or pagination information.");
		}
		yield result;
		// Zones report total_pages; tunnel lists can report only total_count, which may be unfiltered.
		if (totalPages !== undefined ? page >= totalPages : result.length < perPage || page * perPage >= totalCount) {
			return;
		}
	}
	throw new errs.ConfigurationError("Cloudflare returned more pages than NPM can safely scan.");
}

function aliasFor(id) {
	if (!isCloudflareTunnelId(id)) throw new errs.ValidationError("Invalid Cloudflare publication identifier.");
	return `npm-${id}.invalid`;
}
const dnsComment = (id) => `Nginx Proxy Manager tunnel ${id}`;
const ownedRoute = (route, row) =>
	route.hostname === row.hostname &&
	!route.path &&
	route.service === "http://127.0.0.1:9180" &&
	route.originRequest?.httpHostHeader === aliasFor(row.id);

function isBareOwnedRoute(rule, row) {
	return (
		isRecord(rule) &&
		(rule.path === undefined || rule.path === "") &&
		isRecord(rule.originRequest) &&
		Object.keys(rule.originRequest).length === 1 &&
		Object.keys(rule).every((key) => ["hostname", "path", "service", "originRequest"].includes(key)) &&
		ownedRoute(rule, row)
	);
}

function hasNoCustomSettings(config) {
	// Cloudflare can serialize these defaults even on a tunnel without custom settings.
	const warpRouting = config["warp-routing"];
	return (
		emptyOriginRequest(config.originRequest) &&
		(warpRouting === undefined ||
			(isRecord(warpRouting) && warpRouting.enabled === false && Object.keys(warpRouting).length === 1)) &&
		Object.keys(config).every((key) => key === "ingress" || key === "originRequest" || key === "warp-routing")
	);
}

function valueType(value) {
	if (value === undefined) return "absent";
	if (value === null) return "null";
	return Array.isArray(value) ? "array" : typeof value;
}

function unexpectedConfiguration(status, config, details = {}) {
	return withDiagnostic(
		new errs.ConfigurationError("Cloudflare returned an unexpected tunnel configuration."),
		() => ({
			operation: "tunnel_configuration",
			method: "GET",
			reason: "unexpected_configuration",
			http_status: status,
			config_type: valueType(config),
			ingress_type: valueType(config?.ingress),
			...details,
		}),
	);
}

function managedConfig({ result, status }, accountId, tunnelId, allowUnconfigured = false) {
	const config = result?.config;
	const accountMatches = result?.account_id === undefined || result.account_id === accountId;
	const tunnelMatches = result?.tunnel_id === undefined || result.tunnel_id === tunnelId;
	const source = result?.source;
	// Cloudflare can return a null config instead of a 404 for an unconfigured tunnel. The request URL
	// identifies the account and tunnel even if Cloudflare does not echo their IDs.
	if (
		allowUnconfigured &&
		status === 200 &&
		config === null &&
		source === "cloudflare" &&
		accountMatches &&
		tunnelMatches
	) {
		return { config: {}, ingress: [] };
	}
	if (
		!isRecord(config) ||
		!accountMatches ||
		!tunnelMatches ||
		(source !== undefined && source !== "cloudflare") ||
		(config.ingress !== undefined && !Array.isArray(config.ingress))
	) {
		throw unexpectedConfiguration(status, config, {
			account_matches: accountMatches,
			tunnel_matches: tunnelMatches,
			source:
				source === undefined ? "absent" : source === "local" || source === "cloudflare" ? source : "unexpected",
		});
	}
	return { config, ingress: config.ingress ?? [] };
}

function cloudflareClient(profile, fetchImpl = fetch) {
	if (!isHexId(profile.account_id) || !isCloudflareTunnelId(profile.tunnel_id)) {
		throw new errs.ValidationError("Invalid Cloudflare account or tunnel ID.");
	}
	const hasManagedToken = profile.token !== undefined;
	const token = hasManagedToken ? profile.token : tokenFor(profile.token_environment);
	if (hasManagedToken && !isBearerToken(token)) throw new errs.ValidationError("Invalid Cloudflare API token.");
	if (!token)
		throw new errs.ConfigurationError(
			"Set the configured Cloudflare API token environment variable on the server.",
		);
	const tunnel = tunnelPath(profile.account_id, profile.tunnel_id);
	const api = cloudflareApi(token, fetchImpl);
	const request = async (path, options) => (await api(path, options))?.result;
	const listDns = async (row) => {
		const path = `${zonePath(row.zone_id)}/dns_records`;
		const records = await request(`${path}?${new URLSearchParams({ "name.exact": row.hostname })}`);
		if (!Array.isArray(records)) throw new errs.ConfigurationError("Cloudflare returned unexpected DNS records.");
		return records;
	};
	const getConfig = async (allowUnconfigured = false) => {
		const response = await api(`${tunnel}/configurations`, { allowMissing: true });
		if (hasManagedToken && response !== null) {
			return managedConfig(response, profile.account_id, profile.tunnel_id, allowUnconfigured);
		}
		const config = response?.result?.config ?? {};
		const ingress = config.ingress ?? [];
		if (!Array.isArray(ingress)) throw unexpectedConfiguration(response.status, config);
		return { config, ingress };
	};
	const putConfig = (config) => request(`${tunnel}/configurations`, { method: "PUT", body: { config } });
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
			const { config, ingress } = await getConfig(rows.length === 0);
			const last = ingress.at(-1);
			const matchesFallback = hasManagedToken
				? isBareFallback(last)
				: !last?.hostname && !last?.path && last?.service === FALLBACK_SERVICE;
			const matchesOwned = hasManagedToken ? isBareOwnedRoute : ownedRoute;
			const validIngress =
				ingress.length === 0 ||
				(matchesFallback &&
					ingress.slice(0, -1).every((route) => rows.some((owned) => matchesOwned(route, owned))));
			if (!validIngress || (hasManagedToken && !hasNoCustomSettings(config))) {
				throw new errs.ValidationError(
					hasManagedToken
						? "Use a dedicated tunnel with a 404 fallback and no manually managed routes or settings."
						: "Use a dedicated tunnel with a 404 fallback and no manually managed routes.",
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
					previous.ingress.at(-1) ?? { service: FALLBACK_SERVICE },
				],
			});
			await request(`${zonePath(row.zone_id)}/dns_records`, {
				method: "POST",
				body: {
					name: row.hostname,
					type: "CNAME",
					content: target,
					proxied: true,
					ttl: 1,
					comment: dnsComment(row.id),
				},
			});
		},
		async unpublish(row) {
			const { config, ingress } = await getConfig();
			const remaining = ingress.filter((route) => !ownedRoute(route, row));
			if (remaining.length !== ingress.length) {
				await putConfig({
					...config,
					ingress: remaining.length ? remaining : [{ service: FALLBACK_SERVICE }],
				});
			}
			for (const record of await listDns(row)) {
				if (
					isHexId(record.id) &&
					record.name === row.hostname &&
					record.type === "CNAME" &&
					record.content === target &&
					record.comment === dnsComment(row.id)
				) {
					await request(`${zonePath(row.zone_id)}/dns_records/${record.id}`, {
						method: "DELETE",
						allowMissing: true,
					});
				}
			}
		},
	};
}

function assertTunnelName(name) {
	if (
		typeof name !== "string" ||
		!name.length ||
		name.length > 255 ||
		name !== name.trim() ||
		/[\p{Cc}\p{Cs}]/u.test(name)
	) {
		throw new errs.ValidationError("Invalid Cloudflare tunnel name.");
	}
}

const usableZone = (zone) => zone?.status === "active" && zone.paused !== true && zone.type !== "internal";
const tunnelAccountMatches = (tunnel, accountId) =>
	tunnel.account_tag === undefined || tunnel.account_tag === accountId;
const isNamedTunnel = (tunnel) => tunnel.tun_type === undefined || tunnel.tun_type === "cfd_tunnel";
const isRemotelyManaged = (tunnel) =>
	tunnel.config_src === "cloudflare" || (tunnel.config_src === undefined && tunnel.remote_config === true);

function isConnectorToken(token, accountId, tunnelId) {
	if (typeof token !== "string" || !token.length || token.length > 4096) return false;
	try {
		// cloudflared parses a base64-encoded TunnelToken with the account, secret and tunnel ID.
		const decoded = Buffer.from(token, "base64");
		if (decoded.toString("base64") !== token) return false;
		const credentials = JSON.parse(decoded.toString("utf8"));
		if (credentials?.a !== accountId || credentials.t !== tunnelId || typeof credentials.s !== "string")
			return false;
		const secret = Buffer.from(credentials.s, "base64");
		return secret.length >= 32 && secret.toString("base64") === credentials.s;
	} catch {
		return false;
	}
}

const emptyOriginRequest = (value) => value === undefined || (isRecord(value) && Object.keys(value).length === 0);

function isBareFallback(rule) {
	if (!isRecord(rule)) return false;
	const { service, hostname = "", path = "", originRequest, ...other } = rule;
	return (
		service === FALLBACK_SERVICE &&
		hostname === "" &&
		path === "" &&
		emptyOriginRequest(originRequest) &&
		Object.keys(other).length === 0
	);
}

function cloudflareManagement(token, fetchImpl = fetch) {
	if (!isBearerToken(token)) throw new errs.ValidationError("Invalid Cloudflare API token.");
	const request = cloudflareApi(token, fetchImpl);
	return {
		async listZones(accountId) {
			if (accountId !== undefined) assertAccountId(accountId);
			const filters =
				accountId === undefined ? { status: "active" } : { status: "active", "account.id": accountId };
			const zones = [];
			for await (const page of listPages(request, "/zones", filters)) {
				for (const zone of page) {
					if (!usableZone(zone)) continue;
					const name = normalizeHostname(zone.name);
					const zoneAccountId = zone.account?.id;
					if (
						!name ||
						!isHexId(zone.id) ||
						!isHexId(zoneAccountId) ||
						(accountId && zoneAccountId !== accountId)
					) {
						continue;
					}
					zones.push({
						name,
						zone_id: zone.id,
						account_id: zoneAccountId,
						account_name:
							typeof zone.account.name === "string" ? zone.account.name.trim().slice(0, 253) : "",
					});
				}
			}
			return zones;
		},
		async verifyZone(accountId, zoneId, domain) {
			assertAccountId(accountId);
			const name = normalizeHostname(domain);
			if (!name) throw new errs.ValidationError("Invalid Cloudflare zone name.");
			const { result: zone } = await request(zonePath(zoneId));
			if (
				!usableZone(zone) ||
				zone.account?.id !== accountId ||
				zone.id !== zoneId ||
				normalizeHostname(zone.name) !== name
			) {
				throw new errs.ValidationError("The domain does not match an active Cloudflare zone in this account.");
			}
		},
		async verifyAccount(accountId) {
			// The list endpoint verifies read access to this account, not the token's write permissions.
			const { result } = await request(`${tunnelCollection(accountId)}?is_deleted=false&page=1&per_page=1`);
			if (
				!Array.isArray(result) ||
				result.some((tunnel) => !isRecord(tunnel) || !tunnelAccountMatches(tunnel, accountId))
			) {
				throw new errs.ConfigurationError("Cloudflare returned an unexpected tunnel list for this account.");
			}
		},
		async findTunnel(accountId, name) {
			assertTunnelName(name);
			let id = null;
			for await (const page of listPages(request, tunnelCollection(accountId), { name, is_deleted: "false" })) {
				for (const tunnel of page) {
					if (
						tunnel?.name !== name ||
						tunnel.deleted_at != null ||
						!isNamedTunnel(tunnel) ||
						!isRemotelyManaged(tunnel)
					) {
						continue;
					}
					if (!isCloudflareTunnelId(tunnel.id) || !tunnelAccountMatches(tunnel, accountId)) {
						throw new errs.ConfigurationError("Cloudflare returned an unexpected matching tunnel.");
					}
					if (id !== null)
						throw new errs.ValidationError("More than one Cloudflare tunnel matches the requested name.");
					id = tunnel.id;
				}
			}
			return id;
		},
		async createTunnel(accountId, name) {
			assertTunnelName(name);
			const { result: tunnel } = await request(tunnelCollection(accountId), {
				method: "POST",
				body: { name, config_src: "cloudflare" },
				createsTunnel: true,
			});
			if (
				!isCloudflareTunnelId(tunnel?.id) ||
				!tunnelAccountMatches(tunnel, accountId) ||
				(tunnel.name !== undefined && tunnel.name !== name) ||
				tunnel.deleted_at != null ||
				!isNamedTunnel(tunnel) ||
				((tunnel.config_src !== undefined || tunnel.remote_config !== undefined) && !isRemotelyManaged(tunnel))
			) {
				throw unknownCreateOutcome();
			}
			return tunnel.id;
		},
		async tunnelToken(accountId, tunnelId) {
			const { result } = await request(`${tunnelPath(accountId, tunnelId)}/token`);
			if (!isConnectorToken(result, accountId, tunnelId)) {
				throw new errs.ConfigurationError("Cloudflare returned an invalid connector token for this tunnel.");
			}
			return result;
		},
		async assertEmptyTunnel(accountId, tunnelId) {
			const path = tunnelPath(accountId, tunnelId);
			const configuration = await request(`${path}/configurations`, { allowMissing: true });
			const settings = configuration && managedConfig(configuration, accountId, tunnelId, true);
			if (!settings || configuration.result?.config === null) {
				// Confirm the tunnel is remotely managed even when it has no configuration.
				const tunnel = await request(path, { allowMissing: true });
				if (tunnel === null) return;
				const { result } = tunnel;
				if (result?.id !== tunnelId || !tunnelAccountMatches(result, accountId) || !isNamedTunnel(result)) {
					throw new errs.ConfigurationError("Cloudflare returned an unexpected tunnel.");
				}
				if (result.deleted_at != null || isRemotelyManaged(result)) return;
				throw new errs.ValidationError("NPM will not delete a locally managed Cloudflare tunnel.");
			}
			const { config, ingress } = settings;
			const emptyIngress = ingress.length === 0 || (ingress.length === 1 && isBareFallback(ingress[0]));
			if (!emptyIngress || !hasNoCustomSettings(config)) {
				throw new errs.ValidationError(
					"NPM will not delete a Cloudflare tunnel with existing routes or settings.",
				);
			}
		},
		async deleteTunnel(accountId, tunnelId) {
			// Callers must check ownership and configuration before deleting. Do not cascade or reset configuration.
			await request(tunnelPath(accountId, tunnelId), { method: "DELETE", allowMissing: true });
		},
	};
}

export {
	aliasFor,
	cloudflareClient,
	cloudflareManagement,
	findZone,
	getCloudflareErrorDebug,
	isCloudflareTunnelId,
	isHexId as isCloudflareAccountId,
	normalizeHostname,
	tokenFor,
};
