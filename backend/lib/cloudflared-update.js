import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const latestRelease = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const downloads = "https://github.com/cloudflare/cloudflared/releases/download";
const releaseHosts = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const maxSize = 100 * 1024 * 1024;

function releaseAsset(release, name) {
	if (
		release?.draft !== false ||
		release.prerelease !== false ||
		!/^\d{4}\.\d{1,2}\.\d{1,4}$/.test(release.tag_name)
	) {
		throw new Error("Expected a stable cloudflared release");
	}
	const asset = Array.isArray(release.assets) ? release.assets.find((entry) => entry?.name === name) : null;
	if (
		asset?.state !== "uploaded" ||
		!/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
		!Number.isSafeInteger(asset.size) ||
		asset.size < 1 ||
		asset.size > maxSize
	) {
		throw new Error("No verified asset is available for this platform");
	}
	return { version: release.tag_name, digest: asset.digest.slice(7), size: asset.size };
}

async function download(fetchImpl, url) {
	const signal = AbortSignal.timeout(45_000);
	const response = await fetchImpl(url, { redirect: "manual", signal });
	if (![301, 302, 303, 307, 308].includes(response.status)) return response;
	await response.body?.cancel();
	const location = new URL(response.headers.get("location"), url);
	if (
		location.protocol !== "https:" ||
		!releaseHosts.has(location.hostname) ||
		location.username ||
		location.password ||
		location.port
	) {
		throw new Error("Cloudflared download redirected to an unexpected host");
	}
	return fetchImpl(location, { redirect: "error", signal });
}

async function hasDigest(filename, size, expected) {
	const stat = await fs.lstat(filename).catch((err) => {
		if (err.code === "ENOENT") return null;
		throw err;
	});
	if (!stat?.isFile() || stat.size !== size) return false;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filename)) hash.update(chunk);
	return hash.digest("hex") === expected;
}

async function updateCloudflared({ directory = "/data/cloudflared", arch = process.arch, fetchImpl = fetch } = {}) {
	const suffix = { x64: "amd64", arm64: "arm64" }[arch];
	if (!suffix) throw new Error("Cloudflared updater supports Linux AMD64 and ARM64 only");
	const name = `cloudflared-linux-${suffix}`;
	const latest = await fetchImpl(latestRelease, {
		headers: { Accept: "application/vnd.github+json" },
		redirect: "error",
		signal: AbortSignal.timeout(8_000),
	});
	if (!latest.ok) throw new Error("Could not read the official cloudflared release metadata");
	const { version, digest, size } = releaseAsset(await latest.json(), name);

	await fs.mkdir(directory, { mode: 0o700, recursive: true });
	if (!(await fs.lstat(directory)).isDirectory()) throw new Error("Invalid cloudflared directory");
	const destination = join(directory, "cloudflared");
	if (await hasDigest(destination, size, digest)) {
		await fs.chmod(destination, 0o755);
		return { version, updated: false };
	}

	const temporary = await fs.mkdtemp(join(directory, ".update-"));
	const candidate = join(temporary, "cloudflared");
	try {
		const response = await download(fetchImpl, `${downloads}/${version}/${name}`);
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			throw new Error("Could not download the official cloudflared binary");
		}
		const hash = createHash("sha256");
		let bytes = 0;
		await pipeline(
			response.body,
			new Transform({
				transform(chunk, _encoding, callback) {
					bytes += chunk.length;
					if (bytes > size) return callback(new Error("Cloudflared download exceeds the declared size"));
					hash.update(chunk);
					callback(null, chunk);
				},
			}),
			createWriteStream(candidate, { flags: "wx", mode: 0o700 }),
		);
		if (bytes !== size || hash.digest("hex") !== digest)
			throw new Error("Cloudflared checksum verification failed");
		await fs.chmod(candidate, 0o755);
		await fs.rename(candidate, destination);
		return { version, updated: true };
	} finally {
		await fs.rm(temporary, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const { version, updated } = await updateCloudflared();
		console.log(`Cloudflared ${version} ${updated ? "installed" : "already up to date"}.`);
	} catch {
		// Avoid leaking signed release download URLs in error logs.
		process.exitCode = 1;
	}
}

export { updateCloudflared };
