import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createCloudflareOAuth } from "../lib/cloudflare-oauth.js";

const CALLBACK = "https://admin.example.test:8443/api/cloudflare/oauth/callback";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const ZONES_PATH = "/client/v4/zones";
const SESSION = "unit.test.admin-session";
const ANOTHER_SESSION = "unit.test.other-admin-session";
const ACCOUNT_A = "a".repeat(32);
const ACCOUNT_B = "b".repeat(32);
const ZONE_A = "c".repeat(32);
const ZONE_B = "d".repeat(32);
const ZONE_C = "e".repeat(32);
const ACCESS_TOKEN = "unit-test-access";
const REFRESH_TOKEN = "unit-test-refresh";
const NOW = 1_700_000_000_000;
const DEFAULT_ENV = {
	CLOUDFLARE_OAUTH_CLIENT_ID: "unit-test-client-id",
	CLOUDFLARE_OAUTH_REDIRECT_URI: CALLBACK,
};
const ENV = { ...DEFAULT_ENV, CLOUDFLARE_OAUTH_SCOPES: "zone.read offline_access" };

const tokenResponse = (fields = {}) => {
	return Response.json({ access_token: ACCESS_TOKEN, token_type: "bearer", ...fields });
};
const zone = (id, name, accountId, accountName) => ({
	id,
	name,
	status: "active",
	account: { id: accountId, name: accountName },
});
const zoneResponse = (zones) =>
	Response.json({
		success: true,
		result: zones,
		result_info: { count: zones.length, page: 1, per_page: 50, total_count: zones.length, total_pages: 1 },
	});
const exampleZone = zone(ZONE_A, "example.com", ACCOUNT_A, "Account A");
const authorization = (oauth, session = SESSION) => new URL(oauth.startOAuth(session).authorization_url);
const start = (oauth, session = SESSION) => ({
	state: authorization(oauth, session).searchParams.get("state"),
	code: "code",
});

function mockOAuth(replies, options = {}) {
	const calls = [];
	const oauth = createCloudflareOAuth({
		env: ENV,
		now: () => NOW,
		...options,
		fetchImpl: async (url, request) => {
			calls.push({ url: String(url), ...request });
			const reply = replies.shift();
			assert(reply, "unexpected Cloudflare request");
			return typeof reply === "function" ? reply() : reply;
		},
	});
	return { oauth, calls };
}

test("OAuth is opt-in and accepts only an explicitly configured exact HTTPS callback", () => {
	assert.equal(createCloudflareOAuth({ env: {} }).oauthConfigured(), false);
	assert.equal(createCloudflareOAuth({ env: ENV }).oauthConfigured(), true);
	for (const url of [
		"http://localhost/api/cloudflare/oauth/callback",
		"http://127.0.0.1/api/cloudflare/oauth/callback",
		"http://192.168.1.2/api/cloudflare/oauth/callback",
		"https://operator@admin.example.test/api/cloudflare/oauth/callback",
		"https://@admin.example.test/api/cloudflare/oauth/callback",
		"https://admin.example.test:invalid/api/cloudflare/oauth/callback",
		"https://admin.example.test/other/../api/cloudflare/oauth/callback",
		`${CALLBACK}?`,
		`${CALLBACK}#`,
		`${CALLBACK}/`,
	]) {
		const oauth = createCloudflareOAuth({ env: { ...DEFAULT_ENV, CLOUDFLARE_OAUTH_REDIRECT_URI: url } });
		assert.equal(oauth.oauthConfigured(), false, url);
		assert.throws(() => oauth.startOAuth(SESSION), /not configured/);
	}
	for (const scope of ["", "zone.read\toffline_access", '"dns.write"', "zone\\read"]) {
		assert.equal(
			createCloudflareOAuth({ env: { ...ENV, CLOUDFLARE_OAUTH_SCOPES: scope } }).oauthConfigured(),
			false,
		);
	}
	assert.equal(
		createCloudflareOAuth({
			env: { ...ENV, CLOUDFLARE_OAUTH_SCOPES: "zone:read dns.write offline_access" },
		}).oauthConfigured(),
		true,
	);
});

