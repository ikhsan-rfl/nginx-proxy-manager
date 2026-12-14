import assert from "node:assert/strict";
import test from "node:test";
import {
	aliasFor,
	cloudflareClient,
	cloudflareManagement,
	findZone,
	getCloudflareErrorDebug,
	normalizeHostname,
} from "../lib/cloudflare.js";
import { tunnelOrigin } from "../lib/cloudflare-ingress.js";

const profile = {
	account_id: "a".repeat(32),
	tunnel_id: "00000000-0000-4000-8000-000000000001",
	token_environment: "CLOUDFLARE_API_TOKEN_TEST",
	domains: [{ name: "example.com", zone_id: "b".repeat(32) }],
};
const row = { id: "00000000-0000-4000-8000-000000000002", hostname: "photo.example.com", zone_id: "b".repeat(32) };
const fallback = { service: "http_status:404" };
const configRoute = {
	hostname: row.hostname,
	service: "http://127.0.0.1:9180",
	originRequest: { httpHostHeader: aliasFor(row.id) },
};
const record = {
	id: "c".repeat(32),
	name: row.hostname,
	type: "CNAME",
	content: `${profile.tunnel_id}.cfargotunnel.com`,
	comment: `Nginx Proxy Manager tunnel ${row.id}`,
};

function api(replies, managed = false) {
	const token = managed ? "test_bearer+/=" : "unit_test_only";
	const calls = [];
	const fake = async (url, options) => {
		assert.match(url, /^https:\/\/api\.cloudflare\.com\/client\/v4\//);
		assert.equal(options.redirect, "error");
		assert.equal(options.headers.Authorization, `Bearer ${token}`);
		calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
		assert(replies.length, "Unexpected network call");
		const reply = replies.shift();
		return reply instanceof Response ? reply : Response.json({ success: true, result: reply });
	};
	if (managed) {
		return {
			client: cloudflareClient({ ...profile, token }, fake),
			management: cloudflareManagement(token, fake),
			calls,
		};
	}
	const original = process.env[profile.token_environment];
	process.env[profile.token_environment] = token;
	try {
		return { client: cloudflareClient(profile, fake), calls };
	} finally {
		if (original === undefined) delete process.env[profile.token_environment];
		else process.env[profile.token_environment] = original;
	}
}

test("named tunnels need no feature flag but keep their port reserved", (t) => {
	for (const key of ["CLOUDFLARE_NAMED_TUNNELS", "NPM_ADMIN_PORT"]) {
		const previous = process.env[key];
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
		delete process.env[key];
	}

	assert.equal(tunnelOrigin(), "http://127.0.0.1:9180");

	process.env.CLOUDFLARE_NAMED_TUNNELS = "false";
	process.env.NPM_ADMIN_PORT = "81";
	assert.equal(tunnelOrigin(), "http://127.0.0.1:9180");

	process.env.NPM_ADMIN_PORT = "9180";
	assert.equal(tunnelOrigin(), null);
});

test("only exact hostnames match the most specific zone", () => {
	assert.equal(normalizeHostname(" Photo.Example.Com. "), row.hostname);
	for (const invalid of ["127.0.0.1", "*.example.com", "https://example.com", "example.com; return 200", "a..com"]) {
		assert.equal(normalizeHostname(invalid), null);
	}
	assert.equal(findZone("notexample.com", profile.domains), null);
	const subdomain = { name: row.hostname, zone_id: "9".repeat(32) };
	assert.equal(findZone(`api.${row.hostname}`, [...profile.domains, subdomain]), subdomain);
});

test("rejects a zone owned by another account", async () => {
	const { client } = api([
		{ id: profile.tunnel_id, config_src: "cloudflare" },
		{ name: "example.com", account: { id: "e".repeat(32) } },
	]);
	await assert.rejects(client.verify(), /does not match its Cloudflare zone and account/);
});

test("preserves legacy tunnel settings and publishes a proxied owned CNAME", async () => {
	const originRequest = { keepAliveConnections: 100 };
	const { client, calls } = api([[], { config: { ingress: [fallback], originRequest } }, {}, {}]);
	const previous = await client.prepare(row, []);
	await client.publish(row, configRoute.service, previous);
	assert.deepEqual(calls[2].body.config, { ingress: [configRoute, fallback], originRequest });
	assert.equal(calls[3].body.comment, record.comment);
	assert.equal(calls[3].body.content, record.content);
	assert.equal(calls[3].body.proxied, true);
});

test("rejects existing DNS and foreign ingress instead of overwriting them", async () => {
	let setup = api([[record]]);
	await assert.rejects(setup.client.prepare(row, []), /already exists/);
	assert.equal(setup.calls.length, 1);
	setup = api([[], { config: { ingress: [{ ...configRoute, originRequest: {} }, fallback] } }]);
	await assert.rejects(setup.client.prepare(row, []), /dedicated tunnel/);
	assert(setup.calls.every((call) => call.method === "GET"));
});

test("cleanup only removes the publication's ingress selector and DNS ownership marker", async () => {
	const foreign = { hostname: "work.example.com", service: "http://127.0.0.1:8188" };
	const { client, calls } = api([
		{ config: { ingress: [foreign, configRoute, fallback] } },
		{},
		[record, { ...record, comment: "Manual" }],
		{},
	]);
	await client.unpublish(row);
	assert.deepEqual(calls[1].body.config.ingress, [foreign, fallback]);
	assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
	assert(calls[3].url.endsWith(`/dns_records/${record.id}`));
});

const defaults = { originRequest: {}, "warp-routing": { enabled: false } };
const bareFallback = { ...fallback, hostname: "", path: "", originRequest: {} };
const remoteConfig = (config) => ({
	account_id: profile.account_id,
	tunnel_id: profile.tunnel_id,
	source: "cloudflare",
	config,
});

test("managed publication preserves Cloudflare defaults and existing NPM-owned ingress", async () => {
	const config = { ...defaults, ingress: [configRoute, bareFallback] };
	const { client, calls } = api([[], remoteConfig(config), {}, {}], true);
	const next = { ...row, id: "00000000-0000-4000-8000-000000000003", hostname: "files.example.com" };
	const previous = await client.prepare(next, [row]);
	await client.publish(next, configRoute.service, previous);
	assert.deepEqual(calls[2].body, {
		config: {
			...defaults,
			ingress: [
				configRoute,
				{
					hostname: next.hostname,
					service: configRoute.service,
					originRequest: { httpHostHeader: aliasFor(next.id) },
				},
				bareFallback,
			],
		},
	});
});

test("managed publication refuses foreign settings even when the existing ingress is owned", async () => {
	const changes = [
		{ originRequest: { noTLSVerify: true } },
		{ "warp-routing": { enabled: true } },
		{ "warp-routing": { enabled: false, custom: true } },
		{ custom: true },
		{ ingress: [{ ...configRoute, originRequest: { ...configRoute.originRequest, noTLSVerify: true } }, fallback] },
		{ ingress: [{ ...fallback, originRequest: { noTLSVerify: true } }] },
	];
	for (const change of changes) {
		const { client, calls } = api([[], remoteConfig({ ingress: [configRoute, fallback], ...change })], true);
		await assert.rejects(client.prepare(row, [row]), /dedicated tunnel/);
		assert.deepEqual(
			calls.map(({ method }) => method),
			["GET", "GET"],
		);
	}
});

test("first managed publish accepts a null config with matching or omitted response IDs", async () => {
	const empty = remoteConfig(null);
	for (const config of [
		empty,
		{ ...empty, account_id: undefined },
		{ ...empty, tunnel_id: undefined },
		{ source: "cloudflare", config: null },
	]) {
		const { client, calls } = api([[], config, {}, {}], true);
		const previous = await client.prepare(row, []);
		assert.deepEqual(previous, { config: {}, ingress: [] });
		await client.publish(row, configRoute.service, previous);
		assert.equal(calls[2].method, "PUT");
		assert.equal(calls[2].url, calls[1].url);
		assert.deepEqual(calls[2].body, { config: { ingress: [configRoute, fallback] } });
		assert.equal(calls[3].method, "POST");
		assert.equal(calls[3].body.content, record.content);
		assert.equal(calls[3].body.comment, record.comment);
	}
});

test("managed publication distinguishes absent configurations from malformed responses", async () => {
	const { client } = api([[], new Response(null, { status: 404 })], true);
	assert.deepEqual(await client.prepare(row, []), { config: {}, ingress: [] });
	const invalidResponses = [
		{},
		remoteConfig({ ingress: null }),
		{ ...remoteConfig({}), source: "local" },
		{ ...remoteConfig(null), source: "local" },
		{ ...remoteConfig(null), source: undefined },
		{ ...remoteConfig(null), account_id: null },
		{ ...remoteConfig(null), tunnel_id: null },
		{ ...remoteConfig(null), account_id: "e".repeat(32), tunnel_id: undefined },
		{ ...remoteConfig(null), account_id: undefined, tunnel_id: row.id },
		Response.json({ success: true, result: remoteConfig(null) }, { status: 201 }),
	];
	for (const invalid of invalidResponses) {
		const deletionResponse = invalid instanceof Response ? invalid.clone() : invalid;
		const { client, management, calls } = api([[], invalid, deletionResponse], true);
		await assert.rejects(client.prepare(row, []), /unexpected tunnel configuration/);
		await assert.rejects(
			management.assertEmptyTunnel(profile.account_id, profile.tunnel_id),
			/unexpected tunnel configuration/,
		);
		assert(calls.every(({ method }) => method === "GET"));
	}
});

test("null config remains an error when the tunnel has existing publications", async () => {
	const empty = { source: "cloudflare", config: null };
	const { client, calls } = api([[], empty, empty], true);
	await assert.rejects(client.prepare(row, [row]), /unexpected tunnel configuration/);
	await assert.rejects(client.unpublish(row), /unexpected tunnel configuration/);
	assert(calls.every(({ method }) => method === "GET"));
});

function restoreDebugAfter(t) {
	const previous = process.env.DEBUG;
	t.after(() => {
		if (previous === undefined) delete process.env.DEBUG;
		else process.env.DEBUG = previous;
	});
}

test("debug describes an unexpected tunnel configuration without returning its contents", async (t) => {
	restoreDebugAfter(t);
	process.env.DEBUG = "true";
	const invalid = {
		...remoteConfig({ ingress: null, originRequest: { httpHostHeader: "internal.example.com" } }),
		account_id: "d".repeat(32),
		source: "private provider value",
	};
	const { client, management } = api([[], invalid, invalid], true);
	const check = (error) => {
		assert.match(error.message, /unexpected tunnel configuration/);
		assert.deepEqual(getCloudflareErrorDebug(error), {
			operation: "tunnel_configuration",
			method: "GET",
			reason: "unexpected_configuration",
			http_status: 200,
			config_type: "object",
			ingress_type: "null",
			source: "unexpected",
			account_matches: false,
			tunnel_matches: true,
		});
		return true;
	};
	await assert.rejects(client.prepare(row, []), check);
	await assert.rejects(management.assertEmptyTunnel(profile.account_id, profile.tunnel_id), check);
});

test("Cloudflare API error codes are summarized only with DEBUG=true", async (t) => {
	restoreDebugAfter(t);
	for (const value of [undefined, "false", "true"]) {
		if (value === undefined) delete process.env.DEBUG;
		else process.env.DEBUG = value;
		const reply = Response.json(
			{
				success: false,
				errors: [{ code: 10000, message: "Token test_bearer+/= denied" }, { code: "sensitive string" }],
				result: { token: "fake_connector_token" },
			},
			{ status: 403 },
		);
		const { management } = api([reply], true);
		await assert.rejects(management.verifyAccount(profile.account_id), (error) => {
			assert.match(error.message, /Cloudflare rejected the request \(HTTP 403\)/);
			assert.deepEqual(
				getCloudflareErrorDebug(error),
				value === "true"
					? {
							operation: "tunnels",
							method: "GET",
							reason: "http_error",
							http_status: 403,
							error_codes: [10000],
						}
					: undefined,
			);
			return true;
		});
	}
});

test("debug summarizes an unreadable upstream response without its text", async (t) => {
	restoreDebugAfter(t);
	process.env.DEBUG = "true";
	const { management } = api([new Response("not JSON: fake_secret")], true);
	await assert.rejects(management.verifyAccount(profile.account_id), (error) => {
		assert.match(error.message, /unreadable response/);
		assert.deepEqual(getCloudflareErrorDebug(error), {
			operation: "tunnels",
			method: "GET",
			reason: "unreadable_response",
			http_status: 200,
			error_codes: [],
		});
		return true;
	});
});

test("managed deletion only accepts empty configurations, including inert Cloudflare defaults", async () => {
	const { account_id: accountId, tunnel_id: tunnelId } = profile;
	const { management, calls } = api(
		[remoteConfig({ ...defaults, ingress: [bareFallback] }), new Response(null, { status: 204 })],
		true,
	);
	await management.assertEmptyTunnel(accountId, tunnelId);
	await management.deleteTunnel(accountId, tunnelId);
	assert.deepEqual(
		calls.map(({ method, url }) => [method, new URL(url).pathname]),
		[
			["GET", `/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`],
			["DELETE", `/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}`],
		],
	);
	for (const config of [{ "warp-routing": { enabled: true } }, { ingress: [configRoute, fallback] }]) {
		const setup = api([remoteConfig(config)], true);
		await assert.rejects(setup.management.assertEmptyTunnel(accountId, tunnelId), /existing routes or settings/);
		assert.deepEqual(
			setup.calls.map(({ method }) => method),
			["GET"],
		);
	}
	const missing = new Response(null, { status: 404 });
	const { management: local } = api([missing, { id: tunnelId, config_src: "local" }], true);
	await assert.rejects(local.assertEmptyTunnel(accountId, tunnelId), /locally managed/);
});

test("managed deletion verifies tunnel metadata before accepting a null config", async () => {
	const { account_id: accountId, tunnel_id: tunnelId } = profile;
	const tunnel = { id: tunnelId, account_tag: accountId, config_src: "cloudflare" };
	const empty = { source: "cloudflare", config: null };
	const path = `/client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}`;
	for (const config of [remoteConfig(null), empty]) {
		const { management, calls } = api([config, tunnel, new Response(null, { status: 204 })], true);
		await management.assertEmptyTunnel(accountId, tunnelId);
		await management.deleteTunnel(accountId, tunnelId);
		assert.deepEqual(
			calls.map(({ method, url }) => [method, new URL(url).pathname]),
			[
				["GET", `${path}/configurations`],
				["GET", path],
				["DELETE", path],
			],
		);
	}
	for (const [metadata, error] of [
		[{ ...tunnel, config_src: "local" }, /locally managed/],
		[{ ...tunnel, id: row.id }, /unexpected tunnel/],
		[{ ...tunnel, account_tag: "e".repeat(32) }, /unexpected tunnel/],
		[{ ...tunnel, tun_type: "warp_connector" }, /unexpected tunnel/],
	]) {
		const { management, calls } = api([empty, metadata], true);
		await assert.rejects(management.assertEmptyTunnel(accountId, tunnelId), error);
		assert.equal(calls.length, 2);
		assert(calls.every(({ method }) => method === "GET"));
	}
});

test("managed zone discovery paginates and checks the active zone's account", async () => {
	const zone = {
		id: row.zone_id,
		name: " Example.com. ",
		status: "active",
		account: { id: profile.account_id, name: " Test account " },
	};
	const child = { ...zone, id: "1".repeat(32), name: "sub.example.com" };
	const foreign = { ...zone, account: { id: "e".repeat(32) } };
	const page = (number, result) =>
		Response.json({ success: true, result, result_info: { page: number, per_page: 2, total_pages: 2 } });
	const { management, calls } = api(
		[page(1, [zone, foreign]), page(2, [child, { ...zone, paused: true }]), foreign],
		true,
	);
	const expected = { account_id: profile.account_id, account_name: "Test account" };
	assert.deepEqual(await management.listZones(profile.account_id), [
		{ ...expected, zone_id: row.zone_id, name: "example.com" },
		{ ...expected, zone_id: child.id, name: child.name },
	]);
	const query = new URL(calls[1].url).searchParams;
	assert.equal(query.get("page"), "2");
	assert.equal(query.get("account.id"), profile.account_id);
	await assert.rejects(
		management.verifyZone(profile.account_id, row.zone_id, "example.com"),
		/active Cloudflare zone/,
	);
});

test("tunnel management looks up the exact name and gets a token only for the expected tunnel", async () => {
	const { account_id: accountId, tunnel_id: tunnelId } = profile;
	const name = `npm-${tunnelId}`;
	const remote = { id: tunnelId, name, account_tag: accountId, config_src: "cloudflare", tun_type: "cfd_tunnel" };
	const secret = Buffer.alloc(32).toString("base64");
	const token = (id) => Buffer.from(JSON.stringify({ a: accountId, t: id, s: secret })).toString("base64");
	const { management, calls } = api(
		[
			[
				{ ...remote, name: `${name}-other` },
				{ ...remote, config_src: "local" },
			],
			remote,
			[remote],
			token(tunnelId),
			token(row.id),
		],
		true,
	);
	assert.equal(await management.findTunnel(accountId, name), null);
	assert.equal(new URL(calls[0].url).searchParams.get("name"), name);
	assert.equal(await management.createTunnel(accountId, name), tunnelId);
	assert.equal(calls[1].method, "POST");
	assert.deepEqual(calls[1].body, { name, config_src: "cloudflare" });
	assert.equal(await management.findTunnel(accountId, name), tunnelId);
	assert.equal(await management.tunnelToken(accountId, tunnelId), token(tunnelId));
	assert(calls[3].url.endsWith(`/cfd_tunnel/${tunnelId}/token`));
	await assert.rejects(management.tunnelToken(accountId, tunnelId), /invalid connector token/);
});
