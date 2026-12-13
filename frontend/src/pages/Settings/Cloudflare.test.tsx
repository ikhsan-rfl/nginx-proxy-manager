import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import type { Window as HappyDOMWindow } from "happy-dom";
import { StrictMode } from "react";
import { BrowserRouter } from "react-router-dom";
import AuthStore from "src/modules/AuthStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Cloudflare from "./Cloudflare";
import Settings from "./index";

const endpoint = "/api/cloudflare/accounts";
const connectionsEndpoint = "/api/cloudflare/connections";
const oauthEndpoint = "/api/cloudflare/oauth";
const settingsPath = "/settings?tab=cloudflare";
const callbackPath = "/api/cloudflare/oauth/callback";
const npmOrigin = "https://npm.example.com";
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
const oauthSelection = {
	selection_id: "s".repeat(43),
	accounts: [
		{ name: "First account", account_id: "c".repeat(32), domains: details.domains },
		{ name: "Second account", account_id: "d".repeat(32), domains: managed.domains },
	],
};
const callback = { state: "a".repeat(43), code: "temporary-test-code+/=" };
const callbackFragment = new URLSearchParams({ cloudflare_state: callback.state, cloudflare_code: callback.code });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const fetchMock = vi.fn<typeof fetch>();
let accounts: (typeof account)[];
let connections: (typeof managed)[];
let deleteError: string | undefined;
let replaceError: string | undefined;
let oauthAvailable: boolean;
let authorizationUrl: string | undefined;

