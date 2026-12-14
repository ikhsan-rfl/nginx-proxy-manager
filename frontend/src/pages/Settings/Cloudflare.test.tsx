import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import { MemoryRouter } from "react-router-dom";
import AuthStore from "src/modules/AuthStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Cloudflare from "./Cloudflare";
import Settings from "./index";

const endpoint = "/api/cloudflare/accounts";
const connectionsEndpoint = "/api/cloudflare/connections";
const connectorHealthEndpoint = "/api/cloudflare/connector-health";
const settingsPath = "/settings?tab=cloudflare";
const details = {
	name: "Personal",
	account_id: "a".repeat(32),
	tunnel_id: "22aeadd4-858c-4f0c-9d71-9e48ff09dfd0",
	token_environment: "CLOUDFLARE_API_TOKEN_PERSONAL",
	domains: [{ name: "example.com", zone_id: "b".repeat(32) }],
};
const account = { ...details, id: 1, token_configured: true };
const manualApiToken = "fixture-manual-api-token";
const replacementApiToken = "fixture-replacement-api-token";
const managed = {
	id: 1,
	name: "Managed account",
	account_id: "f".repeat(32),
	auth_type: "manual",
	domains: [{ name: "managed.example.com", zone_id: "e".repeat(32) }],
	tunnel_id: null as string | null,
	token_configured: true,
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const fetchMock = vi.fn<typeof fetch>();
let accounts: (typeof account)[];
let connections: (typeof managed)[];
let connectors: unknown[];
let deleteError: string | undefined;
let replaceError: string | undefined;

beforeEach(() => {
	accounts = [];
	connections = [];
	connectors = [];
	deleteError = undefined;
	replaceError = undefined;
	AuthStore.set({ token: "test-npm-session", expires: Math.floor(Date.now() / 1000) + 3600 });
	fetchMock.mockImplementation(async (url, init) => {
		if (url === connectionsEndpoint && init?.method === "GET") {
			return json({ connections, managed_available: true });
		}
		if (url === connectorHealthEndpoint && init?.method === "GET") {
			return json({ connectors });
		}
		if (url === connectionsEndpoint && init?.method === "POST") {
			const { name, account_id } = JSON.parse(String(init.body));
			const saved = { ...managed, name, account_id };
			connections.push(saved);
			return json(saved, 201);
		}
		if (url === `${connectionsEndpoint}/1/token` && init?.method === "PUT") {
			if (replaceError) return json({ error: { message: replaceError } }, 400);
			connections = connections.map((connection) =>
				connection.id === 1 ? { ...connection, auth_type: "manual", token_configured: true } : connection,
			);
			return json(connections.find(({ id }) => id === 1));
		}
		if (url === endpoint && init?.method === "GET") {
			return json({ accounts, named_available: true, quick_available: true });
		}
		if (url === endpoint && init?.method === "POST") {
			const saved = { ...JSON.parse(String(init.body)), id: accounts.length + 1, token_configured: true };
			accounts.push(saved);
			return json(saved);
		}
		if (url === `${endpoint}/1` && init?.method === "PUT") {
			const saved = { ...JSON.parse(String(init.body)), id: 1, token_configured: false };
			accounts = accounts.map((item) => (item.id === 1 ? saved : item));
			return json(saved);
		}
		if (url === `${endpoint}/1` && init?.method === "DELETE") {
			if (deleteError) return json({ error: { message: deleteError } }, 409);
			accounts = accounts.filter(({ id }) => id !== 1);
			return json({});
		}
		throw new Error(`Unexpected request: ${init?.method} ${url}`);
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	AuthStore.clear();
	vi.unstubAllGlobals();
	fetchMock.mockReset();
});

function renderSettings(client = new QueryClient()) {
	return render(
		<QueryClientProvider client={client}>
			<EasyModal.Provider>
				<Cloudflare />
			</EasyModal.Provider>
		</QueryClientProvider>,
	);
}

function renderSettingsPage(roles: string[]) {
	const client = new QueryClient();
	client.setQueryData(["user", "me"], { roles, permissions: { proxyHosts: "manage" } });
	return render(
		<QueryClientProvider client={client}>
			<MemoryRouter initialEntries={[settingsPath]}>
				<Settings />
			</MemoryRouter>
		</QueryClientProvider>,
	);
}

const setField = (label: string, value: string, index = 0) => {
	fireEvent.change(screen.getAllByRole("textbox", { name: label })[index], { target: { value } });
};

async function enterAccount(name = details.name, domain = "EXAMPLE.COM.") {
	const add = screen.getByRole("button", { name: "Add external profile" });
	await waitFor(() => expect(add).toBeEnabled());
	fireEvent.click(add);
	setField("Account name", name);
	setField("Cloudflare account ID", details.account_id.toUpperCase());
	setField("Named tunnel ID", details.tunnel_id);
	setField("API token environment variable", details.token_environment);
	setField("Domain name", domain);
	setField("Cloudflare zone ID", details.domains[0].zone_id);
}

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("Cloudflare settings", () => {
	it("saves multiple accounts and domain/zone pairs, and loads them again from the API", async () => {
		const settings = renderSettings();
		await enterAccount();
		fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
		setField("Domain name", "example.net", 1);
		setField("Cloudflare zone ID", "c".repeat(32), 1);
		save();
		await screen.findByRole("heading", { name: "Personal" });
		expect(fetchMock).toHaveBeenCalledWith(
			endpoint,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					...details,
					domains: [...details.domains, { name: "example.net", zone_id: "c".repeat(32) }],
				}),
			}),
		);
		await enterAccount("Work", "example.org");
		setField("API token environment variable", "CLOUDFLARE_API_TOKEN_WORK");
		save();
		await screen.findByRole("heading", { name: "Work" });

		settings.unmount();
		renderSettings();
		expect(await screen.findByRole("heading", { name: "Personal" })).toBeVisible();
		expect(screen.getByRole("heading", { name: "Work" })).toBeVisible();
		for (const domain of ["example.com", "example.net", "example.org"]) {
			expect(screen.getByText(domain)).toBeVisible();
		}
	});

	it("updates a profile using its numeric ID and uses the server token status", async () => {
		accounts = [account];
		renderSettings();
		await screen.findByText("Token configured");
		fireEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getByRole("textbox", { name: "API token environment variable" })).toHaveValue(
			details.token_environment,
		);
		setField("Account name", "Renamed");
		save();
		expect(await screen.findByRole("heading", { name: "Renamed" })).toBeVisible();
		expect(screen.getByText("Token not configured")).toBeVisible();
		expect(fetchMock).toHaveBeenCalledWith(
			`${endpoint}/1`,
			expect.objectContaining({ method: "PUT", body: JSON.stringify({ ...details, name: "Renamed" }) }),
		);
	});

	it("does not send token values, URL-shaped domains, or duplicate domain rows", async () => {
		renderSettings();
		await enterAccount();
		setField("API token environment variable", "not-an-environment-variable");
		save();
		expect(screen.getByRole("alert")).toHaveTextContent("Enter an environment variable starting with");
		setField("API token environment variable", details.token_environment);
		setField("Domain name", "https://example.com/path");
		save();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Enter a valid domain name instead of https://example.com/path.",
		);
		setField("Domain name", "example.com");
		fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
		setField("Domain name", "EXAMPLE.COM.", 1);
		setField("Cloudflare zone ID", "c".repeat(32), 1);
		save();
		expect(screen.getByRole("alert")).toHaveTextContent("example.com is already listed for this account.");
		expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Remove domain 2" }));
		save();
		expect(await screen.findByRole("heading", { name: "Personal" })).toBeVisible();
	});

	it("confirms deletes and leaves a blocked account in the list with an accessible server error", async () => {
		accounts = [account];
		const message = "<strong>Clean up the publication first.</strong>";
		deleteError = message;
		renderSettings();
		fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
		const dialog = within(await screen.findByRole("dialog"));
		expect(dialog.getByText(/Remove Personal from Nginx Proxy Manager/)).toBeVisible();
		expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
		fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
		const alert = await dialog.findByRole("alert");
		expect(alert).toHaveTextContent(message);
		expect(alert.querySelector("strong")).toBeNull();
		expect(screen.getByRole("heading", { name: "Personal" })).toBeInTheDocument();
		deleteError = undefined;
		fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
		expect(await screen.findByText("No external tunnel profiles yet.")).toBeVisible();
	});

	it("adds an account with a masked API token and no environment variable", async () => {
		const client = new QueryClient();
		renderSettings(client);
		const addAccount = await screen.findByRole("button", { name: "Add account" });
		await waitFor(() => expect(addAccount).toBeEnabled());
		expect(fetchMock).not.toHaveBeenCalledWith(connectorHealthEndpoint, expect.anything());
		expect(screen.queryByRole("button", { name: "Connect to Cloudflare" })).not.toBeInTheDocument();
		fireEvent.click(addAccount);
		const dialog = within(await screen.findByRole("dialog", { name: "Add account" }));
		const token = dialog.getByLabelText("Cloudflare API token");
		expect(token).toHaveAttribute("type", "password");
		expect(token).toHaveValue("");
		expect(dialog.queryByText(/CLOUDFLARE_API_TOKEN_/)).not.toBeInTheDocument();
		fireEvent.change(dialog.getByRole("textbox", { name: "Account name" }), {
			target: { value: ` ${managed.name} ` },
		});
		const accountId = dialog.getByRole("textbox", { name: "Cloudflare account ID" });
		fireEvent.change(accountId, { target: { value: "not-an-account-id" } });
		const submit = dialog.getByRole("button", { name: "Add account" });
		fireEvent.click(submit);
		expect(dialog.getByRole("alert")).toHaveTextContent("32 hexadecimal characters");

		fireEvent.change(accountId, { target: { value: ` ${managed.account_id.toUpperCase()} ` } });
		fireEvent.click(submit);
		expect(dialog.getByRole("alert")).toHaveTextContent("Enter a valid Cloudflare API token");
		fireEvent.change(token, { target: { value: "invalid token" } });
		fireEvent.click(submit);
		expect(dialog.getByRole("alert")).toHaveTextContent("Enter a valid Cloudflare API token");
		expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);

		fireEvent.change(token, { target: { value: manualApiToken } });
		fireEvent.click(submit);
		expect(token).toHaveValue("");
		const managedConnections = within(await screen.findByRole("region", { name: "Managed connections" }));
		expect(await managedConnections.findByRole("heading", { name: managed.name })).toBeInTheDocument();
		expect(await managedConnections.findByText(managed.domains[0].name)).toBeVisible();
		expect(managedConnections.getByText("Cloudflare API token")).toBeVisible();
		expect(fetchMock).toHaveBeenCalledWith(
			connectionsEndpoint,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ name: managed.name, account_id: managed.account_id, api_token: manualApiToken }),
				headers: expect.objectContaining({ Authorization: "Bearer test-npm-session" }),
			}),
		);
		expect(client.getMutationCache().getAll()).toHaveLength(0);
		expect(JSON.stringify(client.getQueryData(["cloudflare", "connections"]))).not.toContain(manualApiToken);
		expect(document.body).not.toHaveTextContent(manualApiToken);
	});

	it.each(["manual", "oauth"])("replaces credentials on a %s connection", async (authType) => {
		connections = [{ ...managed, auth_type: authType, tunnel_id: details.tunnel_id, token_configured: false }];
		replaceError = "Cloudflare denied access to this account.";
		const client = new QueryClient();
		renderSettings(client);
		const replace = await screen.findByRole("button", { name: "Replace API token" });
		const missingCredentials =
			authType === "oauth"
				? "OAuth sign-in is no longer supported. Replace the API token to manage this connection."
				: "Cloudflare credentials are not configured for this connection.";
		expect(screen.getByText(missingCredentials)).toBeVisible();
		if (authType === "oauth") {
			expect(screen.getByRole("button", { name: "Refresh domains" })).toBeDisabled();
			expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
		}
		fireEvent.click(replace);
		const dialog = within(await screen.findByRole("dialog", { name: "Replace API token" }));
		expect(dialog.getByText(/Enter a new token for Managed account/)).toBeVisible();
		const token = dialog.getByLabelText("Cloudflare API token");
		const submit = dialog.getByRole("button", { name: "Replace API token" });
		expect(token).toHaveValue("");
		fireEvent.change(token, { target: { value: manualApiToken } });
		fireEvent.click(submit);
		expect(await dialog.findByRole("alert")).toHaveTextContent(replaceError);
		expect(token).toHaveValue("");

		replaceError = undefined;
		fireEvent.change(token, { target: { value: replacementApiToken } });
		fireEvent.click(submit);
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Replace API token" })).not.toBeInTheDocument(),
		);
		expect(fetchMock).toHaveBeenCalledWith(
			`${connectionsEndpoint}/1/token`,
			expect.objectContaining({ method: "PUT", body: JSON.stringify({ api_token: replacementApiToken }) }),
		);
		expect(screen.getByRole("heading", { name: managed.name })).toBeVisible();
		expect(screen.queryByText(missingCredentials)).not.toBeInTheDocument();
		expect(client.getMutationCache().getAll()).toHaveLength(0);
		expect(client.getQueryData(["cloudflare", "connections"])).toMatchObject({
			connections: [{ id: 1, authType: "manual", tunnelId: details.tunnel_id, tokenConfigured: true }],
		});
	});

	it("shows each managed account's connector health without treating missing metrics as zero", async () => {
		connections = [
			managed,
			{ ...managed, id: 2, name: "Starting account" },
			{ ...managed, id: 3, name: "Offline account" },
			{ ...managed, id: 4, name: "Idle account" },
		];
		connectors = [
			{ connection_id: 2, status: "connecting", metrics: null },
			{
				connection_id: 1,
				status: "connected",
				metrics: {
					edge_locations: ["IAD01", "SJC"],
					active_connections: 2,
					total_requests: 0,
					request_errors: null,
				},
				recovery: {
					connected_since: "2026-12-14T14:32:08.000Z",
					last_interruption: { recovered_at: "2026-12-14T14:32:08.000Z", duration_ms: 127_000 },
					watchdog_restarts: 1,
				},
			},
			{ connection_id: 3, status: "offline", metrics: null },
		];
		renderSettingsPage(["admin"]);
		const connected = within(await screen.findByRole("article", { name: managed.name }));
		expect(await connected.findByText("Connected")).toBeVisible();
		expect(connected.getByText("IAD01, SJC")).toBeVisible();
		expect(connected.getByText("Active connections").closest("dt")?.nextElementSibling).toHaveTextContent(/^2$/);
		expect(connected.getByText("Requests").closest("dt")?.nextElementSibling).toHaveTextContent(/^0$/);
		expect(connected.getByText("Origin/proxy errors").closest("dt")?.nextElementSibling).toHaveTextContent(
			/^Unavailable$/,
		);
		const since = connected.getByText("Connected since").closest("dt")?.nextElementSibling;
		expect(since?.querySelector("time")).toHaveAttribute("datetime", "2026-12-14T14:32:08.000Z");
		expect(connected.getByText(/2 min 7 sec, recovered at/)).toBeVisible();
		expect(connected.getByText("Watchdog restarts").closest("dt")?.nextElementSibling).toHaveTextContent(
			/^1 Since monitoring started\.$/,
		);
		const starting = within(screen.getByRole("article", { name: "Starting account" }));
		expect(starting.getByText("Connecting")).toBeVisible();
		expect(starting.getByText("Unavailable")).toBeVisible();
		const offline = within(screen.getByRole("article", { name: "Offline account" }));
		expect(offline.getByText("Offline")).toBeVisible();
		expect(within(screen.getByRole("article", { name: "Idle account" })).getByText("Not running")).toBeVisible();
		expect(screen.getByText(/does not confirm public reachability/)).toBeVisible();
		expect(fetchMock.mock.calls.filter(([url]) => url === connectorHealthEndpoint)).toHaveLength(1);
	});

	it("does not load Cloudflare settings for non-admin users", async () => {
		renderSettingsPage([]);
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("heading", { name: "Managed connections" })).not.toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "External tunnel profiles" })).not.toBeInTheDocument();
	});
});
