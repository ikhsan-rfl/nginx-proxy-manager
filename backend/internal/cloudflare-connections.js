import { randomUUID } from "node:crypto";
import db from "../db.js";
import {
	cloudflareManagement,
	isCloudflareAccountId,
	isCloudflareTunnelId,
	normalizeHostname,
	tokenFor,
} from "../lib/cloudflare.js";
import { openCredential, sealCredential } from "../lib/cloudflare-credentials.js";
import { withCloudflareLock } from "../lib/cloudflare-lock.js";
import { refreshOAuthGrant } from "../lib/cloudflare-oauth.js";
import errs from "../lib/error.js";

const TUNNEL_NAME = /^npm-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
const CONNECTOR_TOKEN = /^[A-Za-z0-9+/_-]+={0,2}$/;
const validToken = (value) => typeof value === "string" && value.length > 0 && value.length <= 8192;
const validBearerToken = (value) => validToken(value) && BEARER_TOKEN.test(value);
const validName = (name) => typeof name === "string" && name.trim().length > 0 && name.length <= 80;
const validId = (id) => Number.isInteger(id) && id > 0 && id <= 2147483647;
const validSealed = (value) => typeof value === "string" && value.length > 0;
const manualContext = (accountId) => `manual:${accountId}`;
const oauthContext = (accountId) => `oauth:${accountId}`;
const connectorContext = (row) => `connector:${row.account_id}:${row.tunnel_id}`;
const identity = ({ id, account_id, tunnel_name }) => ({ id, account_id, tunnel_name });

function checkedInput(input) {
	const name = typeof input?.name === "string" ? input.name.trim() : null;
	const accountId = typeof input?.account_id === "string" ? input.account_id.trim().toLowerCase() : null;
	if (!validName(name) || !isCloudflareAccountId(accountId)) {
		throw new errs.ValidationError(
			"Enter an account name of at most 80 characters and a 32-character hexadecimal Cloudflare account ID.",
		);
	}
	return { name, account_id: accountId };
}

function checkedDomains(value) {
	if (!Array.isArray(value)) return null;
	const names = new Set();
	const ids = new Set();
	const domains = [];
	for (const zone of value) {
		const name = normalizeHostname(zone?.name);
		const zoneId = zone?.zone_id;
		if (!name || !isCloudflareAccountId(zoneId) || names.has(name) || ids.has(zoneId)) return null;
		names.add(name);
		ids.add(zoneId);
		domains.push({ name, zone_id: zoneId });
	}
	return domains;
}

function decode(row) {
	try {
		const domains = checkedDomains(JSON.parse(row.domains));
		if (
			domains &&
			validId(row.id) &&
			validName(row.name) &&
			isCloudflareAccountId(row.account_id) &&
			typeof row.tunnel_name === "string" &&
			TUNNEL_NAME.test(row.tunnel_name) &&
			(row.tunnel_id === null || isCloudflareTunnelId(row.tunnel_id)) &&
			(row.auth_type === "manual" || row.auth_type === "oauth") &&
			(row.api_credential === null || validSealed(row.api_credential)) &&
			(row.connector_credential === null || (row.tunnel_id && validSealed(row.connector_credential)))
		) {
			return { ...row, domains };
		}
	} catch {
		// Do not propagate JSON parser errors containing the stored data.
	}
	throw new errs.ConfigurationError("The saved Cloudflare connection is invalid.");
}

function checkedGrant(value) {
	const { access_token, refresh_token = null, expires_at = null } = value ?? {};
	if (
		!validBearerToken(access_token) ||
		(refresh_token !== null && (!validToken(refresh_token) || /[^ -~]/.test(refresh_token))) ||
		(expires_at !== null && (!Number.isSafeInteger(expires_at) || expires_at < 0))
	) {
		throw new errs.ConfigurationError("Invalid Cloudflare OAuth authorization. Reconnect the account and retry.");
	}
	return { access_token, refresh_token, expires_at };
}

function checkedManualToken(token) {
	if (!validBearerToken(token)) throw new errs.ValidationError("Invalid Cloudflare API token.");
	return token;
}

