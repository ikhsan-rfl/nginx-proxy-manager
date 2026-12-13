import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateCloudflared } from "../lib/cloudflared-update.js";

const latestUrl = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const downloads = "https://github.com/cloudflare/cloudflared/releases/download";
const redirect = "https://release-assets.githubusercontent.com/fixture";
const original = "test executable version one";
const updated = "test executable version two";

function release(contents, version = "2026.12.0", architecture = "amd64") {
	return {
		draft: false,
		prerelease: false,
		tag_name: version,
		assets: [
			{
				name: `cloudflared-linux-${architecture}`,
				state: "uploaded",
				size: Buffer.byteLength(contents),
				digest: `sha256:${createHash("sha256").update(contents).digest("hex")}`,
			},
		],
	};
}

async function fixture(t) {
	const directory = await fs.mkdtemp(join(tmpdir(), "npm-cloudflared-"));
	t.after(() => fs.rm(directory, { force: true, recursive: true }));
	return { directory, binary: join(directory, "cloudflared") };
}

function fetchRelease(metadata, contents) {
	return async (url) => (url === latestUrl ? Response.json(metadata) : new Response(contents));
}

test("downloads the official asset and reuses an unchanged verified binary", async (t) => {
	const { directory, binary } = await fixture(t);
	const calls = [];
	const metadata = release(original);
	const fetchImpl = async (url, options) => {
		calls.push(String(url));
		if (url === latestUrl) return Response.json(metadata);
		if (url === `${downloads}/2026.12.0/cloudflared-linux-amd64`) {
			assert.equal(options.redirect, "manual");
			return Response.redirect(redirect, 302);
		}
		assert.equal(String(url), redirect);
		assert.equal(options.redirect, "error");
		return new Response(original);
	};
	assert.deepEqual(await updateCloudflared({ directory, arch: "x64", fetchImpl }), {
		version: "2026.12.0",
		updated: true,
	});
	assert.equal(await fs.readFile(binary, "utf8"), original);
	assert.equal((await fs.stat(binary)).mode & 0o777, 0o755);
	assert.equal((await updateCloudflared({ directory, arch: "x64", fetchImpl })).updated, false);
	assert.deepEqual(calls, [latestUrl, `${downloads}/2026.12.0/cloudflared-linux-amd64`, redirect, latestUrl]);
});

test("selects the ARM64 asset and replaces the connector on a verified update", async (t) => {
	const { directory, binary } = await fixture(t);
	await fs.writeFile(binary, original);
	const fetchImpl = async (url) => {
		if (url === latestUrl) return Response.json(release(updated, "2026.12.1", "arm64"));
		assert.equal(url, `${downloads}/2026.12.1/cloudflared-linux-arm64`);
		return new Response(updated);
	};
	assert.equal((await updateCloudflared({ directory, arch: "arm64", fetchImpl })).updated, true);
	assert.equal(await fs.readFile(binary, "utf8"), updated);
});

test("keeps the previous connector if metadata or a download fails verification", async (t) => {
	const { directory, binary } = await fixture(t);
	await fs.writeFile(binary, original);
	const metadata = release(updated, "2026.12.1");
	for (const [fetchImpl, error] of [
		[async () => new Response(null, { status: 403 }), /release metadata/],
		[fetchRelease({ ...metadata, prerelease: true }, updated), /stable cloudflared release/],
		[fetchRelease(metadata, "x".repeat(updated.length)), /checksum/],
		[fetchRelease(metadata, `${updated} too large`), /exceeds the declared size/],
	]) {
		await assert.rejects(updateCloudflared({ directory, arch: "x64", fetchImpl }), error);
		assert.equal(await fs.readFile(binary, "utf8"), original);
		assert.deepEqual(await fs.readdir(directory), ["cloudflared"]);
	}
});

test("rejects unsupported architectures and redirects outside the official asset hosts", async (t) => {
	const { directory } = await fixture(t);
	await assert.rejects(
		updateCloudflared({ directory, arch: "arm", fetchImpl: () => assert.fail("Unexpected request") }),
		/supports Linux AMD64 and ARM64 only/,
	);
	const fetchImpl = async (url) => {
		if (url === latestUrl) return Response.json(release(original));
		assert.equal(url, `${downloads}/2026.12.0/cloudflared-linux-amd64`);
		return Response.redirect("https://example.com/not-a-cloudflare-release", 302);
	};
	await assert.rejects(updateCloudflared({ directory, arch: "x64", fetchImpl }), /unexpected host/);
	assert.deepEqual(await fs.readdir(directory), []);
});
