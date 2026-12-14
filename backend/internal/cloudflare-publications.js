// List only IDs so the Proxy Hosts table never needs tunnel URLs or account data.
export async function publishedHostIds(database, isQuickRunning) {
	const active = await database("cloudflare_publication as publication")
		.join("proxy_host as host", "host.id", "publication.host_id")
		.where({ "publication.status": "active", "host.enabled": 1, "host.is_deleted": 0 })
		.select("publication.id", "publication.host_id", "publication.mode", "publication.expires_on")
		.orderBy("publication.host_id");
	const now = Date.now();
	const hostIds = new Set();
	for (const { id, host_id, mode, expires_on } of active) {
		if (mode === "named" || (mode === "quick" && Date.parse(expires_on) > now && isQuickRunning(id))) {
			hostIds.add(host_id);
		}
	}
	return [...hostIds];
}
