import type { ReactNode } from "react";
import type { CloudflareConnectorRecovery, CloudflareConnectorSnapshot } from "src/api/backend/cloudflare";
import { formatDateTime, intl, T } from "src/locale";

export type ConnectorHealth = CloudflareConnectorSnapshot | "idle" | "loading" | "unavailable";

const connectorCounters = [
	["activeConnections", "cloudflare.connector-active-connections"],
	["totalRequests", "cloudflare.connector-requests"],
	["requestErrors", "cloudflare.connector-errors"],
] as const;

function ConnectorDetail({ label, children }: { label: string; children: ReactNode }) {
	return (
		<>
			<dt className="col-sm-4">
				<T id={label} />
			</dt>
			<dd className="col-sm-8">{children}</dd>
		</>
	);
}

const durationUnits = [
	[86_400, "day"],
	[3_600, "hour"],
	[60, "minute"],
	[1, "second"],
] as const;

function formatInterruptionDuration(durationMs: number) {
	let seconds = Math.ceil(durationMs / 1_000);
	const parts: string[] = [];
	for (const [unitSeconds, unit] of durationUnits) {
		const value = Math.floor(seconds / unitSeconds);
		if (!value && (parts.length || unitSeconds > 1)) continue;
		parts.push(intl.formatNumber(value, { style: "unit", unit, unitDisplay: "short" }));
		if (parts.length === 2) break;
		seconds %= unitSeconds;
	}
	return parts.join(" ");
}

function ConnectorRecoveryDetails({ recovery }: { recovery: CloudflareConnectorRecovery }) {
	const { connectedSince, lastInterruption, watchdogRestarts } = recovery;
	return (
		<>
			{connectedSince && (
				<ConnectorDetail label="cloudflare.connector-connected-since">
					<time dateTime={connectedSince}>{formatDateTime(connectedSince, intl.locale)}</time>
				</ConnectorDetail>
			)}
			<ConnectorDetail label="cloudflare.connector-last-interruption">
				{lastInterruption ? (
					<T
						id="cloudflare.connector-recovered"
						data={{
							duration: formatInterruptionDuration(lastInterruption.durationMs),
							time: formatDateTime(lastInterruption.recoveredAt, intl.locale),
						}}
					/>
				) : (
					<T id="cloudflare.connector-no-interruption" />
				)}
			</ConnectorDetail>
			<ConnectorDetail label="cloudflare.connector-watchdog-restarts">
				{intl.formatNumber(watchdogRestarts)}{" "}
				<span className="text-secondary small">
					<T id="cloudflare.connector-monitoring-scope" />
				</span>
			</ConnectorDetail>
		</>
	);
}

export function ConnectorHealthDetails({ health }: { health: ConnectorHealth }) {
	const status = typeof health === "string" ? health : health.status;
	const metrics = typeof health === "string" ? null : health.metrics;
	const unavailable = <T id="cloudflare.connector-unavailable" />;
	const statusColor =
		status === "connected" ? "bg-green-lt" : status === "connecting" ? "bg-yellow-lt" : "bg-secondary-lt";

	return (
		<>
			<ConnectorDetail label="cloudflare.connector-status">
				<span className={`badge ${statusColor}`}>
					<T id={status === "loading" ? "loading" : `cloudflare.connector-${status}`} />
				</span>
			</ConnectorDetail>
			{metrics ? (
				<>
					<ConnectorDetail label="cloudflare.connector-edge-locations">
						{metrics.edgeLocations.length ? (
							<code>{metrics.edgeLocations.join(", ")}</code>
						) : (
							<T id="cloudflare.connector-no-edge-locations" />
						)}
					</ConnectorDetail>
					{connectorCounters.map(([key, label]) => {
						const value = metrics[key];
						return (
							<ConnectorDetail key={key} label={label}>
								{value === null ? unavailable : intl.formatNumber(value)}
							</ConnectorDetail>
						);
					})}
				</>
			) : (
				typeof health !== "string" && (
					<ConnectorDetail label="cloudflare.connector-metrics">{unavailable}</ConnectorDetail>
				)
			)}
			{typeof health !== "string" && health.recovery && <ConnectorRecoveryDetails recovery={health.recovery} />}
		</>
	);
}
