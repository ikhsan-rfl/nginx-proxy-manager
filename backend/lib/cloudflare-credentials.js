import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import errs from "./error.js";

const keySize = 32;
const nonceSize = 12;
const tagSize = 16;
const headerSize = nonceSize + tagSize;
const algorithm = "aes-256-gcm";
// v1 stores the nonce, authentication tag, and ciphertext in a single base64url payload.
const prefix = "v1.";
// The ASCII envelope must fit in a portable Knex text column, including MySQL TEXT.
const maxCredentialSize = 32 * 1024;
const maxEnvelopeLength = prefix.length + Math.ceil(((headerSize + maxCredentialSize) * 4) / 3);
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const keyReadFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const keyCreateFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

function credentialError() {
	return new errs.ConfigurationError("Cloudflare credential storage is unavailable or invalid.");
}

function associatedData(context) {
	if (
		typeof context !== "string" ||
		context.length > 256 ||
		!/^(?:(?:manual|oauth):[A-Za-z0-9_-]+|connector:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+)$/.test(context)
	) {
		throw new Error("Invalid credential context");
	}
	return Buffer.from(`cloudflare-credential:${prefix}${context}`, "utf8");
}

function ignoreExists(error) {
	if (error.code !== "EEXIST") throw error;
}

async function checkParents(directory, uid) {
	const parent = dirname(directory);
	if (parent !== directory) await checkParents(parent, uid);
	const stat = await fs.lstat(directory);
	// Directory entries can only be replaced by trusted owners. Also allow sticky parents like /tmp.
	if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022 && !(stat.mode & 0o1000))) {
		throw new Error("Insecure credential parent directory");
	}
}

async function openDirectory(directory, create) {
	try {
		return await fs.open(directory, directoryFlags);
	} catch (error) {
		if (!create || error.code !== "ENOENT") throw error;
	}
	await fs.mkdir(directory, { mode: 0o700 }).catch(ignoreExists);
	return fs.open(directory, directoryFlags);
}

async function readKey(filename, uid) {
	const handle = await fs.open(filename, keyReadFlags).catch((error) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!handle) return null;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.size !== keySize) {
			throw new Error("Invalid credential key file");
		}
		const bytes = Buffer.alloc(keySize + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== keySize) throw new Error("Invalid credential key length");
		return bytes.subarray(0, keySize);
	} finally {
		await handle.close();
	}
}

async function installKey(directory, filename) {
	// Persist a new credential directory before making a key inside it available.
	const parent = await fs.open(dirname(directory), directoryFlags);
	try {
		await parent.sync();
	} finally {
		await parent.close();
	}
	const temporary = join(directory, `.credential-${randomUUID()}`);
	const handle = await fs.open(temporary, keyCreateFlags, 0o600);
	try {
		try {
			await handle.chmod(0o600);
			await handle.writeFile(randomBytes(keySize));
			await handle.sync();
		} finally {
			await handle.close();
		}
		// Unlike rename, link never replaces a key installed by a concurrent first seal.
		await fs.link(temporary, filename).catch(ignoreExists);
	} finally {
		await fs.unlink(temporary);
	}
}

async function loadKey(directory, create) {
	const configured = process.env.CLOUDFLARE_CREDENTIAL_KEY;
	if (configured !== undefined) {
		if (configured.length !== 44) throw new Error("Invalid configured credential key");
		const key = Buffer.from(configured, "base64");
		if (key.length !== keySize || key.toString("base64") !== configured) {
			throw new Error("Invalid configured credential key");
		}
		return key;
	}

	const uid = process.geteuid();
	await checkParents(dirname(directory), uid);
	const dir = await openDirectory(directory, create);
	try {
		const stat = await dir.stat();
		if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
			throw new Error("Insecure credential directory");
		}
		const filename = join(directory, "credential.key");
		let key = await readKey(filename, uid);
		if (!key && create) {
			await installKey(directory, filename);
			key = await readKey(filename, uid);
		}
		if (!key) throw new Error("Missing credential key");
		// Even a concurrent reader must persist the key entry before returning a new envelope.
		if (create) await dir.sync();
		return key;
	} finally {
		await dir.close();
	}
}

// Only trusted backend code can override the directory (e.g. isolated tests).
function createCredentialStore({ directory = "/data/cloudflare" } = {}) {
	const location = resolve(directory);
	return {
		async sealCredential(value, context) {
			try {
				const aad = associatedData(context);
				if (typeof value === "string" && value.length > maxCredentialSize) {
					throw new Error("Credential too large");
				}
				const json = JSON.stringify(value);
				if (json === undefined || Buffer.byteLength(json) > maxCredentialSize) {
					throw new Error("Invalid credential");
				}
				const key = await loadKey(location, true);
				const nonce = randomBytes(nonceSize);
				const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagSize });
				cipher.setAAD(aad);
				const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
				return prefix + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
			} catch {
				throw credentialError();
			}
		},
		async openCredential(value, context) {
			try {
				const aad = associatedData(context);
				if (typeof value !== "string" || value.length > maxEnvelopeLength || !value.startsWith(prefix)) {
					throw new Error("Invalid credential envelope");
				}
				const payload = value.slice(prefix.length);
				const bytes = Buffer.from(payload, "base64url");
				if (
					bytes.length <= headerSize ||
					bytes.length > headerSize + maxCredentialSize ||
					bytes.toString("base64url") !== payload
				) {
					throw new Error("Invalid credential payload");
				}
				const key = await loadKey(location, false);
				const nonce = bytes.subarray(0, nonceSize);
				const decipher = createDecipheriv(algorithm, key, nonce, { authTagLength: tagSize });
				decipher.setAAD(aad);
				decipher.setAuthTag(bytes.subarray(nonceSize, headerSize));
				const json = Buffer.concat([decipher.update(bytes.subarray(headerSize)), decipher.final()]);
				return JSON.parse(json.toString("utf8"));
			} catch {
				throw credentialError();
			}
		},
	};
}

const { sealCredential, openCredential } = createCredentialStore();

export { createCredentialStore, openCredential, sealCredential };
