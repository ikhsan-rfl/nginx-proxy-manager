import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Alert, Form, Modal, Tab, Tabs } from "react-bootstrap";
import type { ProxyHost } from "src/api/backend";
import type {
	CloudflareAccount,
	CloudflareMode,
	CloudflarePublication,
	CloudflareQuickDuration,
} from "src/api/backend/cloudflare";
import { Button, HasPermission, Loading } from "src/components";
import { ConnectorHealthDetails } from "src/components/CloudflareConnectorHealth";
import {
	cloudflareErrorMessage,
	cloudflareHostnames,
	normalizeCloudflareDomain,
	useCloudflareAccounts,
	useCloudflareConnections,
	useCloudflarePublications,
	useSetCloudflarePublication,
} from "src/hooks/useCloudflare";
import { formatDateTime, intl, T } from "src/locale";
import { ADMIN, VIEW } from "src/modules/Permissions";

type TunnelHost = Pick<ProxyHost, "id" | "enabled" | "domainNames" | "forwardScheme" | "forwardHost" | "forwardPort">;
const durations = [15, 30, 60] as const;

const message = (id: string) => intl.formatMessage({ id });

interface PublishActionProps {
	mode: CloudflareMode;
	disabled: boolean;
	busy: boolean;
	onConfirm: (onSettled: () => void) => void;
	hostname?: string;
	children?: ReactNode;
}

function PublishAction({ mode, disabled, busy, hostname, onConfirm, children }: PublishActionProps) {
	const id = useId();
	const [confirmed, setConfirmed] = useState(false);
	return (
		<>
			{(!disabled || (busy && confirmed)) && (
				<div className="alert alert-warning text-break">
					<div>
						<p className="mb-2" id={`${id}-notice`}>
							{mode === "named" ? (
								<T id="cloudflare.confirm-named" data={{ hostname }} />
							) : (
								<T id="cloudflare.confirm-quick" />
							)}
						</p>
						<Form.Check
							id={id}
							aria-describedby={`${id}-notice`}
							label={<T id="cloudflare.confirm-exposure" />}
							checked={confirmed}
							disabled={disabled || busy}
							onChange={(event) => setConfirmed(event.target.checked)}
						/>
					</div>
				</div>
			)}
			<div className="btn-list">
				<Button
					actionType="primary"
					disabled={disabled || busy || !confirmed}
					isLoading={busy}
					onClick={() => {
						if (disabled || busy || !confirmed) return;
						onConfirm(() => setConfirmed(false));
					}}
				>
					<T id={mode === "named" ? "cloudflare.publish" : "cloudflare.start"} />
				</Button>
				{children}
			</div>
		</>
	);
}

function useHasExpired(expiresOn: string | null) {
	const [ended, setEnded] = useState<string | null>(null);
	const time = expiresOn ? Date.parse(expiresOn) : Number.NaN;
	useEffect(() => {
		const delay = time - Date.now();
		if (!Number.isFinite(delay) || delay <= 0) return;
		const timer = setTimeout(() => setEnded(expiresOn), delay);
		return () => clearTimeout(timer);
	}, [expiresOn, time]);
	return expiresOn !== null && (ended === expiresOn || time <= Date.now());
}

interface PublicationDetailsProps {
	mode: CloudflareMode;
	publication: CloudflarePublication;
	canDelete: boolean;
	busy: boolean;
	onDelete: () => void;
	accountName?: string;
	children?: ReactNode;
}

