import { type FormEvent, useId, useRef, useState } from "react";
import { Alert, Form, Modal } from "react-bootstrap";
import {
	type CloudflareConnection,
	type CloudflareDomain,
	createCloudflareConnection,
	replaceCloudflareConnectionToken,
} from "src/api/backend/cloudflare";
import { Button, Loading } from "src/components";
import { type ConnectorHealth, ConnectorHealthDetails } from "src/components/CloudflareConnectorHealth";
import {
	cloudflareAccountIdPattern,
	cloudflareErrorMessage,
	useCloudflareConnections,
	useCloudflareConnectorHealth,
	useDeleteCloudflareConnection,
	useRefreshCloudflareConnection,
	useUpdateCloudflareConnectionCache,
} from "src/hooks/useCloudflare";
import { intl, T } from "src/locale";
import { showDeleteConfirmModal } from "src/modals/DeleteConfirmModal";

function DomainList({ domains }: { domains: CloudflareDomain[] }) {
	return domains.length ? (
		<ul className="list-unstyled d-flex flex-wrap gap-1 mb-0">
			{domains.map(({ name, zoneId }) => (
				<li key={zoneId}>
					<span className="badge bg-teal-lt text-wrap text-break">{name}</span>
				</li>
			))}
		</ul>
	) : (
		<span className="text-secondary">
			<T id="cloudflare.no-discovered-domains" />
		</span>
	);
}

const apiTokenPattern = /^[A-Za-z0-9._~+/-]+=*$/;
const apiTokenMaxLength = 8192;

function ManualConnectionModal({ connection, onClose }: { connection?: CloudflareConnection; onClose: () => void }) {
	const id = useId();
	const actionLabel = connection ? "cloudflare.replace-api-token" : "cloudflare.add-account";
	const tokenInput = useRef<HTMLInputElement>(null);
	const [name, setName] = useState("");
	const [accountId, setAccountId] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const updateCache = useUpdateCloudflareConnectionCache();
	const fail = (messageId: string) => setError(intl.formatMessage({ id: messageId }));
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending) return;
		const normalizedId = accountId.trim().toLowerCase();
		if (!connection && !name.trim()) return fail("cloudflare.account-name-required");
		if (!connection && !cloudflareAccountIdPattern.test(normalizedId)) return fail("cloudflare.invalid-account-id");
		const input = tokenInput.current;
		if (!input || input.value.length > apiTokenMaxLength || !apiTokenPattern.test(input.value)) {
			return fail("cloudflare.invalid-api-token");
		}

		// Submit directly and clear the input; don't put the raw token in React Query mutation state.
		const apiToken = input.value;
		input.value = "";
		setError(null);
		setPending(true);
		try {
			const saved = connection
				? await replaceCloudflareConnectionToken(connection.id, apiToken)
				: await createCloudflareConnection({ name: name.trim(), accountId: normalizedId, apiToken });
			await updateCache(saved);
			onClose();
		} catch (error) {
			if (error instanceof Error) setError(cloudflareErrorMessage(error));
			else fail("cloudflare.request-failed");
		} finally {
			setPending(false);
		}
	};
	const close = () => {
		if (!pending) onClose();
	};

	return (
		<Modal show onHide={close} aria-labelledby={`${id}-title`}>
			<Form noValidate onSubmit={submit}>
				<Modal.Header closeButton={!pending} closeLabel={intl.formatMessage({ id: "action.close" })}>
					<Modal.Title id={`${id}-title`}>
						<T id={actionLabel} />
					</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					{error && (
						<Alert variant="danger" className="text-break">
							{error}
						</Alert>
					)}
					{connection ? (
						<p className="text-secondary text-break">
							<T id="cloudflare.replace-api-token-help" data={{ name: connection.name }} />
						</p>
					) : (
						<>
							<p className="text-secondary">
								<T id="cloudflare.manual-connection-help" />
							</p>
							<Form.Group className="mb-3" controlId={`${id}-name`}>
								<Form.Label className="required">
									<T id="cloudflare.account-name" />
								</Form.Label>
								<Form.Control
									required
									maxLength={80}
									value={name}
									disabled={pending}
									onChange={(event) => {
										setName(event.target.value);
										setError(null);
									}}
								/>
							</Form.Group>
							<Form.Group className="mb-3" controlId={`${id}-account`}>
								<Form.Label className="required">
									<T id="cloudflare.account-id" />
								</Form.Label>
								<Form.Control
									required
									value={accountId}
									autoComplete="off"
									spellCheck={false}
									autoCapitalize="none"
									disabled={pending}
									onChange={(event) => {
										setAccountId(event.target.value);
										setError(null);
									}}
								/>
							</Form.Group>
						</>
					)}
					<Form.Group controlId={`${id}-token`}>
						<Form.Label className="required">
							<T id="cloudflare.api-token" />
						</Form.Label>
						<Form.Control
							ref={tokenInput}
							required
							type="password"
							maxLength={apiTokenMaxLength}
							autoComplete="off"
							spellCheck={false}
							autoCapitalize="none"
							aria-describedby={`${id}-token-help`}
							disabled={pending}
							onChange={() => setError(null)}
						/>
						<Form.Text id={`${id}-token-help`}>
							<T id="cloudflare.api-token-help" />
						</Form.Text>
					</Form.Group>
				</Modal.Body>
				<Modal.Footer>
					<Button disabled={pending} onClick={close}>
						<T id="cancel" />
					</Button>
					<Button type="submit" actionType="primary" disabled={pending} isLoading={pending}>
						<T id={actionLabel} />
					</Button>
				</Modal.Footer>
			</Form>
		</Modal>
	);
}

