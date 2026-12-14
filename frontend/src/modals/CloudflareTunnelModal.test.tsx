import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudflareTunnel } from "./CloudflareTunnelModal";

const host = {
	id: 18,
	enabled: true,
	domainNames: [
		"APP.EXAMPLE.COM.",
		"example.com",
		"nested.tools.example.com",
		"docs.example.org",
		"notexample.com",
		"*.example.com",
	],
	forwardScheme: "http",
	forwardHost: "app",
	forwardPort: 8080,
};
const hostEndpoint = `/api/cloudflare/hosts/${host.id}`;
const accounts = [
	{
		id: 1,
		name: "Personal",
		account_id: "a".repeat(32),
		tunnel_id: "22aeadd4-858c-4f0c-9d71-9e48ff09dfd0",
		token_environment: "CLOUDFLARE_API_TOKEN_PERSONAL",
		token_configured: true,
		domains: [
			{ name: "example.com", zone_id: "b".repeat(32) },
			{ name: "tools.example.com", zone_id: "c".repeat(32) },
		],
	},
	{
		id: 2,
		name: "Work",
		account_id: "d".repeat(32),
		tunnel_id: "9965c104-2edd-4696-b0da-8a7d66a0b7b7",
		token_environment: "CLOUDFLARE_API_TOKEN_WORK",
		token_configured: true,
		domains: [{ name: "example.org", zone_id: "e".repeat(32) }],
	},
];

const managed = {
	id: accounts[0].id,
	name: "Managed account",
	account_id: "f".repeat(32),
	auth_type: "manual",
	tunnel_id: null,
	token_configured: true,
	domains: [{ name: "tools.example.com", zone_id: "f".repeat(32) }],
};

interface Publication {
	hostname: string | null;
	account_id: number | null;
	connection_id?: number;
	connector_status?: "connecting" | "connected" | "offline";
	status: "active" | "pending" | "cleanup_required";
	expires_on: string | null;
}

const quickPublication = (overrides: Partial<Publication> = {}): Publication => ({
	hostname: "assigned-by-server.trycloudflare.com",
	account_id: null,
	status: "active",
	expires_on: new Date(Date.now() + 60_000).toISOString(),
	...overrides,
});
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
const fetchMock = vi.fn<typeof fetch>();
let settings: { accounts: typeof accounts; quick_available: boolean; named_available: boolean };
let managedSettings: { connections: (typeof managed)[]; managed_available: boolean };
let publications: Record<"named" | "quick", Publication | null>;
let publicationsError: boolean;
let quickError: boolean;
let publishResponse: Promise<Response> | undefined;