test("an explicit HTTP opt-in preserves the callback and PKCE checks", async () => {
	const redirect = "http://192.168.1.2:81/api/cloudflare/oauth/callback";
	const env = { ...DEFAULT_ENV, CLOUDFLARE_OAUTH_REDIRECT_URI: redirect, CLOUDFLARE_OAUTH_ALLOW_HTTP: "true" };
	for (const value of ["false", "1", "TRUE"]) {
		const oauth = createCloudflareOAuth({ env: { ...env, CLOUDFLARE_OAUTH_ALLOW_HTTP: value } });
		assert.equal(oauth.oauthConfigured(), false);
	}
	for (const uri of [
		`${redirect}?x=1`,
		`${redirect}#fragment`,
		`${redirect}/`,
		redirect.replace("http:", "ftp:"),
		redirect.replace("//", "//admin@"),
	]) {
		const oauth = createCloudflareOAuth({ env: { ...env, CLOUDFLARE_OAUTH_REDIRECT_URI: uri } });
		assert.equal(oauth.oauthConfigured(), false);
	}

	const { oauth, calls } = mockOAuth([tokenResponse(), zoneResponse([exampleZone])], { env });
	assert.equal(oauth.oauthConfigured(), true);
	const url = authorization(oauth);
	assert.equal(url.searchParams.get("redirect_uri"), redirect);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	await oauth.completeOAuth(SESSION, { state: url.searchParams.get("state"), code: "code" });
	const form = new URLSearchParams(calls[0].body);
	assert.equal(calls[0].url, TOKEN_URL);
	assert.equal(form.get("redirect_uri"), redirect);
	assert.equal(
		createHash("sha256").update(form.get("code_verifier")).digest("base64url"),
		url.searchParams.get("code_challenge"),
	);
});

test("OAuth defaults to zone, DNS, and connector scopes when no override is configured", () => {
	const oauth = createCloudflareOAuth({ env: DEFAULT_ENV });
	assert.equal(oauth.oauthConfigured(), true);
	assert.equal(
		authorization(oauth).searchParams.get("scope"),
		"dns.read dns.write zone.read teams-connectors.write teams-connectors.read",
	);
});