beforeEach(() => {
	accounts = [];
	connections = [];
	deleteError = undefined;
	replaceError = undefined;
	oauthAvailable = false;
	authorizationUrl = undefined;
	(window as unknown as HappyDOMWindow).happyDOM.setURL(`${npmOrigin}${settingsPath}`);
	window.history.replaceState(null, "", settingsPath);
	AuthStore.set({ token: "test-npm-session", expires: Math.floor(Date.now() / 1000) + 3600 });
	fetchMock.mockImplementation(async (url, init) => {
		if (url === connectionsEndpoint && init?.method === "GET") {
			return json({ connections, managed_available: true, oauth_available: oauthAvailable });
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
				connection.id === 1 ? { ...connection, token_configured: true } : connection,
			);
			return json(connections.find(({ id }) => id === 1));
		}
		if (url === `${oauthEndpoint}/start` && init?.method === "POST" && authorizationUrl) {
			return json({ authorization_url: authorizationUrl });
		}
		if (url === `${oauthEndpoint}/complete` && init?.method === "POST") {
			expect(window.location.hash).toBe("");
			return json(oauthSelection);
		}
		if (url === `${oauthEndpoint}/connect` && init?.method === "POST") {
			const { account_id } = JSON.parse(String(init.body));
			const choice = oauthSelection.accounts.find((account) => account.account_id === account_id);
			if (!choice) throw new Error("Unexpected account choice");
			const saved = { ...managed, ...choice, auth_type: "oauth" };
			connections.push(saved);
			return json(saved);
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
	window.history.replaceState(null, "", "/");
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

function renderSettingsPage(roles = ["admin"]) {
	const client = new QueryClient();
	client.setQueryData(["user", "me"], { roles, permissions: { proxyHosts: "manage" } });
	return render(
		<StrictMode>
			<QueryClientProvider client={client}>
				<BrowserRouter>
					<Settings />
				</BrowserRouter>
			</QueryClientProvider>
		</StrictMode>,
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

	it("adds a manual connection with a masked API token and no environment variable", async () => {
		const client = new QueryClient();
		renderSettings(client);
		await screen.findByText(/OAuth is not configured/);
		expect(screen.getByRole("button", { name: "Connect to Cloudflare" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Manual connection" }));
		const dialog = within(await screen.findByRole("dialog", { name: "Manual connection" }));
		const token = dialog.getByLabelText("Cloudflare API token");
		expect(token).toHaveAttribute("type", "password");
		expect(token).toHaveValue("");
		expect(dialog.queryByText(/CLOUDFLARE_API_TOKEN_/)).not.toBeInTheDocument();
		fireEvent.change(dialog.getByRole("textbox", { name: "Account name" }), {
			target: { value: ` ${managed.name} ` },
		});
		const accountId = dialog.getByRole("textbox", { name: "Cloudflare account ID" });
		fireEvent.change(accountId, { target: { value: "not-an-account-id" } });
		const connect = dialog.getByRole("button", { name: "Connect account" });
		fireEvent.click(connect);
		expect(dialog.getByRole("alert")).toHaveTextContent("32 hexadecimal characters");

		fireEvent.change(accountId, { target: { value: ` ${managed.account_id.toUpperCase()} ` } });
		fireEvent.click(connect);
		expect(dialog.getByRole("alert")).toHaveTextContent("Enter a valid Cloudflare API token");
		fireEvent.change(token, { target: { value: "invalid token" } });
		fireEvent.click(connect);
		expect(dialog.getByRole("alert")).toHaveTextContent("Enter a valid Cloudflare API token");
		expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);

		fireEvent.change(token, { target: { value: manualApiToken } });
		fireEvent.click(connect);
		expect(token).toHaveValue("");
		expect(await screen.findByRole("heading", { name: managed.name })).toBeInTheDocument();
		expect(await screen.findByText(managed.domains[0].name)).toBeInTheDocument();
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

	it("replaces only manual API tokens and clears the input even when replacement fails", async () => {
		connections = [
			{ ...managed, tunnel_id: details.tunnel_id, token_configured: false },
			{ ...managed, id: 2, name: "OAuth account", auth_type: "oauth", account_id: "d".repeat(32) },
		];
		replaceError = "Cloudflare denied access to this account.";
		const client = new QueryClient();
		renderSettings(client);
		const replace = await screen.findByRole("button", { name: "Replace API token" });
		const missingCredentials = "Cloudflare credentials are not configured for this connection.";
		expect(screen.getByText(missingCredentials)).toBeVisible();
		expect(screen.getByRole("heading", { name: "OAuth account" })).toBeVisible();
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
			connections: [
				{ id: 1, tunnelId: details.tunnel_id, tokenConfigured: true },
				{ id: 2, authType: "oauth" },
			],
		});
	});

	it("exchanges a callback once in StrictMode, then connects only the chosen account", async () => {
		oauthAvailable = true;
		window.history.replaceState(null, "", `${settingsPath}#${callbackFragment}`);
		renderSettingsPage();

		const dialog = within(await screen.findByRole("dialog", { name: "Choose an account" }));
		expect(window.location.hash).toBe("");
		expect(window.location.search).toBe("?tab=cloudflare");
		const completion = fetchMock.mock.calls.filter(([url]) => url === `${oauthEndpoint}/complete`);
		expect(completion).toEqual([
			[
				`${oauthEndpoint}/complete`,
				expect.objectContaining({
					method: "POST",
					body: JSON.stringify(callback),
					headers: expect.objectContaining({ Authorization: "Bearer test-npm-session" }),
				}),
			],
		]);
		const connect = dialog.getByRole("button", { name: "Connect account" });
		expect(connect).toBeDisabled();
		expect(fetchMock.mock.calls.some(([url]) => url === `${oauthEndpoint}/connect`)).toBe(false);
		const chosen = oauthSelection.accounts[1];
		fireEvent.change(dialog.getByRole("combobox", { name: "Cloudflare account" }), {
			target: { value: chosen.account_id },
		});
		expect(dialog.getByText(chosen.domains[0].name)).toBeVisible();
		expect(dialog.queryByText(details.domains[0].name)).not.toBeInTheDocument();
		fireEvent.click(connect);
		expect(await screen.findByRole("heading", { name: chosen.name })).toBeInTheDocument();
		expect(fetchMock).toHaveBeenCalledWith(
			`${oauthEndpoint}/connect`,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ selection_id: oauthSelection.selection_id, account_id: chosen.account_id }),
			}),
		);
	});

	it.each([
		{ condition: "the provider returned an error", fragment: "cloudflare_error=1", authenticated: true },
		{
			condition: "the callback is malformed",
			fragment: `${callbackFragment}&cloudflare_state=extra`,
			authenticated: true,
		},
		{ condition: "there is no stored session", fragment: String(callbackFragment), authenticated: false },
	])("scrubs the callback without exchanging it when $condition", async ({ fragment, authenticated }) => {
		if (!authenticated) AuthStore.clear();
		window.history.replaceState(null, "", `${settingsPath}#${fragment}`);
		renderSettingsPage();

		expect(await screen.findByRole("alert")).toHaveTextContent("Could not complete Cloudflare authorization.");
		expect(window.location.hash).toBe("");
		expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
	});

	it.each([
		{
			provider: "https://login.example.com",
			browserOrigin: npmOrigin,
			callbackUrl: `${npmOrigin}${callbackPath}`,
			error: "Could not start Cloudflare authorization.",
		},
		{
			provider: "https://dash.cloudflare.com",
			browserOrigin: npmOrigin,
			callbackUrl: `https://other-npm.example.com${callbackPath}`,
			error: "using the same address",
		},
		{
			provider: "https://dash.cloudflare.com",
			browserOrigin: npmOrigin,
			callbackUrl: `http://npm.example.com${callbackPath}`,
			error: "using the same address",
		},
		{
			provider: "https://dash.cloudflare.com",
			browserOrigin: "http://npm.example.com:81",
			callbackUrl: `http://npm.example.com:3081${callbackPath}`,
			error: "using the same address",
		},
		{
			provider: "https://dash.cloudflare.com",
			browserOrigin: "http://npm.example.com:81",
			callbackUrl: `http://npm.example.com:81${callbackPath}`,
			error: null,
		},
		{
			provider: "https://dash.cloudflare.com",
			browserOrigin: npmOrigin,
			callbackUrl: `${npmOrigin}${callbackPath}`,
			error: null,
		},
	])(
		"checks the authorization URL ($provider, $callbackUrl)",
		async ({ provider, browserOrigin, callbackUrl, error }) => {
			(window as unknown as HappyDOMWindow).happyDOM.setURL(`${browserOrigin}${settingsPath}`);
			oauthAvailable = true;
			authorizationUrl = `${provider}/oauth2/auth?${new URLSearchParams({ redirect_uri: callbackUrl })}`;
			const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
			renderSettingsPage();
			const start = screen.getByRole("button", { name: "Connect to Cloudflare" });
			await waitFor(() => expect(start).toBeEnabled());
			fireEvent.click(start);

			if (error) {
				expect(await screen.findByRole("alert")).toHaveTextContent(error);
				expect(assign).not.toHaveBeenCalled();
			} else {
				await waitFor(() => expect(assign).toHaveBeenCalledWith(authorizationUrl));
			}
		},
	);

	it("does not load Cloudflare settings or exchange callbacks for non-admin users", async () => {
		window.history.replaceState(null, "", `${settingsPath}#${callbackFragment}`);
		renderSettingsPage([]);
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("heading", { name: "Managed connections" })).not.toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "External tunnel profiles" })).not.toBeInTheDocument();
	});
});