beforeEach(() => {
	settings = { accounts, quick_available: true, named_available: true };
	managedSettings = { connections: [], managed_available: true };
	publications = { named: null, quick: null };
	quickError = false;
	publicationsError = false;
	publishResponse = undefined;
	fetchMock.mockImplementation(async (url, init) => {
		if (url === "/api/cloudflare/accounts" && init?.method === "GET") return json(settings);
		if (url === "/api/cloudflare/connections" && init?.method === "GET") {
			return json(managedSettings);
		}
		if (url === hostEndpoint && init?.method === "GET") {
			return publicationsError ? json({ error: { message: "State lookup failed." } }, 503) : json(publications);
		}
		if (init?.method === "POST" && publishResponse) return publishResponse;
		if (url === `${hostEndpoint}/named` && init?.method === "POST") {
			const { hostname, account_id, connection_id } = JSON.parse(String(init.body));
			publications.named = {
				hostname,
				account_id: account_id ?? null,
				status: "active",
				expires_on: null,
				...(connection_id ? { connection_id, connector_status: "connecting" } : {}),
			};
			return json(publications.named);
		}
		if (url === `${hostEndpoint}/quick` && init?.method === "POST") {
			if (quickError) {
				publications.quick = quickPublication({ hostname: null, status: "cleanup_required" });
				return json({ error: { message: "Tunnel started but could not be registered." } }, 502);
			}
			publications.quick = quickPublication();
			return json(publications.quick);
		}
		if (url === `${hostEndpoint}/quick` && init?.method === "DELETE") {
			publications.quick = null;
			return json({});
		}
		throw new Error(`Unexpected request: ${init?.method} ${url}`);
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	fetchMock.mockReset();
});

function renderTunnel(enabled = true, onOpenSettings = vi.fn()) {
	const client = new QueryClient();
	const view = render(
		<QueryClientProvider client={client}>
			<CloudflareTunnel host={{ ...host, enabled }} onOpenSettings={onOpenSettings} />
		</QueryClientProvider>,
	);
	return { ...view, client };
}

async function chooseMode(name: "Temporary link" | "Custom domain") {
	fireEvent.click(screen.getByRole("tab", { name }));
	return within(await screen.findByRole("tabpanel", { name }));
}

const posted = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
const acknowledgement = "I understand this will expose the service to the internet.";
const quickUrl = "https://assigned-by-server.trycloudflare.com";

describe("Cloudflare Tunnel", () => {
	it("asks for confirmation and shows the server's temporary link and expiry without an account", async () => {
		settings.accounts = [];
		const tunnel = renderTunnel();
		const pane = await chooseMode("Temporary link");
		expect(screen.getByText("http://app:8080")).toBeVisible();
		const start = () => pane.getByRole("button", { name: "Start sharing" });
		expect(start()).toBeDisabled();
		fireEvent.click(await pane.findByRole("checkbox", { name: acknowledgement }));
		fireEvent.change(pane.getByRole("combobox", { name: "Stop sharing after" }), { target: { value: "30" } });
		expect(pane.getByRole("checkbox", { name: acknowledgement })).not.toBeChecked();
		expect(pane.getByText(/Anyone with the URL can reach this service/)).toBeVisible();
		fireEvent.click(start());
		expect(posted()).toHaveLength(0);
		fireEvent.click(pane.getByRole("checkbox", { name: acknowledgement }));
		fireEvent.click(start());
		expect(await pane.findByRole("textbox", { name: "Public URL" })).toHaveValue(quickUrl);
		expect(pane.getByText(/Scheduled to stop at/)).toBeVisible();
		expect(posted()).toEqual([[`${hostEndpoint}/quick`, expect.objectContaining({ body: '{"duration":30}' })]]);

		tunnel.unmount();
		renderTunnel();
		expect(await screen.findByRole("textbox", { name: "Public URL" })).toHaveValue(quickUrl);
		const stop = screen.getByRole("button", { name: "Stop sharing" });
		await waitFor(() => expect(stop).toBeEnabled());
		fireEvent.click(stop);
		await screen.findByRole("button", { name: "Start sharing" });
		expect(screen.queryByRole("textbox", { name: "Public URL" })).not.toBeInTheDocument();
		expect(fetchMock).toHaveBeenCalledWith(`${hostEndpoint}/quick`, expect.objectContaining({ method: "DELETE" }));
	});

	it("matches whole hostname labels and publishes only the selected profile and hostname", async () => {
		publications.quick = quickPublication();
		renderTunnel();
		const pane = await chooseMode("Custom domain");
		const select = await pane.findByRole("combobox", { name: "Cloudflare account" });
		const publish = pane.getByRole("button", { name: "Publish domain" });
		expect(publish).toBeDisabled();
		fireEvent.change(select, { target: { value: "external:1" } });
		const hostname = pane.getByRole("combobox", { name: "Public hostname" });
		expect(hostname).toHaveValue("app.example.com");
		expect(
			within(hostname)
				.getAllByRole("option")
				.map((option) => option.textContent),
		).toEqual(["app.example.com", "example.com", "nested.tools.example.com"]);
		fireEvent.click(pane.getByRole("checkbox", { name: acknowledgement }));
		fireEvent.change(hostname, { target: { value: "nested.tools.example.com" } });
		expect(pane.getByRole("checkbox", { name: acknowledgement })).not.toBeChecked();
		expect(pane.getByText("Matching domain: tools.example.com")).toBeVisible();
		expect(await pane.findByText(/Publishing nested.tools.example.com makes this service reachable/)).toBeVisible();
		fireEvent.click(pane.getByRole("checkbox", { name: acknowledgement }));
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeEnabled();
		fireEvent.change(select, { target: { value: "external:2" } });
		expect(pane.getByRole("checkbox", { name: acknowledgement })).not.toBeChecked();
		expect(pane.getByRole("combobox", { name: "Public hostname" })).toHaveValue("docs.example.org");
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeDisabled();
		expect(posted()).toHaveLength(0);
		fireEvent.click(pane.getByRole("checkbox", { name: acknowledgement }));
		fireEvent.click(pane.getByRole("button", { name: "Publish domain" }));
		expect(await pane.findByRole("textbox", { name: "Public URL" })).toHaveValue("https://docs.example.org");
		expect(posted()).toEqual([
			[
				`${hostEndpoint}/named`,
				expect.objectContaining({ body: '{"account_id":2,"hostname":"docs.example.org"}' }),
			],
		]);
		const quick = await chooseMode("Temporary link");
		expect(quick.getByRole("textbox", { name: "Public URL" })).toHaveValue(quickUrl);
	});

	it("shows the configured managed hostname without a connector-status section", async () => {
		managedSettings.connections = [managed];
		renderTunnel();
		const pane = await chooseMode("Custom domain");
		const select = await pane.findByRole("combobox", { name: "Cloudflare account" });
		const managedOption = await pane.findByRole("option", { name: managed.name });
		expect(managedOption).toHaveValue("managed:1");
		expect(await pane.findByRole("option", { name: accounts[0].name })).toHaveValue("external:1");

		fireEvent.change(select, { target: { value: "managed:1" } });
		expect(pane.getByRole("combobox", { name: "Public hostname" })).toHaveValue("nested.tools.example.com");
		expect(pane.getByText("Matching domain: tools.example.com")).toBeVisible();
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeDisabled();
		fireEvent.click(await pane.findByRole("checkbox", { name: acknowledgement }));
		fireEvent.click(pane.getByRole("button", { name: "Publish domain" }));

		expect(await pane.findByRole("textbox", { name: "Configured URL" })).toHaveValue(
			"https://nested.tools.example.com",
		);
		expect(pane.queryByRole("textbox", { name: "Public URL" })).not.toBeInTheDocument();
		expect(pane.getByText("Publication configured.")).toBeVisible();
		expect(pane.queryByText(/Connector (connected|is connecting|is offline)/)).not.toBeInTheDocument();
		expect(pane.queryByText(/Connector status does not confirm/)).not.toBeInTheDocument();
		expect(posted()).toEqual([
			[
				`${hostEndpoint}/named`,
				expect.objectContaining({ body: '{"connection_id":1,"hostname":"nested.tools.example.com"}' }),
			],
		]);
	});

	it.each([
		{ mode: "quick", tab: "Temporary link", button: "Start sharing" },
		{ mode: "named", tab: "Custom domain", button: "Publish domain" },
	] as const)("keeps consent checked during $button and clears it after a failure", async ({ mode, tab, button }) => {
		let respond!: (response: Response) => void;
		publishResponse = new Promise<Response>((resolve) => {
			respond = resolve;
		});
		const { client } = renderTunnel();
		const pane = await chooseMode(tab);
		if (mode === "named") {
			fireEvent.change(await pane.findByRole("combobox", { name: "Cloudflare account" }), {
				target: { value: "external:1" },
			});
		}
		const checkbox = () => pane.getByRole("checkbox", { name: acknowledgement });
		const action = () => pane.getByRole("button", { name: button });
		fireEvent.click(await pane.findByRole("checkbox", { name: acknowledgement }));
		fireEvent.click(action());
		await waitFor(() => expect(posted()).toHaveLength(1));
		expect(checkbox()).toBeChecked();
		expect(checkbox()).toBeDisabled();
		expect(action()).toBeDisabled();

		// A background status refresh can see a pending row before the publish request finishes.
		publications[mode] = { status: "pending", hostname: null, account_id: null, expires_on: null };
		await act(async () => {
			await client.refetchQueries({ queryKey: ["cloudflare", "hosts", host.id] });
		});
		expect(checkbox()).toBeChecked();

		publications[mode] = null;
		respond(json({ error: { message: "Publication failed." } }, 502));
		expect(await pane.findByRole("alert")).toHaveTextContent("Publication failed.");
		expect(checkbox()).toBeEnabled();
		expect(checkbox()).not.toBeChecked();
		expect(action()).toBeDisabled();
	});

	it("disables publication for unavailable modes, missing credentials and non-matching accounts", async () => {
		settings.quick_available = false;
		settings.accounts = [
			{ ...accounts[0], token_configured: false },
			{ ...accounts[1], domains: [{ name: "example.net", zone_id: "e".repeat(32) }] },
		];
		renderTunnel();
		expect(await screen.findByText(/Quick Tunnels are not available/)).toBeVisible();
		expect(screen.getByRole("button", { name: "Start sharing" })).toBeDisabled();
		const pane = await chooseMode("Custom domain");
		const select = await pane.findByRole("combobox", { name: "Cloudflare account" });
		fireEvent.change(select, { target: { value: "external:1" } });
		expect(pane.getByText(/API token is not configured/)).toBeVisible();
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeDisabled();
		fireEvent.change(select, { target: { value: "external:2" } });
		expect(pane.getByText(/No hostname on this proxy host matches/)).toBeVisible();
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeDisabled();
		expect(posted()).toHaveLength(0);
	});

	it("reloads state after a failed start and offers cleanup of a row with no hostname", async () => {
		quickError = true;
		renderTunnel();
		fireEvent.click(await screen.findByRole("checkbox", { name: acknowledgement }));
		fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Tunnel started but could not be registered.");
		const cleanupButton = await screen.findByRole("button", { name: "Retry cleanup" });
		await waitFor(() => expect(cleanupButton).toBeEnabled());
		expect(screen.queryByRole("textbox", { name: "Public URL" })).not.toBeInTheDocument();
		fireEvent.click(cleanupButton);
		await screen.findByRole("button", { name: "Start sharing" });
	});

	it("allows cleanup for a disabled host even when the mode is not available", async () => {
		settings.quick_available = false;
		publications.quick = quickPublication({ hostname: null, status: "cleanup_required" });
		renderTunnel(false);
		const cleanupButton = await screen.findByRole("button", { name: "Retry cleanup" });
		expect(cleanupButton).toBeEnabled();
		fireEvent.click(cleanupButton);
		expect(await screen.findByRole("button", { name: "Start sharing" })).toBeDisabled();
	});

	it.each([
		{
			condition: "the server marks it pending",
			publication: quickPublication({ hostname: null, status: "pending" }),
			message: /Tunnel operation pending/,
		},
		{
			condition: "it has expired",
			publication: quickPublication({ expires_on: new Date(Date.now() - 60_000).toISOString() }),
			message: /The link has expired/,
		},
	])("hides the URL when $condition without treating the row as removed", async ({ publication, message }) => {
		publications.quick = publication;
		renderTunnel();
		expect(await screen.findByText(message)).toBeVisible();
		expect(screen.queryByRole("textbox", { name: "Public URL" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start sharing" })).not.toBeInTheDocument();
	});

	it("blocks publishing until the host state can be loaded and links to settings for missing accounts", async () => {
		const onOpenSettings = vi.fn();
		publicationsError = true;
		settings.accounts = [];
		renderTunnel(true, onOpenSettings);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load the tunnel status. State lookup failed.",
		);
		const start = screen.getByRole("button", { name: "Start sharing" });
		expect(start).toBeDisabled();
		publicationsError = false;
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		fireEvent.click(await screen.findByRole("checkbox", { name: acknowledgement }));
		expect(start).toBeEnabled();
		const pane = await chooseMode("Custom domain");
		expect(pane.getByRole("button", { name: "Publish domain" })).toBeDisabled();
		fireEvent.click(pane.getByRole("button", { name: "Open Cloudflare settings" }));
		expect(onOpenSettings).toHaveBeenCalledOnce();
	});
});
