import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCredentialStore, openCredential, sealCredential } from "../lib/cloudflare-credentials.js";
import errs from "../lib/error.js";

const accountId = "a".repeat(32);
const otherAccountId = "b".repeat(32);
const tunnelId = "00000000-0000-4000-8000-000000000001";
const otherTunnelId = "00000000-0000-4000-8000-000000000002";
const manual = `manual:${accountId}`;
const oauth = `oauth:${accountId}`;
const connector = `connector:${accountId}:${tunnelId}`;
const tokens = {
	access_token: "fixture-access-token",
	refresh_token: "fixture-réservé-refresh-token",
	expires_at: 123,
};
const connectorToken = "fixture-connector-token";
const envName = "CLOUDFLARE_CREDENTIAL_KEY";

function genericError(error) {
	assert(error instanceof errs.ConfigurationError);
	assert.equal(error.message, "Cloudflare credential storage is unavailable or invalid.");
	assert.equal(error.previous, undefined);
	assert.equal(error.cause, undefined);
	return true;
}

async function fixture(t) {
	const original = process.env[envName];
	delete process.env[envName];
	t.after(() => {
		if (original === undefined) delete process.env[envName];
		else process.env[envName] = original;
	});
	const parent = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "npm-cloudflare-credentials-"));
	t.after(() => fs.rm(parent, { force: true, recursive: true }));
	const directory = join(parent, "cloudflare");
	return {
		parent,
		directory,
		filename: join(directory, "credential.key"),
		store: createCredentialStore({ directory }),
	};
}

test("creates a private key and uses a random nonce for each portable JSON envelope", async (t) => {
	const { store, directory, filename } = await fixture(t);
	const sealed = await store.sealCredential(tokens, oauth);
	assert.match(sealed, /^v1\.[A-Za-z0-9_-]+$/);
	assert(!sealed.includes(tokens.access_token));
	assert.notEqual(await store.sealCredential(tokens, oauth), sealed);
	assert.equal((await fs.stat(directory)).mode & 0o7777, 0o700);
	const key = await fs.stat(filename);
	assert.equal(key.mode & 0o7777, 0o600);
	assert.equal(key.uid, process.geteuid());
	assert.equal(key.size, 32);
	assert.deepEqual(await createCredentialStore({ directory }).openCredential(sealed, oauth), tokens);

	const large = "é".repeat((32 * 1024 - 2) / 2);
	const largeEnvelope = await store.sealCredential(large, connector);
	assert(Buffer.byteLength(largeEnvelope) <= 65_535);
	assert.equal(await store.openCredential(largeEnvelope, connector), large);
});

test("concurrent first seals from independent stores use the same installed key", async (t) => {
	const { store, directory } = await fixture(t);
	const seal = () => createCredentialStore({ directory }).sealCredential(connectorToken, connector);
	const ciphertexts = await Promise.all(Array.from({ length: 24 }, seal));
	assert.equal(new Set(ciphertexts).size, ciphertexts.length);
	assert.deepEqual(await fs.readdir(directory), ["credential.key"]);
	for (const ciphertext of ciphertexts) {
		assert.equal(await store.openCredential(ciphertext, connector), connectorToken);
	}
});

test("authentication rejects changed nonces, tags, ciphertext, accounts, tunnels and purposes", async (t) => {
	const { store } = await fixture(t);
	const sealed = await store.sealCredential(connectorToken, connector);
	const oauthEnvelope = await store.sealCredential(tokens, oauth);
	const wrongContexts = [`connector:${otherAccountId}:${tunnelId}`, `connector:${accountId}:${otherTunnelId}`, oauth];
	for (const context of wrongContexts) {
		await assert.rejects(store.openCredential(sealed, context), genericError);
	}
	await assert.rejects(store.openCredential(oauthEnvelope, `oauth:${otherAccountId}`), genericError);
	await assert.rejects(store.openCredential(oauthEnvelope, connector), genericError);
	const manualToken = "fixture-manual-api-token";
	const manualEnvelope = await store.sealCredential(manualToken, manual);
	assert.equal(await store.openCredential(manualEnvelope, manual), manualToken);
	for (const context of [`manual:${otherAccountId}`, oauth, connector]) {
		await assert.rejects(store.openCredential(manualEnvelope, context), genericError);
	}
	await assert.rejects(store.openCredential(oauthEnvelope, manual), genericError);
	await assert.rejects(store.openCredential(sealed, manual), genericError);
	for (const offset of [0, 12, 28]) {
		const payload = Buffer.from(sealed.slice(3), "base64url");
		payload[offset] ^= 1;
		await assert.rejects(store.openCredential(`v1.${payload.toString("base64url")}`, connector), genericError);
	}
	for (const invalid of [`v2.${sealed.slice(3)}`, `${sealed}=`, `${sealed}\n`, connectorToken]) {
		await assert.rejects(store.openCredential(invalid, connector), genericError);
	}
});

