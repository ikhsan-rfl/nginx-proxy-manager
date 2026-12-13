import assert from "node:assert/strict";
import test from "node:test";
import { aliasFor, cloudflareClient, findZone, normalizeHostname } from "../lib/cloudflare.js";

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

function api(replies) {
	const original = process.env[profile.token_environment];
	process.env[profile.token_environment] = "unit_test_only";
	const calls = [];
	const fake = async (url, options) => {
		assert.match(url, /^https:\/\/api\.cloudflare\.com\/client\/v4\//);
		assert.equal(options.redirect, "error");
		assert.equal(options.headers.Authorization, "Bearer unit_test_only");
		calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
		assert(replies.length, "Unexpected network call");
		return Response.json({ success: true, result: replies.shift() });
	};
	try {
		return { client: cloudflareClient(profile, fake), calls };
	} finally {
		if (original === undefined) delete process.env[profile.token_environment];
		else process.env[profile.token_environment] = original;
	}
}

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

test("preserves the 404 fallback and publishes a proxied owned CNAME", async () => {
	const { client, calls } = api([[], { config: { ingress: [fallback] } }, {}, {}]);
	const previous = await client.prepare(row, []);
	await client.publish(row, configRoute.service, previous);
	assert.deepEqual(calls[2].body.config.ingress, [configRoute, fallback]);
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