test("public OAuth sends S256 and uses the bearer grant only on the server", async () => {
	const { oauth, calls } = mockOAuth([
		tokenResponse({ refresh_token: REFRESH_TOKEN, expires_in: 60 }),
		zoneResponse([
			exampleZone,
			zone(ZONE_B, "example.net", ACCOUNT_B, "Account B"),
			zone(ZONE_C, "example.org", ACCOUNT_A, "Account A"),
		]),
	]);
	const url = authorization(oauth);
	const state = url.searchParams.get("state");
	assert.equal(`${url.origin}${url.pathname}`, "https://dash.cloudflare.com/oauth2/auth");
	assert.deepEqual([...url.searchParams.keys()].sort(), [
		"client_id",
		"code_challenge",
		"code_challenge_method",
		"redirect_uri",
		"response_type",
		"scope",
		"state",
	]);
	assert.equal(url.searchParams.get("client_id"), ENV.CLOUDFLARE_OAUTH_CLIENT_ID);
	assert.equal(url.searchParams.get("redirect_uri"), CALLBACK);
	assert.equal(url.searchParams.get("response_type"), "code");
	assert.equal(url.searchParams.get("scope"), ENV.CLOUDFLARE_OAUTH_SCOPES);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.match(state, /^[A-Za-z0-9_-]{43}$/);
	assert(!url.href.includes(SESSION));
	assert.equal(calls.length, 0);

	const code = "opaque.+/%#&=";
	const selection = await oauth.completeOAuth(SESSION, { state, code });
	assert.equal(calls.length, 2);
	const [exchange, listZones] = calls;
	assert.equal(exchange.url, TOKEN_URL);
	assert.equal(exchange.method, "POST");
	assert.equal(exchange.redirect, "error");
	assert.equal(exchange.headers["Content-Type"], "application/x-www-form-urlencoded");
	assert.equal(exchange.headers.Authorization, undefined);
	assert(exchange.signal instanceof AbortSignal);
	const { code_verifier, ...body } = Object.fromEntries(new URLSearchParams(exchange.body));
	assert.deepEqual(body, {
		grant_type: "authorization_code",
		client_id: ENV.CLOUDFLARE_OAUTH_CLIENT_ID,
		redirect_uri: CALLBACK,
		code,
	});
	assert.match(code_verifier, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(
		createHash("sha256").update(code_verifier).digest("base64url"),
		url.searchParams.get("code_challenge"),
	);
	assert.equal(new URL(listZones.url).origin, "https://api.cloudflare.com");
	assert.equal(new URL(listZones.url).pathname, ZONES_PATH);
	assert.equal(listZones.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
	assert.equal(listZones.redirect, "error");
	assert.match(selection.selection_id, /^[A-Za-z0-9_-]{43}$/);
	assert.deepEqual(selection.accounts, [
		{
			account_id: ACCOUNT_A,
			name: "Account A",
			domains: [
				{ name: "example.com", zone_id: ZONE_A },
				{ name: "example.org", zone_id: ZONE_C },
			],
		},
		{ account_id: ACCOUNT_B, name: "Account B", domains: [{ name: "example.net", zone_id: ZONE_B }] },
	]);
	assert.deepEqual(Object.keys(selection).sort(), ["accounts", "selection_id"]);
	assert.throws(
		() => oauth.takeOAuthSelection(ANOTHER_SESSION, { ...selection, account_id: ACCOUNT_B }),
		/invalid or expired/,
	);
	assert.throws(
		() => oauth.takeOAuthSelection(SESSION, { ...selection, account_id: ZONE_A }),
		/available to this authorization/,
	);
	assert.deepEqual(oauth.takeOAuthSelection(SESSION, { ...selection, account_id: ACCOUNT_B }), {
		account_id: ACCOUNT_B,
		name: "Account B",
		grant: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_at: NOW + 60_000 },
	});
	assert.throws(
		() => oauth.takeOAuthSelection(SESSION, { ...selection, account_id: ACCOUNT_B }),
		/invalid or expired/,
	);
});

test("confidential OAuth uses client_secret_basic for code exchange and refresh", async () => {
	const secret = "mock:secret + punctuation";
	const { oauth, calls } = mockOAuth(
		[
			tokenResponse({ refresh_token: REFRESH_TOKEN, expires_in: 60 }),
			zoneResponse([exampleZone]),
			tokenResponse({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 90 }),
			tokenResponse({ access_token: "final-access" }),
		],
		{ env: { ...ENV, CLOUDFLARE_OAUTH_CLIENT_SECRET: secret } },
	);
	const url = authorization(oauth);
	assert(!url.href.includes(secret));
	const { selection_id } = await oauth.completeOAuth(SESSION, { state: url.searchParams.get("state"), code: "code" });
	const { grant } = oauth.takeOAuthSelection(SESSION, { selection_id, account_id: ACCOUNT_A });
	const rotated = await oauth.refreshOAuthGrant(grant);
	assert.deepEqual(rotated, {
		access_token: "rotated-access",
		refresh_token: "rotated-refresh",
		expires_at: NOW + 90_000,
	});
	assert.deepEqual(await oauth.refreshOAuthGrant(rotated), {
		access_token: "final-access",
		refresh_token: "rotated-refresh",
		expires_at: null,
	});
	for (const call of [calls[0], calls[2], calls[3]]) {
		assert.equal(call.url, TOKEN_URL);
		const credentials = Buffer.from(call.headers.Authorization.slice(6), "base64").toString("utf8");
		assert.equal(credentials, "unit-test-client-id:mock%3Asecret+%2B+punctuation");
		const form = new URLSearchParams(call.body);
		assert.equal(form.has("client_id"), false);
		assert.equal(form.has("client_secret"), false);
	}
	assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[2].body)), {
		grant_type: "refresh_token",
		refresh_token: REFRESH_TOKEN,
	});
	await assert.rejects(oauth.refreshOAuthGrant({ refresh_token: null }), /no refresh token/);
	assert.equal(calls.length, 4);
});

