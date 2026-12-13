import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Cloudflare from "./Cloudflare";
import Settings from "./index";

const endpoint = "/api/cloudflare/accounts";
const details = {
	name: "Personal",
	account_id: "a".repeat(32),
	tunnel_id: "22aeadd4-858c-4f0c-9d71-9e48ff09dfd0",
	token_environment: "CLOUDFLARE_API_TOKEN_PERSONAL",
	domains: [{ name: "example.com", zone_id: "b".repeat(32) }],
};
const account = { ...details, id: 1, token_configured: true };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const fetchMock = vi.fn<typeof fetch>();
let accounts: (typeof account)[];
let deleteError: string | undefined;

beforeEach(() => {
	accounts = [];
	deleteError = undefined;
	fetchMock.mockImplementation(async (url, init) => {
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
	vi.unstubAllGlobals();
	fetchMock.mockReset();
});

function renderSettings() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<EasyModal.Provider>
				<Cloudflare />
			</EasyModal.Provider>
		</QueryClientProvider>,
	);
}

const setField = (label: string, value: string, index = 0) => {
	fireEvent.change(screen.getAllByRole("textbox", { name: label })[index], { target: { value } });
};

async function enterAccount(name = details.name, domain = "EXAMPLE.COM.") {
	const add = screen.getByRole("button", { name: "Add account" });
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
		expect(await screen.findByText(/No accounts yet/)).toBeVisible();
	});

	it("does not load Cloudflare settings for non-admin users", async () => {
		const client = new QueryClient();
		client.setQueryData(["user", "me"], { roles: [], permissions: { proxyHosts: "manage" } });
		render(
			<QueryClientProvider client={client}>
				<MemoryRouter initialEntries={["/settings?tab=cloudflare"]}>
					<Settings />
				</MemoryRouter>
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("heading", { name: "Cloudflare accounts" })).not.toBeInTheDocument();
	});
});
