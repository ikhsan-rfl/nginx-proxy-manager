import * as api from "./base";

export interface CloudflareDomain {
	name: string;
	zoneId: string;
}

export interface CloudflareAccountInput {
	name: string;
	accountId: string;
	tunnelId: string;
	tokenEnvironment: string;
	domains: CloudflareDomain[];
}

export interface CloudflareAccount extends CloudflareAccountInput {
	id: number;
	tokenConfigured: boolean;
}

export interface CloudflareSettings {
	accounts: CloudflareAccount[];
	namedAvailable: boolean;
	quickAvailable: boolean;
}

export interface CloudflarePublication {
	hostname: string | null;
	accountId: number | null;
	status: "active" | "pending" | "cleanup_required";
	expiresOn: string | null;
}

export type CloudflarePublications = Record<CloudflareMode, CloudflarePublication | null>;
export type CloudflareMode = keyof CloudflarePublicationInput;
export type CloudflareQuickDuration = 15 | 30 | 60;

export interface CloudflarePublicationInput {
	named: { accountId: number; hostname: string };
	quick: { duration: CloudflareQuickDuration };
}

const accountsUrl = "/cloudflare/accounts";
const hostUrl = (hostId: number) => `/cloudflare/hosts/${hostId}`;

export async function getCloudflareAccounts(): Promise<CloudflareSettings> {
	return api.get({ url: accountsUrl });
}

export async function saveCloudflareAccount(
	{ name, accountId, tunnelId, tokenEnvironment, domains }: CloudflareAccountInput,
	id?: number,
): Promise<CloudflareAccount> {
	const data = { name, accountId, tunnelId, tokenEnvironment, domains };
	return id === undefined ? api.post({ url: accountsUrl, data }) : api.put({ url: `${accountsUrl}/${id}`, data });
}

export async function deleteCloudflareAccount(id: number): Promise<void> {
	await api.del({ url: `${accountsUrl}/${id}` });
}

export async function getCloudflarePublications(hostId: number): Promise<CloudflarePublications> {
	return api.get({ url: hostUrl(hostId) });
}

export async function setCloudflarePublication<Mode extends CloudflareMode>(
	hostId: number,
	mode: Mode,
	input: CloudflarePublicationInput[Mode] | null,
): Promise<CloudflarePublication | null> {
	const url = `${hostUrl(hostId)}/${mode}`;
	if (input === null) {
		await api.del({ url });
		return null;
	}
	return api.post({ url, data: input });
}