test("state is tied to the original session and only one request may exchange the code", async () => {
	const { promise, resolve } = Promise.withResolvers();
	const { oauth, calls } = mockOAuth([promise, zoneResponse([exampleZone])]);
	const first = start(oauth);
	const next = start(oauth);
	await assert.rejects(oauth.completeOAuth(SESSION, first), /state is invalid or expired/);
	await assert.rejects(oauth.completeOAuth(ANOTHER_SESSION, next), /state is invalid or expired/);
	for (const code of [[], "", " ", "not printable\n", "x".repeat(2049)]) {
		await assert.rejects(oauth.completeOAuth(SESSION, { ...next, code }), /Invalid Cloudflare OAuth callback/);
	}
	assert.equal(calls.length, 0);
	const completing = oauth.completeOAuth(SESSION, next);
	await assert.rejects(oauth.completeOAuth(SESSION, next), /state is invalid or expired/);
	assert.throws(() => start(oauth), /already being completed/);
	assert.equal(calls.length, 1);
	resolve(tokenResponse());
	const { selection_id } = await completing;
	await assert.rejects(oauth.completeOAuth(SESSION, next), /state is invalid or expired/);
	assert.deepEqual(oauth.takeOAuthSelection(SESSION, { selection_id, account_id: ACCOUNT_A }).grant, {
		access_token: ACCESS_TOKEN,
		refresh_token: null,
		expires_at: null,
	});
	assert.equal(calls.length, 2);
});

test("states and selections expire, and pending authorizations are bounded", async () => {
	let now = NOW;
	const { oauth, calls } = mockOAuth([tokenResponse(), zoneResponse([exampleZone])], { now: () => now });
	const expired = start(oauth);
	for (let i = 0; i < 127; i++) start(oauth, `admin-session-${i}`);
	assert.throws(() => start(oauth, ANOTHER_SESSION), /Too many pending/);
	now += 5 * 60_000;
	await assert.rejects(oauth.completeOAuth(SESSION, expired), /state is invalid or expired/);
	assert.equal(calls.length, 0);
	const current = start(oauth);
	const { selection_id } = await oauth.completeOAuth(SESSION, current);
	now += 5 * 60_000;
	assert.throws(
		() => oauth.takeOAuthSelection(SESSION, { selection_id, account_id: ACCOUNT_A }),
		/invalid or expired/,
	);
});

test("provider errors and oversized or invalid token responses do not expose provider payloads", async () => {
	const sensitive = "test-only-sensitive-provider-details";
	const { oauth, calls } = mockOAuth([
		Response.json({ error: sensitive }, { status: 400 }),
		Response.json({ access_token: sensitive.repeat(4096), token_type: "Bearer" }),
		tokenResponse({ expires_in: sensitive }),
		tokenResponse(),
		Response.json({ success: false, errors: [{ message: sensitive }] }, { status: 403 }),
	]);
	for (const expected of [
		/token request failed/,
		/token request failed/,
		/invalid OAuth token response/,
		/Could not list Cloudflare zones/,
	]) {
		const completion = start(oauth);
		await assert.rejects(oauth.completeOAuth(SESSION, completion), (err) => {
			assert.match(err.message, expected);
			assert(!err.message.includes(sensitive));
			assert.equal(err.cause, undefined);
			assert.equal(err.previous, undefined);
			return true;
		});
		await assert.rejects(oauth.completeOAuth(SESSION, completion), /state is invalid or expired/);
	}
	assert.equal(calls.length, 5);
});
