import db from "../db.js";
import errs from "./error.js";

const queues = new Map();

function withCloudflareLock(key, operation) {
	const previous = queues.get(key) ?? Promise.resolve();
	const result = previous.then(operation);
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	queues.set(key, settled);
	return result.finally(() => {
		if (queues.get(key) === settled) queues.delete(key);
	});
}

const withProxyHostLock = (id, operation) => withCloudflareLock(`host:${id}`, operation);

async function ensureProxyHostNotPublished(id) {
	if (await db()("cloudflare_publication").where({ host_id: id }).first("id")) {
		throw new errs.ValidationError("Stop or unpublish this Proxy Host's Cloudflare tunnels before changing it.");
	}
}

export { ensureProxyHostNotPublished, withCloudflareLock, withProxyHostLock };
