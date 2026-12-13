import { createHash, randomBytes } from "node:crypto";
import { cloudflareManagement, normalizeHostname } from "./cloudflare.js";
import errs from "./error.js";

const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const DEFAULT_SCOPES = "dns.read dns.write zone.read teams-connectors.write teams-connectors.read";
const CALLBACK_URI = /^https?:\/\/[^/?#@\\\s]+\/api\/cloudflare\/oauth\/callback$/;
const FLOW_ID = /^[A-Za-z0-9_-]{43}$/;
const AUTHORIZATION_CODE = /^[!-~]{1,2048}$/;
const RESOURCE_ID = /^[a-f0-9]{32}$/;
const BEARER = /^[A-Za-z0-9._~+/-]+=*$/;
const FLOW_TTL = 5 * 60_000;
const MAX_FLOWS = 128;
const MAX_ZONES = 5_000;
const MAX_TOKEN_LENGTH = 8_192;
const MAX_TOKEN_BODY = 64 * 1_024;

const validString = (value, pattern) => typeof value === "string" && pattern.test(value);
const visible = (value, max) =>
	typeof value === "string" && value.length > 0 && value.length <= max && !/[^ -~]/.test(value);
const capability = () => randomBytes(32).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");

function readConfig(env) {
	const clientId = env.CLOUDFLARE_OAUTH_CLIENT_ID ?? "";
	const clientSecret = env.CLOUDFLARE_OAUTH_CLIENT_SECRET ?? "";
	const redirectUri = env.CLOUDFLARE_OAUTH_REDIRECT_URI ?? "";
	const configuredScopes = env.CLOUDFLARE_OAUTH_SCOPES?.trim() ?? DEFAULT_SCOPES;
	if (
		!visible(clientId, 256) ||
		clientId.includes(" ") ||
		(clientSecret !== "" && (!visible(clientSecret, 2_048) || !clientSecret.trim())) ||
		!visible(redirectUri, 2_048) ||
		!CALLBACK_URI.test(redirectUri) ||
		!visible(configuredScopes, 2_048) ||
		/["\\]/.test(configuredScopes)
	) {
		return null;
	}
	try {
		const uri = new URL(redirectUri);
		const allowedProtocol =
			uri.protocol === "https:" || (uri.protocol === "http:" && env.CLOUDFLARE_OAUTH_ALLOW_HTTP === "true");
		if (!allowedProtocol || !uri.hostname || uri.username || uri.password) return null;
	} catch {
		return null;
	}
	// Treat scope tokens as opaque to the app; Cloudflare validates the registration.
	const scopes = [...new Set(configuredScopes.split(/ +/))];
	return { clientId, clientSecret, redirectUri, scope: scopes.join(" ") };
}

function sessionKey(sessionToken) {
	if (typeof sessionToken !== "string" || !sessionToken || sessionToken.length > 16_384) {
		throw new errs.ValidationError("A current administrator session is required for Cloudflare OAuth.");
	}
	return sha256(sessionToken);
}

async function readTokenBody(response) {
	if (!response.body) throw new Error();
	const chunks = [];
	let length = 0;
	for await (const chunk of response.body) {
		if (!chunk.byteLength) continue;
		length += chunk.byteLength;
		if (length > MAX_TOKEN_BODY) throw new Error();
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
}

const formEncode = (value) => new URLSearchParams({ v: value }).toString().slice(2);

async function requestGrant(config, fields, fetchImpl, now, previousRefreshToken = null) {
	const form = new URLSearchParams(fields);
	const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	if (config.clientSecret) {
		const credentials = `${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`;
		headers.Authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
	} else {
		form.set("client_id", config.clientId);
	}

	let payload;
	try {
		const response = await fetchImpl(TOKEN_URL, {
			method: "POST",
			body: form.toString(),
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error();
		}
		payload = await readTokenBody(response);
	} catch {
		throw new errs.ConfigurationError(
			"Cloudflare OAuth token request failed. Check the client settings and reconnect.",
		);
	}

	const { access_token, refresh_token, expires_in, token_type } = payload ?? {};
	let expires_at = null;
	if (Number.isSafeInteger(expires_in) && expires_in >= 0) expires_at = now() + expires_in * 1_000;
	if (
		payload?.error ||
		typeof token_type !== "string" ||
		token_type.toLowerCase() !== "bearer" ||
		!visible(access_token, MAX_TOKEN_LENGTH) ||
		!BEARER.test(access_token) ||
		(refresh_token !== undefined && !visible(refresh_token, MAX_TOKEN_LENGTH)) ||
		(expires_in !== undefined && !Number.isSafeInteger(expires_at))
	) {
		throw new errs.ConfigurationError("Cloudflare returned an invalid OAuth token response. Reconnect Cloudflare.");
	}
	return { access_token, refresh_token: refresh_token ?? previousRefreshToken, expires_at };
}

function groupAccounts(zones) {
	if (!Array.isArray(zones) || zones.length > MAX_ZONES) throw new Error();
	const accounts = new Map();
	const seen = new Set();
	for (const zone of zones) {
		const { account_id, account_name, zone_id } = zone ?? {};
		const name = normalizeHostname(zone?.name);
		if (!name || !validString(account_id, RESOURCE_ID) || !validString(zone_id, RESOURCE_ID) || seen.has(zone_id)) {
			continue;
		}
		seen.add(zone_id);
		if (!accounts.has(account_id)) {
			const accountName = typeof account_name === "string" ? account_name.trim().slice(0, 80) : "";
			accounts.set(account_id, { account_id, name: accountName || account_id, domains: [] });
		}
		accounts.get(account_id).domains.push({ name, zone_id });
	}
	return [...accounts.values()];
}

function createCloudflareOAuth({ env = process.env, fetchImpl = (...args) => fetch(...args), now = Date.now } = {}) {
	// One active operation per exact admin JWT. Only its digest is retained here;
	// neither the JWT nor any provider credentials travel with the browser state.
	const flows = new Map();
	const oauthConfigured = () => Boolean(readConfig(env));
	const requireConfig = () => {
		const config = readConfig(env);
		if (!config) throw new errs.ConfigurationError("Cloudflare OAuth is not configured on this server.");
		return config;
	};
	const removeFlow = (session, flow) => {
		if (flows.get(session) !== flow) return;
		clearTimeout(flow.timer);
		flow.controller?.abort();
		flows.delete(session);
	};
	const currentFlow = (session) => {
		const flow = flows.get(session);
		if (flow && flow.expiresAt <= now()) {
			removeFlow(session, flow);
			return undefined;
		}
		return flow;
	};
	const putFlow = (session, data) => {
		const previous = flows.get(session);
		if (previous) removeFlow(session, previous);
		const flow = { ...data, expiresAt: now() + FLOW_TTL };
		flow.timer = setTimeout(() => removeFlow(session, flow), FLOW_TTL).unref();
		flows.set(session, flow);
	};

	function startOAuth(sessionToken) {
		const config = requireConfig();
		const session = sessionKey(sessionToken);
		if (currentFlow(session)?.phase === "exchanging") {
			throw new errs.ValidationError("A Cloudflare OAuth authorization is already being completed.");
		}
		for (const key of flows.keys()) currentFlow(key);
		if (!flows.has(session) && flows.size >= MAX_FLOWS) {
			throw new errs.ValidationError("Too many pending Cloudflare OAuth requests. Try again later.");
		}

		const state = capability();
		const verifier = capability();
		const url = new URL(AUTHORIZE_URL);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: config.clientId,
			redirect_uri: config.redirectUri,
			scope: config.scope,
			state,
			code_challenge: sha256(verifier),
			code_challenge_method: "S256",
		}).toString();
		putFlow(session, { phase: "pending", state, verifier, config });
		return { authorization_url: url.href };
	}

	async function completeOAuth(sessionToken, completion) {
		const session = sessionKey(sessionToken);
		const { state, code } = completion ?? {};
		if (!validString(state, FLOW_ID) || !validString(code, AUTHORIZATION_CODE)) {
			throw new errs.ValidationError("Invalid Cloudflare OAuth callback.");
		}
		const flow = currentFlow(session);
		if (flow?.phase !== "pending" || flow.state !== state) {
			throw new errs.ValidationError("Cloudflare OAuth state is invalid or expired. Start again.");
		}
		// Claim before awaiting so only one request can exchange the code.
		flow.phase = "exchanging";
		flow.controller = new AbortController();
		const completionSignal = AbortSignal.any([flow.controller.signal, AbortSignal.timeout(30_000)]);
		const fetchForCompletion = (url, options) =>
			fetchImpl(url, {
				...options,
				signal: options.signal ? AbortSignal.any([completionSignal, options.signal]) : completionSignal,
			});
		try {
			const grant = await requestGrant(
				flow.config,
				{
					grant_type: "authorization_code",
					code,
					redirect_uri: flow.config.redirectUri,
					code_verifier: flow.verifier,
				},
				fetchForCompletion,
				now,
			);
			let accounts;
			try {
				accounts = groupAccounts(
					await cloudflareManagement(grant.access_token, fetchForCompletion).listZones(),
				);
			} catch {
				throw new errs.ConfigurationError(
					"Could not list Cloudflare zones with this authorization. Check the scopes.",
				);
			}
			if (!accounts.length) {
				throw new errs.ConfigurationError(
					"This Cloudflare authorization has no available zones. Check the account and scopes.",
				);
			}
			if (currentFlow(session) !== flow) {
				throw new errs.ValidationError("Cloudflare OAuth state expired. Start again.");
			}

			const selection_id = capability();
			const choices = new Map(accounts.map(({ account_id, name }) => [account_id, name]));
			putFlow(session, { phase: "selection", selection_id, choices, grant });
			return { selection_id, accounts };
		} finally {
			removeFlow(session, flow);
		}
	}

	function takeOAuthSelection(sessionToken, selection) {
		const session = sessionKey(sessionToken);
		const { selection_id, account_id } = selection ?? {};
		const flow = currentFlow(session);
		if (!validString(selection_id, FLOW_ID) || flow?.phase !== "selection" || flow.selection_id !== selection_id) {
			throw new errs.ValidationError("Cloudflare OAuth account selection is invalid or expired. Start again.");
		}
		const name = flow.choices.get(account_id);
		if (!name) throw new errs.ValidationError("Select a Cloudflare account available to this authorization.");
		removeFlow(session, flow);
		return { name, account_id, grant: flow.grant };
	}

	async function refreshOAuthGrant(grant) {
		const config = requireConfig();
		const refresh_token = grant?.refresh_token;
		if (!visible(refresh_token, MAX_TOKEN_LENGTH)) {
			throw new errs.ConfigurationError("Cloudflare OAuth has no refresh token. Reconnect Cloudflare.");
		}
		return requestGrant(config, { grant_type: "refresh_token", refresh_token }, fetchImpl, now, refresh_token);
	}

	return { oauthConfigured, startOAuth, completeOAuth, takeOAuthSelection, refreshOAuthGrant };
}

const { oauthConfigured, startOAuth, completeOAuth, takeOAuthSelection, refreshOAuthGrant } = createCloudflareOAuth();

export { completeOAuth, createCloudflareOAuth, oauthConfigured, refreshOAuthGrant, startOAuth, takeOAuthSelection };
