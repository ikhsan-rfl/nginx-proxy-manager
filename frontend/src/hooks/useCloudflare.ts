import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type CloudflareAccountInput,
	type CloudflareDomain,
	type CloudflareMode,
	type CloudflarePublicationInput,
	type CloudflarePublications,
	type CloudflareSettings,
	deleteCloudflareAccount,
	getCloudflareAccounts,
	getCloudflarePublications,
	saveCloudflareAccount,
	setCloudflarePublication,
} from "src/api/backend/cloudflare";
import { intl } from "src/locale";

export const cloudflareSettingsPath = "/settings?tab=cloudflare";
export const cloudflareTokenPrefix = "CLOUDFLARE_API_TOKEN_";
const accountsKey = ["cloudflare", "accounts"] as const;
const hostKey = (id: number) => ["cloudflare", "hosts", id] as const;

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

export function useCloudflarePublications(hostId: number) {
	return useQuery({
		queryKey: hostKey(hostId),
		queryFn: () => getCloudflarePublications(hostId),
		retry: false,
		refetchInterval: ({ state: { data } }) => {
			if (data?.named?.status === "pending" || data?.quick?.status === "pending") return 5_000;
			return data?.quick?.status === "active" ? 15_000 : false;
		},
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
		onSettled: () => client.invalidateQueries({ queryKey }),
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