function ConnectionRow({
	connection,
	health,
	busy,
	onReplaceToken,
	onDelete,
}: {
	connection: CloudflareConnection;
	health: ConnectorHealth;
	busy: boolean;
	onReplaceToken: () => void;
	onDelete: () => void;
}) {
	const headingId = useId();
	const { id, name, authType, accountId, domains, tokenConfigured } = connection;
	const refresh = useRefreshCloudflareConnection();
	const needsConversion = authType === "oauth";

	return (
		<article className="list-group-item px-0" aria-labelledby={headingId}>
			<div className="d-flex flex-wrap align-items-start justify-content-between gap-2 mb-2">
				<div className="d-flex flex-wrap align-items-center gap-2">
					<h4 className="m-0 text-break" id={headingId}>
						{name}
					</h4>
					<span className="badge bg-secondary-lt">
						<T id={authType === "manual" ? "cloudflare.api-token" : "cloudflare.oauth"} />
					</span>
				</div>
				<div className="btn-list">
					<Button
						size="sm"
						disabled={busy || refresh.isPending || needsConversion}
						isLoading={refresh.isPending}
						onClick={() => refresh.mutate(id)}
					>
						<T id="cloudflare.refresh-domains" />
					</Button>
					<Button size="sm" disabled={busy || refresh.isPending} onClick={onReplaceToken}>
						<T id="cloudflare.replace-api-token" />
					</Button>
					<Button size="sm" disabled={busy || refresh.isPending || needsConversion} onClick={onDelete}>
						<T id="action.delete" />
					</Button>
				</div>
			</div>
			{needsConversion && (
				<p className="text-secondary">
					<T id="cloudflare.legacy-oauth-token" />
				</p>
			)}
			{refresh.error && (
				<Alert variant="danger" className="text-break">
					{cloudflareErrorMessage(refresh.error)}
				</Alert>
			)}
			<dl className="row mb-0">
				<dt className="col-sm-4">
					<T id="cloudflare.account-id" />
				</dt>
				<dd className="col-sm-8 d-flex flex-wrap align-items-center gap-2 text-break">
					<code>{accountId}</code>
					{!tokenConfigured && !needsConversion && (
						<span className="badge bg-yellow-lt">
							<T id="cloudflare.connection-credentials-unavailable" />
						</span>
					)}
				</dd>
				<dt className="col-sm-4">
					<T id="cloudflare.domains" />
				</dt>
				<dd className="col-sm-8">
					<DomainList domains={domains} />
				</dd>
				<ConnectorHealthDetails health={health} />
			</dl>
		</article>
	);
}

export default function CloudflareConnections() {
	const id = useId();
	const connections = useCloudflareConnections();
	const rows = connections.data?.connections ?? [];
	const health = useCloudflareConnectorHealth(rows.length > 0);
	const connectors = new Map(
		health.isSuccess ? health.data.connectors.map((connector) => [connector.connectionId, connector] as const) : [],
	);
	const missingHealth = health.isPending ? "loading" : health.isError ? "unavailable" : "idle";
	const deleteConnection = useDeleteCloudflareConnection();
	const [manual, setManual] = useState<CloudflareConnection | "new" | null>(null);
	const busy = manual !== null;
	const remove = (connection: CloudflareConnection) => {
		showDeleteConfirmModal({
			tTitle: "cloudflare.delete-connection",
			children: <T id="cloudflare.delete-connection-description" data={{ name: connection.name }} />,
			formatError: cloudflareErrorMessage,
			onConfirm: () => deleteConnection.mutateAsync(connection.id),
		});
	};

	return (
		<section aria-labelledby={`${id}-title`}>
			<div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
				<h3 className="m-0" id={`${id}-title`}>
					<T id="cloudflare.connections" />
				</h3>
				<Button actionType="primary" disabled={busy || !connections.isSuccess} onClick={() => setManual("new")}>
					<T id="cloudflare.add-account" />
				</Button>
			</div>
			<p className="text-secondary">
				<T id="cloudflare.connections-description" />
			</p>
			{connections.isSuccess && !connections.data.managedAvailable && (
				<Alert variant="warning">
					<T id="cloudflare.managed-unavailable" />
				</Alert>
			)}
			{connections.isPending && (
				<div role="status">
					<Loading noLogo />
				</div>
			)}
			{connections.isError && (
				<Alert variant="danger" className="text-break">
					<p className="mb-2">
						<T id="cloudflare.connections-load-failed" /> {cloudflareErrorMessage(connections.error)}
					</p>
					<Button size="sm" disabled={connections.isFetching} onClick={() => void connections.refetch()}>
						<T id="cloudflare.retry" />
					</Button>
				</Alert>
			)}
			{connections.isSuccess && !rows.length && (
				<p className="text-secondary mb-0">
					<T id="cloudflare.no-connections" />
				</p>
			)}
			{rows.length > 0 && (
				<p className="text-secondary">
					<T id="cloudflare.connector-health-help" />
				</p>
			)}
			<div className="list-group list-group-flush">
				{rows.map((connection) => (
					<ConnectionRow
						key={connection.id}
						connection={connection}
						health={connectors.get(connection.id) ?? missingHealth}
						busy={busy || deleteConnection.isPending}
						onReplaceToken={() => setManual(connection)}
						onDelete={() => remove(connection)}
					/>
				))}
			</div>
			{manual && (
				<ManualConnectionModal
					connection={manual === "new" ? undefined : manual}
					onClose={() => setManual(null)}
				/>
			)}
		</section>
	);
}
