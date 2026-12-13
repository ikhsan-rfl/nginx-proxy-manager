const up = async (knex) => {
	await knex.schema.createTable("cloudflare_connection", (table) => {
		table.increments("id");
		table.string("name", 80).notNullable();
		table.string("account_id", 32).notNullable().unique();
		table.enum("auth_type", ["manual", "oauth"]).notNullable();
		table.text("domains", "mediumtext").notNullable();
		table.string("tunnel_name", 80).notNullable().unique();
		table.string("tunnel_id", 36).nullable();
		table.text("api_credential").nullable();
		table.text("connector_credential").nullable();
	});
	await knex.schema.alterTable("cloudflare_publication", (table) => {
		table.integer("connection_id").unsigned().nullable().references("id").inTable("cloudflare_connection");
		table.index(["connection_id"]);
	});
};

const down = async (knex) => {
	// A schema rollback cannot safely clean up remote managed tunnels.
	if (await knex("cloudflare_connection").first("id")) {
		throw new Error("Delete managed Cloudflare connections before rolling back this migration.");
	}
	await knex.schema.alterTable("cloudflare_publication", (table) => {
		table.dropForeign(["connection_id"]);
		table.dropIndex(["connection_id"]);
	});
	await knex.schema.alterTable("cloudflare_publication", (table) => {
		table.dropColumn("connection_id");
	});
	await knex.schema.dropTable("cloudflare_connection");
};

export { down, up };