test("opening with a missing key does not create a directory or replace the key", async (t) => {
	const { parent, directory, filename, store } = await fixture(t);
	const sealed = await store.sealCredential(tokens, oauth);
	const missing = join(parent, "missing");
	await assert.rejects(createCredentialStore({ directory: missing }).openCredential(sealed, oauth), genericError);
	await assert.rejects(fs.lstat(missing), { code: "ENOENT" });
	await fs.unlink(filename);
	await assert.rejects(store.openCredential(sealed, oauth), genericError);
	assert.deepEqual(await fs.readdir(directory), []);
});

test("insecure directory and key permissions are rejected without being changed", async (t) => {
	const { parent, directory, filename, store } = await fixture(t);
	const sealed = await store.sealCredential(tokens, oauth);
	for (const [path, insecure, secure] of [
		[parent, 0o777, 0o700],
		[directory, 0o750, 0o700],
		[filename, 0o640, 0o600],
	]) {
		await fs.chmod(path, insecure);
		await assert.rejects(store.openCredential(sealed, oauth), genericError);
		await assert.rejects(store.sealCredential(tokens, oauth), genericError);
		assert.equal((await fs.stat(path)).mode & 0o7777, insecure);
		await fs.chmod(path, secure);
	}
	assert.deepEqual(await store.openCredential(sealed, oauth), tokens);
});

test("rejects symbolic links to a credential directory, its parent or its key", async (t) => {
	const { parent, directory, filename, store } = await fixture(t);
	const sealed = await store.sealCredential(tokens, oauth);
	const linkedParent = join(parent, "linked-parent");
	await fs.symlink(parent, linkedParent);
	const linked = createCredentialStore({ directory: join(linkedParent, "cloudflare") });
	await assert.rejects(linked.openCredential(sealed, oauth), genericError);
	await assert.rejects(linked.sealCredential(tokens, oauth), genericError);

	const moved = join(parent, "moved");
	await fs.rename(directory, moved);
	await fs.symlink(moved, directory);
	await assert.rejects(store.openCredential(sealed, oauth), genericError);
	await assert.rejects(store.sealCredential(tokens, oauth), genericError);
	await fs.unlink(directory);
	await fs.rename(moved, directory);

	const linkedKey = join(parent, "other.key");
	await fs.rename(filename, linkedKey);
	await fs.symlink(linkedKey, filename);
	await assert.rejects(store.openCredential(sealed, oauth), genericError);
	await assert.rejects(store.sealCredential(tokens, oauth), genericError);
	assert.equal((await fs.lstat(filename)).isSymbolicLink(), true);
	assert.equal((await fs.lstat(linkedKey)).size, 32);
});

test("rejects non-regular or incorrectly sized keys rather than replacing them", async (t) => {
	const { directory, filename, store } = await fixture(t);
	await fs.mkdir(directory, { mode: 0o700 });
	await fs.mkdir(filename, { mode: 0o700 });
	await assert.rejects(store.sealCredential(tokens, oauth), genericError);
	assert((await fs.lstat(filename)).isDirectory());
	await fs.rmdir(filename);
	for (const size of [31, 33]) {
		await fs.writeFile(filename, Buffer.alloc(size), { mode: 0o600 });
		await assert.rejects(store.sealCredential(tokens, oauth), genericError);
		assert.equal((await fs.stat(filename)).size, size);
	}
});

test("accepts only a canonical 32-byte base64 environment key and never falls back", async (t) => {
	const { directory, store } = await fixture(t);
	const externalKey = Buffer.alloc(32, 0xff).toString("base64");
	process.env[envName] = externalKey;
	const external = await sealCredential(tokens, oauth);
	assert.deepEqual(await openCredential(external, oauth), tokens);
	assert.deepEqual(await store.openCredential(external, oauth), tokens);
	await assert.rejects(fs.lstat(directory), { code: "ENOENT" });

	delete process.env[envName];
	const local = await store.sealCredential(tokens, oauth);
	for (const invalid of [
		"",
		"fixture-configured-key",
		`${externalKey}\n`,
		externalKey.slice(0, -1),
		Buffer.alloc(31).toString("base64"),
		externalKey.replaceAll("/", "_"),
		`${externalKey.slice(0, -2)}9=`,
	]) {
		process.env[envName] = invalid;
		await assert.rejects(store.openCredential(local, oauth), genericError);
		await assert.rejects(store.sealCredential(tokens, oauth), genericError);
	}
});

test("invalid or oversized inputs fail without touching the key directory or leaking details", async (t) => {
	const { directory, store } = await fixture(t);
	await assert.rejects(store.sealCredential({ token: "é".repeat(32 * 1024) }, oauth), genericError);
	await assert.rejects(store.sealCredential(undefined, oauth), genericError);
	await assert.rejects(
		store.sealCredential(
			{
				toJSON() {
					throw new Error("fixture-private-error-detail");
				},
			},
			oauth,
		),
		genericError,
	);
	const invalidContexts = ["oauth:", "oauth:fixture-id\n", "connector:only-account", `oauth:${"a".repeat(257)}`];
	for (const invalid of invalidContexts) {
		await assert.rejects(store.sealCredential(tokens, invalid), genericError);
	}
	await assert.rejects(store.openCredential(`v1.${"A".repeat(65_536)}`, oauth), genericError);
	await assert.rejects(fs.lstat(directory), { code: "ENOENT" });
});