function PublicationDetails({
	mode,
	publication,
	canDelete,
	busy,
	onDelete,
	accountName,
	children,
}: PublicationDetailsProps) {
	const id = useId();
	const { status, expiresOn, connectionId } = publication;
	const managed = mode === "named" && connectionId != null;
	const expired = useHasExpired(mode === "quick" && status === "active" ? expiresOn : null);
	const active = status === "active" && !expired;
	const hostname = publication.hostname && normalizeCloudflareDomain(publication.hostname);
	const statusLabel = {
		active: managed ? "cloudflare.status-configured" : "cloudflare.status-active",
		pending: "cloudflare.status-pending",
		cleanup_required: "cloudflare.status-cleanup",
	}[status];
	const deleteLabel =
		status === "cleanup_required"
			? "cloudflare.retry-cleanup"
			: mode === "quick"
				? "cloudflare.stop"
				: "cloudflare.unpublish";

	return (
		<>
			<Alert
				variant={active ? (managed ? "info" : "success") : status === "cleanup_required" ? "danger" : "warning"}
				role="status"
			>
				<T id={expired ? "cloudflare.expired" : statusLabel} />
			</Alert>
			{active && hostname && (
				<Form.Group className="mb-3" controlId={`${id}-url`}>
					<Form.Label>
						<T id={managed ? "cloudflare.configured-url" : "cloudflare.public-url"} />
					</Form.Label>
					<Form.Control readOnly value={`https://${hostname}`} />
				</Form.Group>
			)}
			{!active && hostname && mode === "named" && <p className="text-break">{hostname}</p>}
			{accountName && (
				<p className="text-secondary text-break">
					<T id="cloudflare.publication-account" data={{ name: accountName }} />
				</p>
			)}
			{active && expiresOn && (
				<p className="text-secondary">
					<T id="cloudflare.expires" data={{ time: formatDateTime(expiresOn, intl.locale) }} />
				</p>
			)}
			{active && (
				<section className="border-top pt-3 mt-3 mb-3" aria-labelledby={`${id}-metrics`}>
					<h4 id={`${id}-metrics`}>
						<T id="cloudflare.connector-metrics" />
					</h4>
					{managed || mode === "quick" ? (
						<>
							<dl className="row mb-0">
								<ConnectorHealthDetails health={publication.connectorHealth ?? "unavailable"} />
							</dl>
							<p className="text-secondary small mb-0">
								{managed && (
									<>
										<T id="cloudflare.connector-shared-stats" />{" "}
									</>
								)}
								<T id="cloudflare.connector-health-help" />
							</p>
						</>
					) : (
						<p className="text-secondary small mb-0">
							<T id="cloudflare.connector-external-stats" />
						</p>
					)}
				</section>
			)}
			<div className="btn-list">
				{status !== "pending" && (
					<Button actionType="danger" disabled={!canDelete || busy} isLoading={busy} onClick={onDelete}>
						<T id={deleteLabel} />
					</Button>
				)}
				{children}
			</div>
		</>
	);
}

interface ModeProps {
	hostId: number;
	publication: CloudflarePublication | null;
	available: boolean | undefined;
	canCreate: boolean;
	canDelete: boolean;
}

