import http from "node:http";

// Read only the worker's loopback endpoints. Bound both time and response size.
async function readConnectorEndpoint(port, path, limit) {
	try {
		const response = await new Promise((resolve, reject) => {
			http.get({ hostname: "127.0.0.1", port, path, signal: AbortSignal.timeout(750) }, resolve).once(
				"error",
				reject,
			);
		});
		if (response.statusCode !== 200) {
			response.destroy();
			return null;
		}
		const chunks = [];
		let size = 0;
		for await (const chunk of response) {
			size += chunk.length;
			if (size > limit) {
				response.destroy();
				return null;
			}
			chunks.push(chunk);
		}
		return Buffer.concat(chunks, size).toString("utf8");
	} catch {
		return null;
	}
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

function readyConnectionCount(body) {
	try {
		// This counts registered links; the ha_connections gauge can include ones still dialing.
		return count(JSON.parse(body)?.readyConnections);
	} catch {
		return null;
	}
}

function connectorMetrics(body) {
	const locations = new Set();
	let requests = null;
	let errors = null;
	for (const line of body.split("\n")) {
		const location = /^cloudflared_tunnel_server_locations\{([^{}]*)\}\s+(\S+)/.exec(line);
		if (location && Number(location[2]) === 1 && locations.size < 16) {
			const code = /(?:^|,)edge_location="([A-Za-z0-9]{3,8})"(?:,|$)/.exec(location[1])?.[1];
			if (code) locations.add(code.toUpperCase());
			continue;
		}
		const counter = /^cloudflared_tunnel_(total_requests|request_errors)\s+(\S+)/.exec(line);
		if (counter?.[1] === "total_requests") requests = count(Number(counter[2]));
		else if (counter) errors = count(Number(counter[2]));
	}
	return {
		edge_locations: [...locations].sort(),
		total_requests: requests,
		request_errors: errors,
	};
}

function connectorMetricsPort(text) {
	const port = Number(text.match(/Starting metrics server on 127\.0\.0\.1:(\d{1,5})\/metrics\b/)?.[1]);
	return port > 0 && port <= 65535 ? port : null;
}

async function scrapeConnectorMetrics(port) {
	const body = await readConnectorEndpoint(port, "/metrics", 256 * 1024);
	return body === null ? null : connectorMetrics(body);
}

function connectorMetricsSnapshot(ready, metrics) {
	const activeConnections = readyConnectionCount(ready);
	return metrics || activeConnections !== null
		? {
				edge_locations: metrics?.edge_locations ?? [],
				active_connections: activeConnections,
				total_requests: metrics?.total_requests ?? null,
				request_errors: metrics?.request_errors ?? null,
			}
		: null;
}

export { connectorMetricsPort, connectorMetricsSnapshot, readConnectorEndpoint, scrapeConnectorMetrics };
