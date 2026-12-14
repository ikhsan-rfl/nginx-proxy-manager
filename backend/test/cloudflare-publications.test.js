import assert from "node:assert/strict";
import test from "node:test";
import knex from "knex";
import { publishedHostIds } from "../internal/cloudflare-publications.js";
import { up } from "../migrations/20261213000000_cloudflare_tunnels.js";

test("published host IDs include active named and running Quick Tunnels only", async (t) => {
	const database = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
	t.after(() => database.destroy());
	await up(database);
	await database.schema.createTable("proxy_host", (table) => {
		table.increments("id");
		table.integer("enabled");
		table.integer("is_deleted");
	});
	await database("proxy_host").insert(
		Array.from({ length: 10 }, (_, index) => ({
			id: index + 1,
			enabled: index === 6 ? 0 : 1,
			is_deleted: index === 7 ? 1 : 0,
		})),
	);
	const named = (id, status = "active") => ({ id: `named-${id}`, host_id: id, mode: "named", status });
	const quick = (id, expires_on) => ({ id: `quick-${id}`, host_id: id, mode: "quick", status: "active", expires_on });
	const future = new Date(Date.now() + 60_000).toISOString();
	const past = new Date(Date.now() - 60_000).toISOString();
	await database("cloudflare_publication").insert([
		named(1),
		quick(1, future),
		quick(2, future),
		quick(3, past),
		quick(4, future),
		named(5, "pending"),
		named(6, "cleanup_required"),
		named(7),
		named(8),
		named(9),
		quick(10, "invalid"),
		named(11),
	]);
	const running = (id) => id !== "quick-4";
	assert.deepEqual(await publishedHostIds(database, running), [1, 2, 9]);
	// Listing does not modify or attempt cleanup of any publication.
	assert.equal((await database("cloudflare_publication").select("id")).length, 12);
});