function NamedTunnel({
	hostId,
	publication,
	available: externalAvailable,
	canCreate,
	canDelete,
	hostnames,
	accounts: externalAccounts,
	onOpenSettings,
}: ModeProps & { hostnames: string[]; accounts: CloudflareAccount[]; onOpenSettings: () => void }) {
	const id = useId();
	const [accountKey, setAccountKey] = useState("");
	const [hostname, setHostname] = useState("");
	const change = useSetCloudflarePublication(hostId, "named");
	const publishing = change.isPending && change.variables != null;
	const connections = useCloudflareConnections();
	const managedAvailable =
		connections.isSuccess && !connections.isFetching ? connections.data.managedAvailable : undefined;
	const groups = [
		{
			source: "managed",
			label: "cloudflare.connections",
			accounts: connections.data?.connections ?? [],
			available: managedAvailable,
		},
		{
			source: "external",
			label: "cloudflare.external-profiles",
			accounts: externalAccounts,
			available: externalAvailable,
		},
	] as const;
	const accounts = groups.flatMap(({ source, available, accounts }) =>
		accounts.map((account) => ({ ...account, source, available, key: `${source}:${account.id}` })),
	);
	const account =
		accounts.find(({ key }) => key === accountKey) ??
		(!accountKey && accounts.length === 1 ? accounts[0] : undefined);
	const options = account ? cloudflareHostnames(hostnames, account.domains) : [];
	const selected = options.find((option) => option.hostname === hostname) ?? options[0];
	const canPublish = Boolean(canCreate && account?.available && account.tokenConfigured && selected);
	const publicationKey =
		publication?.connectionId != null
			? `managed:${publication.connectionId}`
			: `external:${publication?.accountId}`;
	const settingsButton = (
		<Button onClick={onOpenSettings}>
			<T id="cloudflare.open-settings" />
		</Button>
	);

	return (
		<>
			<p className="text-secondary">
				<T id="cloudflare.named-description" />
			</p>
			{change.error && (
				<Alert variant="danger" className="text-break">
					{cloudflareErrorMessage(change.error)}
				</Alert>
			)}
			{connections.error && (
				<Alert variant="danger" className="text-break">
					<p className="mb-2">
						<T id="cloudflare.connections-load-failed" /> {cloudflareErrorMessage(connections.error)}
					</p>
					<Button size="sm" disabled={connections.isFetching} onClick={() => void connections.refetch()}>
						<T id="cloudflare.retry" />
					</Button>
				</Alert>
			)}
			{publication && !publishing ? (
				<PublicationDetails
					mode="named"
					publication={publication}
					accountName={accounts.find(({ key }) => key === publicationKey)?.name}
					canDelete={canDelete}
					busy={change.isPending}
					onDelete={() => change.mutate(null)}
				>
					{settingsButton}
				</PublicationDetails>
			) : (
				<>
					{(account
						? account.available === false
						: managedAvailable === false && externalAvailable === false) && (
						<Alert variant="warning">
							<T
								id={
									account?.source === "managed"
										? "cloudflare.managed-unavailable"
										: "cloudflare.named-unavailable"
								}
							/>
						</Alert>
					)}
					{accounts.length ? (
						<Form.Group className="mb-3" controlId={`${id}-account`}>
							<Form.Label>
								<T id="cloudflare.account" />
							</Form.Label>
							<Form.Select
								value={account?.key ?? ""}
								disabled={change.isPending}
								onChange={(event) => {
									setAccountKey(event.target.value);
									setHostname("");
								}}
							>
								<option value="" disabled>
									{message("cloudflare.choose-account")}
								</option>
								{groups.map(({ source, label, accounts }) =>
									accounts.length ? (
										<optgroup key={source} label={message(label)}>
											{accounts.map(({ id, name }) => (
												<option key={id} value={`${source}:${id}`}>
													{name}
												</option>
											))}
										</optgroup>
									) : null,
								)}
							</Form.Select>
						</Form.Group>
					) : !connections.isPending &&
						(managedAvailable !== undefined || externalAvailable !== undefined) ? (
						<p className="text-secondary">
							<T id="cloudflare.no-accounts" />
						</p>
					) : null}
					{account && !account.tokenConfigured && (
						<Alert variant="warning">
							<T
								id={
									account.source === "managed"
										? "cloudflare.connection-credentials-unavailable"
										: "cloudflare.account-token-missing"
								}
							/>
						</Alert>
					)}
					{account &&
						(selected ? (
							<Form.Group className="mb-3" controlId={`${id}-hostname`}>
								<Form.Label>
									<T id="cloudflare.hostname" />
								</Form.Label>
								<Form.Select
									value={selected.hostname}
									disabled={change.isPending}
									aria-describedby={`${id}-zone`}
									onChange={(event) => setHostname(event.target.value)}
								>
									{options.map(({ hostname }) => (
										<option key={hostname} value={hostname}>
											{hostname}
										</option>
									))}
								</Form.Select>
								<Form.Text id={`${id}-zone`}>
									<T id="cloudflare.matching-domain" data={{ domain: selected.zone }} />
								</Form.Text>
							</Form.Group>
						) : (
							<Alert variant="warning">
								<T id="cloudflare.no-matching-domain" />
							</Alert>
						))}
					<PublishAction
						key={`${account?.key}:${selected?.hostname}:${selected?.zone}`}
						mode="named"
						hostname={selected?.hostname}
						disabled={!canPublish}
						busy={change.isPending}
						onConfirm={(onSettled) => {
							if (!account || !selected) return;
							change.mutate(
								account.source === "managed"
									? { connectionId: account.id, hostname: selected.hostname }
									: { accountId: account.id, hostname: selected.hostname },
								{ onSettled },
							);
						}}
					>
						{settingsButton}
					</PublishAction>
				</>
			)}
		</>
	);
}

function QuickTunnel({ hostId, publication, available, canCreate, canDelete }: ModeProps) {
	const id = useId();
	const [duration, setDuration] = useState<CloudflareQuickDuration>(15);
	const change = useSetCloudflarePublication(hostId, "quick");
	const publishing = change.isPending && change.variables != null;
	return (
		<>
			<p className="text-secondary">
				<T id="cloudflare.quick-description" />
			</p>
			{change.error && (
				<Alert variant="danger" className="text-break">
					{cloudflareErrorMessage(change.error)}
				</Alert>
			)}
			{publication && !publishing ? (
				<PublicationDetails
					mode="quick"
					publication={publication}
					canDelete={canDelete}
					busy={change.isPending}
					onDelete={() => change.mutate(null)}
				/>
			) : (
				<>
					{available === false && (
						<Alert variant="warning">
							<T id="cloudflare.quick-unavailable" />
						</Alert>
					)}
					<Form.Group className="mb-3" controlId={`${id}-duration`}>
						<Form.Label>
							<T id="cloudflare.duration" />
						</Form.Label>
						<Form.Select
							value={duration}
							disabled={change.isPending}
							onChange={(event) => {
								const selected = durations.find((minutes) => String(minutes) === event.target.value);
								if (selected) setDuration(selected);
							}}
						>
							{durations.map((minutes) => (
								<option key={minutes} value={minutes}>
									{intl.formatMessage({ id: "cloudflare.minutes" }, { count: minutes })}
								</option>
							))}
						</Form.Select>
					</Form.Group>
					<PublishAction
						mode="quick"
						key={duration}
						disabled={!canCreate || !available}
						busy={change.isPending}
						onConfirm={(onSettled) => change.mutate({ duration }, { onSettled })}
					/>
				</>
			)}
		</>
	);
}

