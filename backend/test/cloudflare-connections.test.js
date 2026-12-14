import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import knex from "knex";
import { createConnectionService } from "../internal/cloudflare-connections.js";
import { openCredential, sealCredential } from "../lib/cloudflare-credentials.js";
import { up as legacyUp } from "../migrations/20261213000000_cloudflare_tunnels.js";
import { down, up } from "../migrations/20261214000000_cloudflare_managed_connections.js";

const accountId = "a".repeat(32);
const alternateId = "b".repeat(32);
const tunnelId = "00000000-0000-4000-8000-000000000001";
const otherTunnel = "00000000-0000-4000-8000-000000000002";
const zone = { name: "example.com", zone_id: "c".repeat(32) };
const providerZone = { ...zone, account_id: accountId, account_name: "Test Cloudflare account" };
const input = { name: "Managed account", account_id: accountId };
const manualEnv = `CLOUDFLARE_API_TOKEN_${accountId.toUpperCase()}`;
const manualToken = "unit_manual_token";
const connectorCredential = "unit_connector_token=";
const publication = {
	id: "00000000-0000-4000-8000-000000000003",
	host_id: 1,
	mode: "named",
	hostname: "photo.example.com",
	zone_id: zone.zone_id,
	status: "active",
};

function setEnv(t, key, value) {
	const previous = process.env[key];
	process.env[key] = value;
	t.after(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
}

async function sqlite(t) {
	const database = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
	t.after(() => database.destroy());
	await database.raw("PRAGMA foreign_keys = ON");
	await legacyUp(database);
	return database;
}

async function setup(t, overrides = {}) {
	const database = await sqlite(t);
	await up(database);
	setEnv(t, manualEnv, manualToken);
	setEnv(t, "CLOUDFLARE_CREDENTIAL_KEY", randomBytes(32).toString("base64"));
	const remote = { id: null, name: null, zones: [providerZone], token: connectorCredential };
	const client = {
		verifyAccount: t.mock.fn(async (account) => assert.equal(account, accountId)),
		listZones: t.mock.fn(async (account) => {
			assert.equal(account, accountId);
			return remote.zones;
		}),
		findTunnel: t.mock.fn(async (account, name) => {
			assert.equal(account, accountId);
			return remote.name === name ? remote.id : null;
		}),
		createTunnel: t.mock.fn(async (account, name) => {
			assert.equal(account, accountId);
			const reserved = await database("cloudflare_connection").where({ account_id: account }).first();
			assert.equal(reserved.tunnel_name, name);
			assert.equal(reserved.tunnel_id, null);
			assert.equal(remote.id, null);
			remote.name = name;
			remote.id = tunnelId;
			return tunnelId;
		}),
		tunnelToken: t.mock.fn(async (account, id) => {
			assert.equal(account, accountId);
			assert.equal(id, tunnelId);
			const reserved = await database("cloudflare_connection").where({ account_id: account }).first();
			assert.equal(reserved.tunnel_id, id);
			return remote.token;
		}),
		verifyZone: t.mock.fn(async () => {}),
		assertEmptyTunnel: t.mock.fn(async () => {}),
		deleteTunnel: t.mock.fn(async () => {}),
	};
	const management = t.mock.fn(() => client);
	const service = createConnectionService({ getDb: () => database, management, ...overrides });
	return { service, database, client, remote, management };
}

const loadManual = async (service) => service.loadConnection((await service.addManualConnection(input)).id);

async function seedLegacyOAuthConnection(database) {
	const row = {
		id: 1,
		...input,
		auth_type: "oauth",
		domains: JSON.stringify([zone]),
		tunnel_name: `npm-${otherTunnel}`,
		tunnel_id: tunnelId,
		api_credential: await sealCredential(
			{ access_token: "unit_oauth", refresh_token: "unit_rotate", expires_at: null },
			`oauth:${accountId}`,
		),
		connector_credential: await sealCredential(connectorCredential, `connector:${accountId}:${tunnelId}`),
	};
	await database("cloudflare_connection").insert(row);
	await database("cloudflare_publication").insert({ ...publication, connection_id: row.id });
	return row;
}

test("the migration preserves legacy references and guards rollback while managed connections exist", async (t) => {
	const database = await sqlite(t);
	await database("cloudflare_account").insert({
		id: 1,
		...input,
		tunnel_id: otherTunnel,
		token_environment: "CLOUDFLARE_API_TOKEN_LEGACY",
		domains: JSON.stringify([zone]),
	});
	await database("cloudflare_publication").insert({ ...publication, account_id: 1 });
	await up(database);
	const legacy = () => database("cloudflare_publication").where({ id: publication.id });
	assert.equal((await legacy().first()).connection_id, null);
	await assert.rejects(legacy().update({ account_id: 2 }), /FOREIGN KEY/);
	await assert.rejects(legacy().update({ connection_id: 42 }), /FOREIGN KEY/);
	const indexes = await database.raw("PRAGMA index_list('cloudflare_publication')");
	assert(indexes.some(({ name }) => name === "cloudflare_publication_connection_id_index"));

	await database("cloudflare_connection").insert({
		...input,
		auth_type: "manual",
		domains: JSON.stringify([zone]),
		tunnel_name: `npm-${tunnelId}`,
	});
	await assert.rejects(down(database), /Delete managed Cloudflare connections/);
	await database("cloudflare_connection").del();
	await down(database);
	assert.equal(await database.schema.hasColumn("cloudflare_publication", "connection_id"), false);
	assert.equal((await legacy().first()).account_id, 1);
	await assert.rejects(legacy().update({ account_id: 2 }), /FOREIGN KEY/);
});

test("manual connections discover only account zones and never expose credentials or the reserved name", async (t) => {
	const { service, client, remote, management } = await setup(t);
	delete process.env[manualEnv];
	await assert.rejects(service.addManualConnection(input), /API token environment variable/);
	await assert.rejects(service.addManualConnection({ ...input, account_id: "invalid" }), /hexadecimal/);
	assert.equal(management.mock.callCount(), 0);
	process.env[manualEnv] = manualToken;
	remote.zones = [];
	await assert.rejects(service.addManualConnection(input), /No Cloudflare DNS zones/);
	remote.zones = [{ ...providerZone, account_id: alternateId }];
	await assert.rejects(service.addManualConnection(input), /invalid zones/);
	assert.deepEqual(await service.listConnections(), []);
	remote.zones = [{ ...providerZone, name: " EXAMPLE.COM. " }];
	const result = await service.addManualConnection({
		name: " Managed account ",
		account_id: accountId.toUpperCase(),
	});
	assert.deepEqual(result, {
		...input,
		id: 1,
		auth_type: "manual",
		domains: [zone],
		tunnel_id: null,
		token_configured: true,
	});
	assert.deepEqual(await service.listConnections(), [result]);
	const saved = await service.loadConnection(result.id);
	assert.match(saved.tunnel_name, /^npm-[a-f0-9-]{36}$/);
	assert.equal(saved.api_credential, null);
	assert.equal(saved.connector_credential, null);
	assert.equal(client.createTunnel.mock.callCount(), 0);
	await assert.rejects(service.addManualConnection(input), /already exists/);
	delete process.env[manualEnv];
	assert.equal((await service.listConnections())[0].token_configured, false);
});

test("manual API tokens are bounded bearer values and are encrypted without an environment token", async (t) => {
	const { service, database, client, management } = await setup(t);
	for (const api_token of [null, 1, "", "a".repeat(8193), " test", "test\n", "te\tst", "te\0st", "tést", "te=st"]) {
		await assert.rejects(service.addManualConnection({ ...input, api_token }), /Invalid Cloudflare API token/);
	}
	assert.equal(management.mock.callCount(), 0);
	assert.deepEqual(await service.listConnections(), []);

	delete process.env[manualEnv];
	const apiToken = `${"A._~+/-".padEnd(8190, "x")}==`;
	const result = await service.addManualConnection({ ...input, api_token: apiToken });
	assert.deepEqual(result, {
		...input,
		id: 1,
		auth_type: "manual",
		domains: [zone],
		tunnel_id: null,
		token_configured: true,
	});
	assert.deepEqual(await service.listConnections(), [result]);
	const stored = await database("cloudflare_connection").where({ id: result.id }).first();
	assert.match(stored.api_credential, /^v1\./);
	assert(!JSON.stringify(stored).includes(apiToken));
	assert.equal(await openCredential(stored.api_credential, `manual:${accountId}`), apiToken);
	assert.equal(stored.connector_credential, null);
	assert.deepEqual(management.mock.calls[0].arguments, [apiToken]);
	assert.deepEqual(client.verifyAccount.mock.calls[0].arguments, [accountId]);
	assert.deepEqual(client.listZones.mock.calls[0].arguments, [accountId]);
	assert.equal(client.createTunnel.mock.callCount(), 0);

	process.env[manualEnv] = manualToken;
	assert.deepEqual(await service.refreshConnection(result.id), result);
	assert.deepEqual(management.mock.calls[1].arguments, [apiToken]);
});

test("a saved manual token never falls back to the environment when it cannot be opened or validated", async (t) => {
	const { service, database, management } = await setup(t);
	const view = await service.addManualConnection({ ...input, api_token: "unit_saved_manual" });
	const corrupt = "invalid envelope";
	const invalid = await sealCredential("unit_saved\nmanual", `manual:${accountId}`);
	const saved = () => database("cloudflare_connection").where({ id: view.id });
	management.mock.resetCalls();
	for (const [credential, message] of [
		[corrupt, /credential storage is unavailable or invalid/],
		[invalid, /saved Cloudflare API token is invalid/],
	]) {
		await saved().update({ api_credential: credential });
		assert.deepEqual(await service.listConnections(), [view]);
		await assert.rejects(service.refreshConnection(view.id), message);
	}
	assert.equal(management.mock.callCount(), 0);

	const repairedToken = "unit_repaired_manual";
	assert.deepEqual(await service.replaceManualToken(view.id, { api_token: repairedToken }), view);
	assert.equal(await openCredential((await saved().first()).api_credential, `manual:${accountId}`), repairedToken);
});

test("rotating an environment-backed manual token preserves the tunnel, connector, and publications", async (t) => {
	const { service, client, database, remote, management } = await setup(t);
	const row = await service.ensureTunnel(await loadManual(service));
	await database("cloudflare_publication").insert({ ...publication, connection_id: row.id });
	const originalPublication = await database("cloudflare_publication").first();
	const nextZone = { name: "other.example", zone_id: "d".repeat(32) };
	remote.zones = [{ ...providerZone, ...nextZone }];
	management.mock.resetCalls();
	const result = await service.replaceManualToken(row.id, { api_token: "x" });
	assert.deepEqual(result, {
		...input,
		id: row.id,
		auth_type: "manual",
		domains: [nextZone],
		tunnel_id: tunnelId,
		token_configured: true,
	});
	assert.deepEqual(management.mock.calls[0].arguments, ["x"]);
	const saved = await service.loadConnection(row.id);
	assert.deepEqual(saved, { ...row, domains: [nextZone], api_credential: saved.api_credential });
	assert.equal(await openCredential(saved.api_credential, `manual:${accountId}`), "x");
	assert.deepEqual(await database("cloudflare_publication").first(), originalPublication);
	delete process.env[manualEnv];
	assert.equal((await service.connectionProfile(row)).token, "x");
	assert.equal(await service.connectorToken(row), connectorCredential);
	assert.equal(client.createTunnel.mock.callCount(), 1);
	assert.equal(client.tunnelToken.mock.callCount(), 1);
	assert.equal(client.deleteTunnel.mock.callCount(), 0);
});

test("rejected manual replacements leave the previous token and zone data unchanged", async (t) => {
	const { service, database, remote, management } = await setup(t);
	const view = await service.addManualConnection({ ...input, api_token: "unit_saved_manual" });
	const row = await service.loadConnection(view.id);
	management.mock.resetCalls();
	await assert.rejects(service.replaceManualToken(row.id, {}), /Invalid Cloudflare API token/);
	assert.equal(management.mock.callCount(), 0);

	const replacement = { api_token: "unit_new_manual" };
	remote.zones = [];
	await assert.rejects(service.replaceManualToken(row.id, replacement), /No Cloudflare DNS zones/);
	remote.zones = [{ ...providerZone, account_id: alternateId }];
	await assert.rejects(service.replaceManualToken(row.id, replacement), /invalid zones/);
	assert.deepEqual(await service.loadConnection(row.id), row);

	remote.zones = [{ ...providerZone, name: "other.example" }];
	await database.raw(`CREATE TRIGGER reject_manual_token BEFORE UPDATE OF api_credential ON cloudflare_connection
		BEGIN SELECT RAISE(ABORT, 'private database details'); END`);
	await assert.rejects(service.replaceManualToken(row.id, replacement), {
		message: "Could not update the saved Cloudflare connection.",
	});
	assert.deepEqual(await service.loadConnection(row.id), row);
});

test("a lost create response is recovered by the reserved name without replacing a recorded tunnel", async (t) => {
	const { service, client, remote } = await setup(t);
	const row = await loadManual(service);
	const create = client.createTunnel;
	client.createTunnel = t.mock.fn(async (account, name) => {
		await create(account, name);
		throw new Error("Cloudflare did not confirm creation");
	});
	const find = client.findTunnel;
	let invisible = true;
	client.findTunnel = t.mock.fn((account, name) => (invisible ? null : find(account, name)));
	await assert.rejects(service.ensureTunnel(row), /did not confirm creation/);
	assert.equal((await service.loadConnection(row.id)).tunnel_id, null);
	invisible = false;
	const provisioned = await service.ensureTunnel(row);
	assert.equal(provisioned.tunnel_id, tunnelId);
	assert.match(provisioned.connector_credential, /^v1\./);
	assert(!provisioned.connector_credential.includes(connectorCredential));
	assert.equal(
		await openCredential(provisioned.connector_credential, `connector:${accountId}:${tunnelId}`),
		connectorCredential,
	);
	assert.deepEqual(await service.ensureTunnel(row), provisioned);
	assert.equal(client.tunnelToken.mock.callCount(), 1);
	remote.id = otherTunnel;
	await assert.rejects(service.ensureTunnel(row), /no longer matches/);
	assert.equal(client.createTunnel.mock.callCount(), 1);
	assert.equal((await service.loadConnection(row.id)).tunnel_id, tunnelId);
});

test("connector credentials backfill safely and remain usable without a management token", async (t) => {
	const { service, client, remote, database, management } = await setup(t);
	const row = await loadManual(service);
	remote.token = "unit_secret_connector\nmalformed";
	await assert.rejects(service.ensureTunnel(row), { message: "Invalid Cloudflare tunnel connector token." });
	const provisioned = await service.loadConnection(row.id);
	assert.equal(provisioned.tunnel_id, tunnelId);
	assert.equal(provisioned.connector_credential, null);
	remote.token = connectorCredential;
	assert.equal(await service.connectorToken(provisioned), connectorCredential);
	assert.equal(client.tunnelToken.mock.callCount(), 2);
	delete process.env[manualEnv];
	management.mock.resetCalls();
	assert.equal(await service.connectorToken(provisioned), connectorCredential);
	assert.equal(management.mock.callCount(), 0);
	await database("cloudflare_connection")
		.where({ id: row.id })
		.update({ connector_credential: "corrupted sealed data" });
	await assert.rejects(service.connectorToken(provisioned), /credential storage is unavailable or invalid/);
	assert.equal(management.mock.callCount(), 0);
	assert.equal(client.createTunnel.mock.callCount(), 1);
});

test("zone refresh and live verification cannot replace or silently invalidate a publication", async (t) => {
	const { service, client, remote, database } = await setup(t);
	const row = await service.ensureTunnel(await loadManual(service));
	const savedPublication = { ...publication, connection_id: row.id };
	await database("cloudflare_publication").insert(savedPublication);
	await service.verifyConnectionZone(row, zone);
	assert.deepEqual(client.verifyZone.mock.calls[0].arguments, [accountId, zone.zone_id, zone.name]);
	client.verifyZone.mock.mockImplementation(async () => {
		throw new Error("Zone ownership changed");
	});
	await assert.rejects(service.verifyConnectionZone(row, zone), /Zone ownership changed/);
	remote.zones = [];
	await assert.rejects(service.refreshConnection(row.id), /No Cloudflare DNS zones/);
	assert.deepEqual(await service.loadConnection(row.id), row);
	const nextZone = { name: "other.example", zone_id: "d".repeat(32) };
	remote.zones = [{ ...providerZone, ...nextZone }];
	assert.deepEqual((await service.refreshConnection(row.id)).domains, [nextZone]);
	await assert.rejects(service.verifyConnectionZone(row, zone), /no longer configured/);
	assert.equal(client.verifyZone.mock.callCount(), 2);
	assert.equal((await service.loadConnection(row.id)).connector_credential, row.connector_credential);
	assert.equal((await database("cloudflare_publication").first()).connection_id, row.id);
});

test("legacy OAuth connections are readable and usable by the connector but not for management", async (t) => {
	const open = t.mock.fn(openCredential);
	const { service, database, management } = await setup(t, { open });
	const row = await seedLegacyOAuthConnection(database);
	const originalPublication = await database("cloudflare_publication").first();
	const loaded = await service.loadConnection(row.id);
	assert.deepEqual(loaded, { ...row, domains: [zone] });
	assert.deepEqual(await service.listConnections(), [
		{ ...input, id: row.id, auth_type: "oauth", domains: [zone], tunnel_id: tunnelId, token_configured: false },
	]);
	await assert.rejects(service.addManualConnection(input), /already exists/);

	const replacementRequired = /Replace API token/;
	await assert.rejects(service.refreshConnection(row.id), replacementRequired);
	await assert.rejects(service.connectionProfile(loaded), replacementRequired);
	await assert.rejects(service.verifyConnectionZone(loaded, zone), replacementRequired);
	await assert.rejects(service.ensureTunnel(loaded), replacementRequired);
	assert.equal(open.mock.callCount(), 0);
	assert.equal(await service.connectorToken(loaded), connectorCredential);
	assert.equal(open.mock.callCount(), 1);
	assert.equal(management.mock.callCount(), 0);
	assert.deepEqual(await database("cloudflare_connection").first(), row);
	assert.deepEqual(await database("cloudflare_publication").first(), originalPublication);
});

test("failed token conversion preserves the legacy OAuth connection and publication", async (t) => {
	const { service, database, client, remote, management } = await setup(t);
	const row = await seedLegacyOAuthConnection(database);
	const originalPublication = await database("cloudflare_publication").first();
	await assert.rejects(service.replaceManualToken(row.id, {}), /Invalid Cloudflare API token/);
	assert.equal(management.mock.callCount(), 0);

	const replacement = { api_token: "unit_new_manual" };
	remote.zones = [];
	client.verifyAccount.mock.mockImplementationOnce(async () => {
		throw new Error("Cloudflare denied account access");
	});
	await assert.rejects(service.replaceManualToken(row.id, replacement), /Cloudflare denied account access/);
	assert.equal(client.listZones.mock.callCount(), 0);
	assert.deepEqual(await database("cloudflare_connection").first(), row);

	remote.zones = [{ ...providerZone, account_id: alternateId }];
	await assert.rejects(service.replaceManualToken(row.id, replacement), /invalid zones/);
	assert.deepEqual(await database("cloudflare_connection").first(), row);

	remote.zones = [providerZone];
	await database.raw(`CREATE TRIGGER reject_conversion BEFORE UPDATE OF api_credential ON cloudflare_connection
		BEGIN SELECT RAISE(ABORT, 'private database details'); END`);
	await assert.rejects(service.replaceManualToken(row.id, replacement), {
		message: "Could not update the saved Cloudflare connection.",
	});
	assert.deepEqual(await database("cloudflare_connection").first(), row);
	assert.deepEqual(await database("cloudflare_publication").first(), originalPublication);
});

test("legacy OAuth conversion with no visible zones preserves the tunnel and publication", async (t) => {
	const { service, database, remote, client, management } = await setup(t);
	const row = await seedLegacyOAuthConnection(database);
	const originalPublication = await database("cloudflare_publication").first();
	remote.zones = [];
	const apiToken = "unit_new_manual";
	const view = await service.replaceManualToken(row.id, { api_token: apiToken });
	assert.deepEqual(view, {
		...input,
		id: row.id,
		auth_type: "manual",
		domains: [],
		tunnel_id: tunnelId,
		token_configured: true,
	});
	assert.deepEqual(await service.listConnections(), [view]);
	const saved = await database("cloudflare_connection").first();
	assert.deepEqual(saved, { ...row, domains: "[]", auth_type: "manual", api_credential: saved.api_credential });
	assert.equal(await openCredential(saved.api_credential, `manual:${accountId}`), apiToken);
	const profile = await service.connectionProfile(row);
	assert.deepEqual(profile, { account_id: accountId, tunnel_id: tunnelId, token: apiToken });
	assert.equal(await service.connectorToken(row), connectorCredential);
	assert.deepEqual(await database("cloudflare_publication").first(), originalPublication);
	assert.equal(management.mock.callCount(), 1);
	assert.deepEqual(management.mock.calls[0].arguments, [apiToken]);
	assert.deepEqual(client.verifyAccount.mock.calls[0].arguments, [accountId]);
	assert.deepEqual(client.listZones.mock.calls[0].arguments, [accountId]);
	assert.equal(client.findTunnel.mock.callCount(), 0);
	assert.equal(client.createTunnel.mock.callCount(), 0);
	assert.equal(client.tunnelToken.mock.callCount(), 0);
	assert.equal(client.deleteTunnel.mock.callCount(), 0);
});

test("disconnect guards local and remote ownership before stopping and deleting a tunnel", async (t) => {
	const { service, client, remote, database, management } = await setup(t);
	const row = await loadManual(service);
	remote.id = tunnelId;
	remote.name = row.tunnel_name;
	await database("cloudflare_publication").insert({ ...publication, connection_id: row.id });
	management.mock.resetCalls();
	const stop = t.mock.fn(async () => {});
	await assert.rejects(service.deleteConnection(row.id, stop), /Unpublish the domains/);
	assert.equal(management.mock.callCount(), 0);
	assert.equal(stop.mock.callCount(), 0);
	await database("cloudflare_publication").del();
	client.assertEmptyTunnel.mock.mockImplementation(async () => {
		throw new Error("Tunnel is not empty");
	});
	await assert.rejects(service.deleteConnection(row.id, stop), /Tunnel is not empty/);
	assert.equal(stop.mock.callCount(), 0);
	assert.equal(client.deleteTunnel.mock.callCount(), 0);

	const order = [];
	client.assertEmptyTunnel.mock.mockImplementation(async () => {
		order.push("empty");
	});
	await assert.rejects(
		service.deleteConnection(row.id, async () => {
			throw new Error("Stop failed");
		}),
		/Stop failed/,
	);
	assert.equal(client.deleteTunnel.mock.callCount(), 0);
	assert.deepEqual(await service.loadConnection(row.id), row);
	client.deleteTunnel.mock.mockImplementation(async (account, id) => {
		assert.equal(account, accountId);
		assert.equal(id, tunnelId);
		order.push("delete");
	});
	await service.deleteConnection(row.id, async (current) => {
		assert.equal(current.id, row.id);
		order.push("stop");
	});
	assert.deepEqual(order.slice(-3), ["empty", "stop", "delete"]);
	assert.deepEqual(await service.listConnections(), []);
});
