import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type CloudflareAccountInput,
	type CloudflareConnection,
	type CloudflareConnections,
	type CloudflareDomain,
	type CloudflareMode,
	type CloudflarePublicationInput,
	type CloudflarePublications,
	type CloudflareSettings,
	deleteCloudflareAccount,
	deleteCloudflareConnection,
	getCloudflareAccounts,
	getCloudflareConnections,
	getCloudflareConnectorHealth,
	getCloudflarePublications,
	getCloudflarePublishedHosts,
	refreshCloudflareConnection,
	saveCloudflareAccount,
	setCloudflarePublication,
} from "src/api/backend/cloudflare";
import { intl } from "src/locale";

export const cloudflareSettingsPath = "/settings?tab=cloudflare";
export const cloudflareTokenPrefix = "CLOUDFLARE_API_TOKEN_";
export const cloudflareAccountIdPattern = /^[a-f0-9]{32}$/i;
const accountsKey = ["cloudflare", "accounts"] as const;
const connectionsKey = ["cloudflare", "connections"] as const;
const publishedHostsKey = ["cloudflare", "hosts"] as const;
const hostKey = (id: number) => [...publishedHostsKey, id] as const;

export function useCloudflareAccounts() {
	return useQuery({ queryKey: accountsKey, queryFn: getCloudflareAccounts, retry: false });
}

export function useSaveCloudflareAccount() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({ id, values }: { id?: number; values: CloudflareAccountInput }) =>
			saveCloudflareAccount(values, id),
		onSuccess: async (saved) => {
			await client.cancelQueries({ queryKey: accountsKey });
			client.setQueryData<CloudflareSettings>(accountsKey, (current) => {
				if (!current) return current;
				const exists = current.accounts.some(({ id }) => id === saved.id);
				const accounts = exists
					? current.accounts.map((account) => (account.id === saved.id ? saved : account))
					: [...current.accounts, saved];
				return { ...current, accounts };
			});
			await client.invalidateQueries({ queryKey: accountsKey });
		},
	});
}

export function useDeleteCloudflareAccount() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: deleteCloudflareAccount,
		onSuccess: async (_, id) => {
			await client.cancelQueries({ queryKey: accountsKey });
			client.setQueryData<CloudflareSettings>(accountsKey, (current) =>
				current ? { ...current, accounts: current.accounts.filter((account) => account.id !== id) } : current,
			);
			await client.invalidateQueries({ queryKey: accountsKey });
		},
	});
}

export function useCloudflareConnections() {
	return useQuery({ queryKey: connectionsKey, queryFn: getCloudflareConnections, retry: false });
}

export function useCloudflareConnectorHealth(enabled: boolean) {
	return useQuery({
		queryKey: ["cloudflare", "connector-health"],
		queryFn: getCloudflareConnectorHealth,
		enabled,
		retry: false,
		refetchInterval: 5_000,
		refetchIntervalInBackground: false,
	});
}

function useUpdateCloudflareConnection<Input>(mutationFn: (input: Input) => Promise<CloudflareConnection>) {
	const onSuccess = useUpdateCloudflareConnectionCache();
	return useMutation({ mutationFn, retry: false, onSuccess });
}

export function useUpdateCloudflareConnectionCache() {
	const client = useQueryClient();
	return async (saved: CloudflareConnection) => {
		await client.cancelQueries({ queryKey: connectionsKey });
		client.setQueryData<CloudflareConnections>(connectionsKey, (current) => {
			if (!current) return current;
			const exists = current.connections.some(({ id }) => id === saved.id);
			const connections = exists
				? current.connections.map((connection) => (connection.id === saved.id ? saved : connection))
				: [...current.connections, saved];
			return { ...current, connections };
		});
		await client.invalidateQueries({ queryKey: connectionsKey });
	};
}

export function useRefreshCloudflareConnection() {
	return useUpdateCloudflareConnection(refreshCloudflareConnection);
}

export function useDeleteCloudflareConnection() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: deleteCloudflareConnection,
		onSuccess: async (_, id) => {
			await client.cancelQueries({ queryKey: connectionsKey });
			client.setQueryData<CloudflareConnections>(connectionsKey, (current) =>
				current
					? { ...current, connections: current.connections.filter((connection) => connection.id !== id) }
					: current,
			);
			await client.invalidateQueries({ queryKey: connectionsKey });
		},
	});
}

export function useCloudflarePublishedHosts(enabled: boolean) {
	return useQuery({
		queryKey: publishedHostsKey,
		queryFn: getCloudflarePublishedHosts,
		enabled,
		retry: false,
		refetchInterval: ({ state: { data } }) => (data?.hostIds.length ? 15_000 : false),
	});
}

export function useCloudflarePublications(hostId: number) {
	return useQuery({
		queryKey: hostKey(hostId),
		queryFn: () => getCloudflarePublications(hostId),
		retry: false,
		refetchInterval: ({ state: { data } }) =>
			data?.named?.status === "pending" ||
			data?.quick?.status === "pending" ||
			data?.quick?.status === "active" ||
			(data?.named?.status === "active" && data.named.connectionId != null)
				? 5_000
				: false,
	});
}

export function useSetCloudflarePublication<Mode extends CloudflareMode>(hostId: number, mode: Mode) {
	const client = useQueryClient();
	const queryKey = hostKey(hostId);
	return useMutation({
		mutationFn: (input: CloudflarePublicationInput[Mode] | null) => setCloudflarePublication(hostId, mode, input),
		onSuccess: async (publication) => {
			await client.cancelQueries({ queryKey });
			client.setQueryData<CloudflarePublications>(queryKey, (current) =>
				current ? { ...current, [mode]: publication } : current,
			);
		},
		// A failed request may have left a row that needs cleanup.
		onSettled: () => {
			void client.invalidateQueries({ queryKey: publishedHostsKey, exact: true });
			return client.invalidateQueries({ queryKey });
		},
	});
}

export function normalizeCloudflareDomain(input: string): string | null {
	const domain = input.trim().toLowerCase().replace(/\.$/, "");
	const labels = domain.split(".");
	if (
		domain.length > 253 ||
		labels.length < 2 ||
		!/[a-z]/.test(labels[labels.length - 1]) ||
		labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	) {
		return null;
	}
	return domain;
}

export function cloudflareHostnames(hostnames: string[], domains: CloudflareDomain[]) {
	const zones = domains.map(({ name }) => normalizeCloudflareDomain(name)).filter((name) => name !== null);
	const matches = new Map<string, string>();
	for (const input of hostnames) {
		const hostname = normalizeCloudflareDomain(input);
		if (!hostname) continue;
		let zone = "";
		for (const domain of zones) {
			if (domain.length > zone.length && (hostname === domain || hostname.endsWith(`.${domain}`))) {
				zone = domain;
			}
		}
		if (zone) matches.set(hostname, zone);
	}
	return [...matches].map(([hostname, zone]) => ({ hostname, zone }));
}

export function cloudflareErrorMessage(error: Error) {
	const message = error.message.trim();
	const translation = intl.messages[message];
	if (typeof translation === "string" || Array.isArray(translation)) return intl.formatMessage({ id: message });
	return message || intl.formatMessage({ id: "cloudflare.request-failed" });
}