const manualEnvToken = (accountId) => tokenFor(`CLOUDFLARE_API_TOKEN_${accountId.toUpperCase()}`);

function requireManualEnvToken(accountId) {
	const token = manualEnvToken(accountId);
	if (!token) {
		throw new errs.ConfigurationError(
			"Enter a Cloudflare API token or set the API token environment variable for this account on the server.",
		);
	}
	return token;
}

const publicView = (row) => ({
	id: row.id,
	name: row.name,
	account_id: row.account_id,
	auth_type: row.auth_type,
	domains: row.domains,
	tunnel_id: row.tunnel_id,
	token_configured: Boolean(row.api_credential || (row.auth_type === "manual" && manualEnvToken(row.account_id))),
});

async function write(query) {
	try {
		return await query;
	} catch {
		// Knex errors include bound values, including encrypted credentials.
		throw new errs.InternalError("Could not update the saved Cloudflare connection.");
	}
}

async function discoverDomains(client, accountId, allowEmpty = false) {
	await client.verifyAccount(accountId);
	const zones = await client.listZones(accountId);
	const domains = checkedDomains(zones);
	if (!domains || zones.some((zone) => zone.account_id !== accountId)) {
		throw new errs.ConfigurationError("Cloudflare returned invalid zones for the selected account.");
	}
	if (!allowEmpty && !domains.length) {
		throw new errs.ValidationError("No Cloudflare DNS zones are available for the selected account.");
	}
	return domains;
}

async function findTunnel(client, row) {
	const id = await client.findTunnel(row.account_id, row.tunnel_name);
	if (id === null || isCloudflareTunnelId(id)) return id;
	throw new errs.ConfigurationError("Cloudflare returned an invalid tunnel identifier.");
}

function requireMatchingTunnel(row, remoteId) {
	if (row.tunnel_id !== remoteId) {
		throw new errs.ConfigurationError(
			"The saved Cloudflare tunnel no longer matches the dedicated tunnel for this connection.",
		);
	}
}

function requireProvisioned(row) {
	if (!row.tunnel_id) throw new errs.ValidationError("The Cloudflare connection does not have a provisioned tunnel.");
}

function checkedConnectorToken(token) {
	if (!validToken(token) || !CONNECTOR_TOKEN.test(token)) {
		throw new errs.ConfigurationError("Invalid Cloudflare tunnel connector token.");
	}
	return token;
}

