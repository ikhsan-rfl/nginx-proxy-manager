const up = async (knex) => {
	await knex.schema.createTable("cloudflare_account", (table) => {
		table.increments("id");
		table.string("name", 80).notNullable().unique();
		table.string("account_id", 32).notNullable();
		table.string("tunnel_id", 36).notNullable();
		table.string("token_environment", 80).notNullable();
		table.text("domains").notNullable();
		table.unique(["account_id", "tunnel_id"]);
	});
	await knex.schema.createTable("cloudflare_publication", (table) => {
		table.string("id", 36).primary();
		table.integer("host_id").unsigned().notNullable();
		table.string("mode", 8).notNullable();
		table.string("hostname", 253).nullable().unique();
		table.integer("account_id").unsigned().nullable().references("id").inTable("cloudflare_account");
		table.string("zone_id", 32).nullable();
		table.string("status", 20).notNullable();
		table.string("expires_on", 32).nullable();
		table.unique(["host_id", "mode"]);
	});
};

const down = async (knex) => {
	await knex.schema.dropTable("cloudflare_publication");
	await knex.schema.dropTable("cloudflare_account");
};

export { up, down };
