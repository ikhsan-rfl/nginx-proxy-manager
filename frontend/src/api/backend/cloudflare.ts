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

export interface CloudflareConnectionInput {
	name: string;
	accountId: string;
}

export interface CloudflareManualConnectionInput extends CloudflareConnectionInput {
	apiToken: string;
}

export interface CloudflareConnection extends CloudflareConnectionInput {
	id: number;
	authType: "manual" | "oauth";
	domains: CloudflareDomain[];
	tunnelId: string | null;
	tokenConfigured: boolean;
}

export interface CloudflareConnections {
	connections: CloudflareConnection[];
	managedAvailable: boolean;
}

export interface CloudflareConnectorRecovery {
	connectedSince: string | null;
	lastInterruption: { recoveredAt: string; durationMs: number } | null;
	watchdogRestarts: number;
}

export interface CloudflareConnectorSnapshot {
	status: "connected" | "connecting" | "offline";
	metrics: {
		edgeLocations: string[];
		activeConnections: number | null;
		totalRequests: number | null;
		requestErrors: number | null;
	} | null;
	recovery?: CloudflareConnectorRecovery;
}

export interface CloudflareConnectorHealth extends CloudflareConnectorSnapshot {
	connectionId: number;
}

export interface CloudflarePublication {
	hostname: string | null;
	accountId: number | null;
	connectionId?: number | null;
	connectorStatus?: CloudflareConnectorSnapshot["status"];
	connectorHealth?: CloudflareConnectorSnapshot;
	status: "active" | "pending" | "cleanup_required";
	expiresOn: string | null;
}

export type CloudflarePublications = Record<CloudflareMode, CloudflarePublication | null>;
export type CloudflareMode = keyof CloudflarePublicationInput;
export type CloudflareQuickDuration = 15 | 30 | 60;

export interface CloudflarePublicationInput {
	named:
		| { accountId: number; connectionId?: never; hostname: string }
		| { connectionId: number; accountId?: never; hostname: string };
	quick: { duration: CloudflareQuickDuration };
}

const accountsUrl = "/cloudflare/accounts";
const connectionsUrl = "/cloudflare/connections";
const hostsUrl = "/cloudflare/hosts";
const hostUrl = (hostId: number) => `${hostsUrl}/${hostId}`;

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

export async function getCloudflareConnections(): Promise<CloudflareConnections> {
	return api.get({ url: connectionsUrl });
}

export async function getCloudflareConnectorHealth(): Promise<{ connectors: CloudflareConnectorHealth[] }> {
	return api.get({ url: "/cloudflare/connector-health" });
}

export async function createCloudflareConnection({
	name,
	accountId,
	apiToken,
}: CloudflareManualConnectionInput): Promise<CloudflareConnection> {
	return api.post({ url: connectionsUrl, data: { name, accountId, apiToken } });
}

export async function replaceCloudflareConnectionToken(id: number, apiToken: string): Promise<CloudflareConnection> {
	return api.put({ url: `${connectionsUrl}/${id}/token`, data: { apiToken } });
}

export async function refreshCloudflareConnection(id: number): Promise<CloudflareConnection> {
	return api.post({ url: `${connectionsUrl}/${id}/refresh`, data: {} });
}

export async function deleteCloudflareConnection(id: number): Promise<void> {
	await api.del({ url: `${connectionsUrl}/${id}` });
}

export async function getCloudflarePublishedHosts(): Promise<{ hostIds: number[] }> {
	return api.get({ url: hostsUrl });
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