interface TunnelProps {
	host: TunnelHost;
	onOpenSettings: () => void;
}

function CloudflareTunnel({ host, onOpenSettings }: TunnelProps) {
	const id = useId();
	const settings = useCloudflareAccounts();
	const publications = useCloudflarePublications(host.id);
	const canDelete = publications.isSuccess && !publications.isFetching;
	const canCreate = canDelete && host.enabled;
	const settingsReady = settings.isSuccess && !settings.isFetching;

	return (
		<>
			<dl className="row mb-3">
				<dt className="col-sm-4">
					<T id="column.source" />
				</dt>
				<dd className="col-sm-8 text-break">{host.domainNames.join(", ")}</dd>
				<dt className="col-sm-4">
					<T id="column.destination" />
				</dt>
				<dd className="col-sm-8 text-break">
					<code>{`${host.forwardScheme}://${host.forwardHost}:${host.forwardPort}`}</code>
				</dd>
			</dl>
			{(settings.isPending || publications.isPending) && (
				<div role="status">
					<Loading noLogo />
				</div>
			)}
			{(settings.error || publications.error) && (
				<Alert variant="danger" className="text-break">
					{settings.error && (
						<p className="mb-2">
							<T id="cloudflare.accounts-load-failed" /> {cloudflareErrorMessage(settings.error)}
						</p>
					)}
					{publications.error && (
						<p className="mb-2">
							<T id="cloudflare.publications-load-failed" /> {cloudflareErrorMessage(publications.error)}
						</p>
					)}
					<Button
						size="sm"
						disabled={
							(settings.isError && settings.isFetching) ||
							(publications.isError && publications.isFetching)
						}
						onClick={() => {
							if (settings.isError) void settings.refetch();
							if (publications.isError) void publications.refetch();
						}}
					>
						<T id="cloudflare.retry" />
					</Button>
				</Alert>
			)}
			{!host.enabled && (
				<Alert variant="warning">
					<T id="cloudflare.host-disabled" />
				</Alert>
			)}
			<Tabs id={`${id}-modes`} defaultActiveKey="quick" className="mb-3">
				<Tab eventKey="quick" title={message("cloudflare.quick")}>
					<QuickTunnel
						hostId={host.id}
						publication={publications.data?.quick ?? null}
						available={settings.isSuccess ? settings.data.quickAvailable : undefined}
						canCreate={canCreate && settingsReady}
						canDelete={canDelete}
					/>
				</Tab>
				<Tab eventKey="named" title={message("cloudflare.named")}>
					<NamedTunnel
						hostId={host.id}
						publication={publications.data?.named ?? null}
						available={settingsReady ? settings.data.namedAvailable : undefined}
						canCreate={canCreate}
						canDelete={canDelete}
						accounts={settings.data?.accounts ?? []}
						hostnames={host.domainNames}
						onOpenSettings={onOpenSettings}
					/>
				</Tab>
			</Tabs>
		</>
	);
}

interface Props extends InnerModalProps, TunnelProps {}

const CloudflareTunnelModal = EasyModal.create(({ host, visible, remove, onOpenSettings }: Props) => {
	const id = useId();
	return (
		<Modal show={visible} onHide={remove} aria-labelledby={id} scrollable>
			<Modal.Header closeButton closeLabel={message("action.close")}>
				<Modal.Title id={id}>
					<T id="cloudflare.title" />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<HasPermission section={ADMIN} permission={VIEW}>
					<CloudflareTunnel
						host={host}
						onOpenSettings={() => {
							remove();
							onOpenSettings();
						}}
					/>
				</HasPermission>
			</Modal.Body>
			<Modal.Footer>
				<Button onClick={remove}>
					<T id="action.close" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

const showCloudflareTunnelModal = (host: TunnelHost, onOpenSettings: () => void) =>
	EasyModal.show(CloudflareTunnelModal, { host, onOpenSettings });

export { CloudflareTunnel, showCloudflareTunnelModal };