function createConnectionService({
	getDb = db,
	management = cloudflareManagement,
	seal = sealCredential,
	open = openCredential,
	refreshGrant = refreshOAuthGrant,
	now = Date.now,
} = {}) {
	const connections = () => getDb()("cloudflare_connection");

	async function loadConnection(id) {
		if (!validId(id)) throw new errs.ItemNotFoundError();
		const row = await connections().where({ id }).first();
		if (!row) throw new errs.ItemNotFoundError(id);
		return decode(row);
	}

	// Reads that may refresh or backfill credentials share the same per-row lock
	// as reauthorization and deletion. Always reread under the lock.
	async function withConnection(id, operation) {
		if (!validId(id)) throw new errs.ItemNotFoundError();
		return withCloudflareLock(`cloudflare-connection:${id}`, async () => operation(await loadConnection(id)));
	}
	const withReference = (reference, operation) =>
		withConnection(reference?.id, (row) => {
			if (row.account_id !== reference.account_id || row.tunnel_name !== reference.tunnel_name) {
				throw new errs.ItemNotFoundError(row.id);
			}
			return operation(row);
		});

	async function updateConnection(row, changes, expected = {}) {
		if ((await write(connections().where(identity(row)).where(expected).update(changes))) !== 1) {
			throw new errs.ConfigurationError("The Cloudflare connection changed. Please retry.");
		}
	}

	async function insertConnection(input, authType, domains, apiCredential = null) {
		await write(
			connections().insert({
				...input,
				auth_type: authType,
				domains: JSON.stringify(domains),
				tunnel_name: `npm-${randomUUID()}`,
				api_credential: apiCredential,
			}),
		);
		return publicView(decode(await connections().where({ account_id: input.account_id }).first()));
	}

	async function accessToken(row) {
		if (row.auth_type === "manual") {
			if (row.api_credential === null) return requireManualEnvToken(row.account_id);
			const token = await open(row.api_credential, manualContext(row.account_id));
			if (!validBearerToken(token)) {
				throw new errs.ConfigurationError("The saved Cloudflare API token is invalid. Replace it and retry.");
			}
			return token;
		}
		if (!row.api_credential) {
			throw new errs.ConfigurationError(
				"Cloudflare OAuth authorization is missing. Reconnect the account and retry.",
			);
		}
		const context = oauthContext(row.account_id);
		const grant = checkedGrant(await open(row.api_credential, context));
		if (grant.expires_at === null || grant.expires_at > now()) return grant.access_token;
		if (!grant.refresh_token) {
			throw new errs.ConfigurationError(
				"Cloudflare OAuth authorization expired. Reconnect the account and retry.",
			);
		}
		const refreshed = checkedGrant(await refreshGrant(grant));
		if (refreshed.expires_at !== null && refreshed.expires_at <= now()) {
			throw new errs.ConfigurationError(
				"Cloudflare OAuth authorization expired. Reconnect the account and retry.",
			);
		}
		await updateConnection(
			row,
			{ api_credential: await seal(refreshed, context) },
			{ auth_type: "oauth", api_credential: row.api_credential },
		);
		return refreshed.access_token;
	}

	async function fetchConnectorToken(row, client) {
		const token = checkedConnectorToken(await client.tunnelToken(row.account_id, row.tunnel_id));
		const sealed = await seal(token, connectorContext(row));
		await updateConnection(
			row,
			{ connector_credential: sealed },
			{ tunnel_id: row.tunnel_id, connector_credential: null },
		);
		return token;
	}

	async function listConnections() {
		return (await connections().orderBy("id")).map((row) => publicView(decode(row)));
	}

	async function addManualConnection(input) {
		const profile = checkedInput(input);
		if (await connections().where({ account_id: profile.account_id }).first("id")) {
			throw new errs.ValidationError("A managed connection already exists for this Cloudflare account.");
		}
		const { api_token } = input;
		const token =
			api_token === undefined ? requireManualEnvToken(profile.account_id) : checkedManualToken(api_token);
		const domains = await discoverDomains(management(token), profile.account_id);
		const apiCredential = api_token === undefined ? null : await seal(token, manualContext(profile.account_id));
		return insertConnection(profile, "manual", domains, apiCredential);
	}

	function replaceManualToken(id, input) {
		return withConnection(id, async (row) => {
			if (row.auth_type !== "manual") {
				throw new errs.ValidationError("API tokens can only be replaced for manual Cloudflare connections.");
			}
			const token = checkedManualToken(input?.api_token);
			const domains = await discoverDomains(management(token), row.account_id);
			const apiCredential = await seal(token, manualContext(row.account_id));
			await updateConnection(
				row,
				{ domains: JSON.stringify(domains), api_credential: apiCredential },
				{ auth_type: "manual", api_credential: row.api_credential },
			);
			return publicView({ ...row, domains, api_credential: apiCredential });
		});
	}

	async function saveOAuthConnection(input, value) {
		const profile = checkedInput(input);
		const accountId = profile.account_id;
		const existing = await connections().where({ account_id: accountId }).first("id");
		const save = async (row) => {
			if (row && (row.account_id !== accountId || row.auth_type !== "oauth")) {
				throw new errs.ValidationError(
					"Only an existing OAuth connection for this account can be reauthorized.",
				);
			}
			const grant = checkedGrant(value);
			const client = management(grant.access_token);
			// A reconnect can restore tunnel cleanup even if a zone has been removed.
			const domains = await discoverDomains(client, accountId, Boolean(row));
			if (row?.tunnel_id) await findTunnel(client, row);
			const apiCredential = await seal(grant, oauthContext(accountId));
			if (!row) return insertConnection(profile, "oauth", domains, apiCredential);
			await updateConnection(
				row,
				{ name: profile.name, domains: JSON.stringify(domains), api_credential: apiCredential },
				{ auth_type: "oauth", api_credential: row.api_credential },
			);
			return publicView({ ...row, name: profile.name, domains, api_credential: apiCredential });
		};
		return existing ? withConnection(existing.id, save) : save(null);
	}

	function refreshConnection(id) {
		return withConnection(id, async (row) => {
			const domains = await discoverDomains(management(await accessToken(row)), row.account_id);
			if (JSON.stringify(domains) !== JSON.stringify(row.domains)) {
				await updateConnection(row, { domains: JSON.stringify(domains) });
			}
			return publicView({ ...row, domains });
		});
	}

	function connectionProfile(reference) {
		return withReference(reference, async (row) => {
			requireProvisioned(row);
			return { account_id: row.account_id, tunnel_id: row.tunnel_id, token: await accessToken(row) };
		});
	}

	function verifyConnectionZone(reference, zone) {
		return withReference(reference, async (row) => {
			const stored = row.domains.find(({ name, zone_id }) => name === zone?.name && zone_id === zone?.zone_id);
			if (!stored)
				throw new errs.ValidationError("The selected zone is no longer configured for this connection.");
			await management(await accessToken(row)).verifyZone(row.account_id, stored.zone_id, stored.name);
		});
	}

	function ensureTunnel(reference) {
		return withReference(reference, async (row) => {
			const client = management(await accessToken(row));
			let tunnelId = await findTunnel(client, row);
			if (row.tunnel_id) {
				requireMatchingTunnel(row, tunnelId);
			} else {
				if (!tunnelId) {
					try {
						tunnelId = await client.createTunnel(row.account_id, row.tunnel_name);
						if (!isCloudflareTunnelId(tunnelId))
							throw new errs.ConfigurationError("Cloudflare returned an invalid tunnel identifier.");
					} catch (err) {
						// A failed response may follow a successful POST. Reconcile only the
						// name reserved before the write. A later retry uses the same name.
						tunnelId = await findTunnel(client, row);
						if (!tunnelId) throw err;
					}
				}
				await updateConnection(row, { tunnel_id: tunnelId }, { tunnel_id: null });
			}
			if (row.connector_credential === null) await fetchConnectorToken({ ...row, tunnel_id: tunnelId }, client);
			// An expired OAuth grant may have been replaced on disk by accessToken().
			return loadConnection(row.id);
		});
	}

	function connectorToken(reference) {
		return withReference(reference, async (row) => {
			requireProvisioned(row);
			if (row.connector_credential !== null) {
				return checkedConnectorToken(await open(row.connector_credential, connectorContext(row)));
			}
			const client = management(await accessToken(row));
			requireMatchingTunnel(row, await findTunnel(client, row));
			return fetchConnectorToken(row, client);
		});
	}

	function deleteConnection(id, stop) {
		return withConnection(id, async (row) => {
			if (await getDb()("cloudflare_publication").where({ connection_id: id }).first("id")) {
				throw new errs.ValidationError(
					"Unpublish the domains on this Cloudflare connection before deleting it.",
				);
			}
			const client = management(await accessToken(row));
			// Discover a tunnel created before an interrupted request recorded its ID.
			const tunnelId = row.tunnel_id ?? (await findTunnel(client, row));
			if (tunnelId) await client.assertEmptyTunnel(row.account_id, tunnelId);
			await stop?.(row);
			if (tunnelId) await client.deleteTunnel(row.account_id, tunnelId);
			await write(connections().where(identity(row)).del());
		});
	}

	return {
		addManualConnection,
		connectionProfile,
		connectorToken,
		deleteConnection,
		ensureTunnel,
		listConnections,
		loadConnection,
		refreshConnection,
		replaceManualToken,
		saveOAuthConnection,
		verifyConnectionZone,
	};
}

const {
	addManualConnection,
	connectionProfile,
	connectorToken,
	deleteConnection,
	ensureTunnel,
	listConnections,
	loadConnection,
	refreshConnection,
	replaceManualToken,
	saveOAuthConnection,
	verifyConnectionZone,
} = createConnectionService();

export {
	addManualConnection,
	connectionProfile,
	connectorToken,
	createConnectionService,
	deleteConnection,
	ensureTunnel,
	listConnections,
	loadConnection,
	refreshConnection,
	replaceManualToken,
	saveOAuthConnection,
	verifyConnectionZone,
};
