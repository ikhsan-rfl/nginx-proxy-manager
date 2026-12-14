import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import { MemoryRouter } from "react-router-dom";
import { LocaleProvider } from "src/context";
import { afterEach, expect, it, vi } from "vitest";
import TableWrapper from "./TableWrapper";

const endpoint = "/api/cloudflare/hosts";
const hostname = "temporary.trycloudflare.com";
const hosts = ["app.example.com", "private.example.com"].map((domain, index) => ({
	id: index + 1,
	domain_names: [domain],
	forward_scheme: "http",
	forward_host: "app",
	forward_port: 8080,
	enabled: true,
}));
const badge = { selector: ".badge *" };
const json = (payload: unknown) => new Response(JSON.stringify(payload));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function renderHosts(roles: string[], cachedHostIds?: number[]) {
	const client = new QueryClient();
	client.setQueryData(["user", "me"], { roles, permissions: { proxyHosts: "view" } });
	if (cachedHostIds) client.setQueryData(["cloudflare", "hosts"], { hostIds: cachedHostIds });
	let quick: { hostname: string; status: string; expires_on: string } | null = null;
	const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
		if (String(url).startsWith("/api/nginx/proxy-hosts?")) return json(hosts);
		if (url === endpoint) return json({ host_ids: quick ? [1] : [] });
		if (url === `${endpoint}/1`) return json({ named: null, quick });
		if (url === "/api/cloudflare/accounts") return json({ accounts: [], quick_available: true });
		if (url === "/api/cloudflare/connections") return json({ connections: [] });
		if (url === `${endpoint}/1/quick` && init?.method === "POST") {
			quick = { hostname, status: "active", expires_on: new Date(Date.now() + 60_000).toISOString() };
			return json(quick);
		}
		if (url === `${endpoint}/1/quick` && init?.method === "DELETE") {
			quick = null;
			return json({});
		}
		throw new Error(`Unexpected request: ${init?.method} ${url}`);
	});
	vi.stubGlobal("fetch", fetchMock);
	render(
		<QueryClientProvider client={client}>
			<MemoryRouter>
				<LocaleProvider>
					<EasyModal.Provider>
						<TableWrapper />
					</EasyModal.Provider>
				</LocaleProvider>
			</MemoryRouter>
		</QueryClientProvider>,
	);
	return fetchMock;
}

it("marks only the published proxy host and refreshes the badge after stopping", async () => {
	const fetchMock = renderHosts(["admin"]);
	const row = await screen.findByRole("row", { name: /app\.example\.com/ });
	const unpublishedRow = await screen.findByRole("row", { name: /private\.example\.com/ });
	await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "GET" })));
	expect(fetchMock.mock.calls.map(([url]) => url).filter((url) => String(url).startsWith(endpoint))).toEqual([
		endpoint,
	]);
	expect(within(row).queryByText("Cloudflare Tunnel", badge)).not.toBeInTheDocument();
	fireEvent.click(within(row).getByRole("button", { name: "Cloudflare Tunnel" }));
	const dialog = within(await screen.findByRole("dialog", { name: "Cloudflare Tunnel" }));
	const checkbox = await dialog.findByRole("checkbox", {
		name: "I understand this will expose the service to the internet.",
	});
	fireEvent.click(checkbox);
	fireEvent.click(dialog.getByRole("button", { name: "Start sharing" }));
	expect(await within(row).findByText("Cloudflare Tunnel", badge)).toBeInTheDocument();
	expect(within(unpublishedRow).queryByText("Cloudflare Tunnel", badge)).not.toBeInTheDocument();
	const stop = await dialog.findByRole("button", { name: "Stop sharing" });
	await waitFor(() => expect(stop).toBeEnabled());
	fireEvent.click(stop);
	await waitFor(() => expect(within(row).queryByText("Cloudflare Tunnel", badge)).not.toBeInTheDocument());
});

it("does not request or display publication data for non-admins, even with cached IDs", async () => {
	const fetchMock = renderHosts(["user"], [1]);
	const row = await screen.findByRole("row", { name: /app\.example\.com/ });
	expect(within(row).queryByText("Cloudflare Tunnel", badge)).not.toBeInTheDocument();
	expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain(endpoint);
});
