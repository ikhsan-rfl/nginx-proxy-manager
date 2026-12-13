import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { hostname as localHostname, networkInterfaces } from "node:os";
import internalNginx from "../internal/nginx.js";
import { aliasFor, normalizeHostname } from "./cloudflare.js";
import errs from "./error.js";
import { isValid } from "./nginx-values.js";
import utils from "./utils.js";

const dir = "/data/nginx/cloudflare";
const file = `${dir}/ingress.conf`;
const PORT = 9180;
const defaultServer = `server { listen 127.0.0.1:${PORT} default_server; server_name _; return 404; }\n`;
const template = new URL("../templates/cloudflare_host.conf", import.meta.url);

function tunnelOrigin() {
	return process.env.CLOUDFLARE_NAMED_TUNNELS === "true" && Number(process.env.NPM_ADMIN_PORT) !== PORT
		? `http://127.0.0.1:${PORT}`
		: null;
}

async function assertTunnelHost(host) {
	// A separate listener must never silently skip IP ACLs, custom locations or config.
	if (host.access_list_id || host.caching_enabled || host.advanced_config?.trim() || host.locations?.length) {
		throw new errs.ValidationError(
			"Cloudflare publishing currently requires a Proxy Host without access lists, asset caching, custom locations, or advanced configuration.",
		);
	}
	for (const name of ["server_proxy", "http", "http_top", "root", "root_top"]) {
		try {
			await fs.access(`/data/nginx/custom/${name}.conf`);
		} catch (err) {
			if (err.code === "ENOENT") continue;
			throw err;
		}
		throw new errs.ValidationError("Cloudflare publishing is unavailable with global custom Nginx configuration.");
	}
	const port = Number(host.forward_port);
	const address = host.forward_host?.toLowerCase();
	const ip = address?.replace(/^\[|\]$/g, "") ?? "";
	const validHost =
		/^[a-z0-9_][a-z0-9._-]*\.?$/i.test(address ?? "") ||
		(address?.startsWith("[") && address.endsWith("]") && net.isIPv6(ip));
	if (
		!["http", "https"].includes(host.forward_scheme) ||
		!validHost ||
		!isValid("forwardHost", host.forward_host) ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535
	) {
		throw new errs.ValidationError("Cloudflare publishing requires a plain HTTP or HTTPS upstream host and port.");
	}
	const blocked = [Number(process.env.NPM_ADMIN_PORT || 81), 3000, PORT];
	const local =
		["localhost", "npm", "nginxproxymanager", localHostname().toLowerCase(), "0.0.0.0", "::", "::1"].includes(ip) ||
		/^127\./.test(ip) ||
		Object.values(networkInterfaces())
			.flat()
			.some((entry) => entry?.address === ip);
	if (local && blocked.includes(port)) {
		throw new errs.ValidationError("The NPM management or tunnel listener cannot be published.");
	}
}

async function renderTunnelHost(row, host, source = null) {
	if (!/^[a-f0-9-]{36}$/.test(row.id) || !row.hostname || normalizeHostname(row.hostname) !== row.hostname) {
		throw new errs.ValidationError("Invalid Cloudflare publication.");
	}
	await assertTunnelHost(host);
	return utils.getRenderEngine().parseAndRender(source ?? (await fs.readFile(template, "utf8")), {
		...host,
		alias: aliasFor(row.id),
		id: row.id,
		hostname: row.hostname,
	});
}

async function put(content) {
	await fs.mkdir(dir, { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temporary, content, { flag: "wx", mode: 0o600 });
		await fs.rename(temporary, file);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

function probe(alias) {
	return new Promise((resolve) => {
		const req = http.get(
			{
				hostname: "127.0.0.1",
				port: PORT,
				path: "/_npm_tunnel_ready",
				headers: { Host: alias, Connection: "close" },
			},
			(response) => {
				response.resume();
				resolve(response.statusCode);
			},
		);
		req.setTimeout(500, () => req.destroy());
		req.once("error", () => resolve(0));
	});
}

function closeTunnelIngress(id) {
	aliasFor(id); // Validate the identifier before using it as a path segment.
	return fs.rm(`${dir}/${id}.open`, { force: true });
}

async function applyTunnelIngress(entries, changed, expected) {
	if (changed && expected === 404) await closeTunnelIngress(changed);
	if (expected === 204 && !entries.some(({ row }) => row.id === changed)) {
		throw new errs.ConfigurationError("The Cloudflare tunnel is no longer available to publish.");
	}
	const before = await fs.readFile(file, "utf8").catch((err) => {
		if (err.code === "ENOENT") return null;
		throw err;
	});
	if (before === null && !entries.length) return;
	const source = await fs.readFile(template, "utf8");
	const conf =
		defaultServer +
		(await Promise.all(entries.map(({ row, host }) => renderTunnelHost(row, host, source)))).join("\n");
	await fs.mkdir(dir, { recursive: true });
	const allowed = new Set(entries.map(({ row }) => `${row.id}.open`));
	for (const name of await fs.readdir(dir)) {
		if (/^[a-f0-9-]{36}\.open$/.test(name) && !allowed.has(name)) await fs.rm(`${dir}/${name}`, { force: true });
	}
	await put(conf);
	try {
		const running = await fs.access("/run/nginx/nginx.pid").then(
			() => true,
			() => false,
		);
		if (!running && !changed) await internalNginx.test();
		else await internalNginx.reload();
		for (const name of allowed) await fs.writeFile(`${dir}/${name}`, "", { mode: 0o600 });
		if (!changed) return;
		for (let attempt = 0; attempt < 20; attempt++) {
			const status = await probe(aliasFor(changed));
			if (status === expected && (expected !== 204 || (await probe("unmatched-npm.invalid")) === 404)) return;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("Private listener did not apply the expected route.");
	} catch {
		// Restore known-good files if publication failed. During revocation, leave the
		// safer candidate on disk; also close the external mapping before reporting failure.
		if (expected !== 404) {
			if (changed) await closeTunnelIngress(changed);
			if (before === null) await fs.rm(file, { force: true });
			else await put(before);
			await internalNginx.reload().catch(() => {});
		}
		throw new errs.ConfigurationError(
			"Nginx could not apply Cloudflare ingress. Check the private port and Nginx configuration.",
		);
	}
}

export { applyTunnelIngress, assertTunnelHost, closeTunnelIngress, renderTunnelHost, tunnelOrigin };
