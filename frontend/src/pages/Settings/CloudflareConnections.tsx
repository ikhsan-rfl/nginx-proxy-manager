import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Alert, Form, Modal } from "react-bootstrap";
import {
	type CloudflareConnection,
	type CloudflareDomain,
	type CloudflareOAuthSelection,
	completeCloudflareOAuth,
	createCloudflareConnection,
	replaceCloudflareConnectionToken,
	startCloudflareOAuth,
} from "src/api/backend/cloudflare";
import { Button, Loading } from "src/components";
import {
	cloudflareAccountIdPattern,
	cloudflareErrorMessage,
	useCloudflareConnections,
	useConnectCloudflareOAuth,
	useDeleteCloudflareConnection,
	useRefreshCloudflareConnection,
	useUpdateCloudflareConnectionCache,
} from "src/hooks/useCloudflare";
import { intl, T } from "src/locale";
import { showDeleteConfirmModal } from "src/modals/DeleteConfirmModal";
import AuthStore from "src/modules/AuthStore";

const oauthStatePattern = /^[A-Za-z0-9_-]{43}$/;
const oauthCodePattern = /^[!-~]{1,2048}$/;

function takeOAuthCallback(): { state: string; code: string } | "error" | null {
	const { pathname, search, hash } = window.location;
	if (pathname !== "/settings" || new URLSearchParams(search).get("tab") !== "cloudflare") return null;
	const params = new URLSearchParams(hash.slice(1));
	const states = params.getAll("cloudflare_state");
	const codes = params.getAll("cloudflare_code");
	const hasError = params.has("cloudflare_error");
	if (!hasError && !states.length && !codes.length) return null;

	// Preserve the router's history entry and settings tab, but remove the one-shot handoff before exchanging it.
	window.history.replaceState(window.history.state, "", `${pathname}${search}`);
	if (hasError || states.length !== 1 || codes.length !== 1) return "error";
	const [state] = states;
	const [code] = codes;
	return oauthStatePattern.test(state) && oauthCodePattern.test(code) ? { state, code } : "error";
}

async function oauthAuthorizationUrl() {
	const { authorizationUrl } = await startCloudflareOAuth();
	const url = new URL(authorizationUrl);
	if (
		url.origin !== "https://dash.cloudflare.com" ||
		url.pathname !== "/oauth2/auth" ||
		url.username ||
		url.password
	) {
		throw new Error("cloudflare.oauth-start-failed");
	}
	const redirects = url.searchParams.getAll("redirect_uri");
	if (redirects.length !== 1) throw new Error("cloudflare.oauth-start-failed");
	const redirect = new URL(redirects[0]);
	// The server only issues HTTP callbacks when the administrator has opted in.
	if (!["http:", "https:"].includes(redirect.protocol) || redirect.origin !== window.location.origin) {
		throw new Error("cloudflare.oauth-origin");
	}
	if (redirect.href !== new URL("/api/cloudflare/oauth/callback", redirect.origin).href) {
		throw new Error("cloudflare.oauth-start-failed");
	}
	return url.href;
}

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
						<T id={connection ? "cloudflare.replace-api-token" : "cloudflare.manual-connection"} />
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
						<T id={connection ? "cloudflare.replace-api-token" : "cloudflare.connect-account"} />
					</Button>
				</Modal.Footer>
			</Form>
		</Modal>
	);
}

function OAuthSelectionModal({ selection, onClose }: { selection: CloudflareOAuthSelection; onClose: () => void }) {
	const id = useId();
	const [accountId, setAccountId] = useState("");
	const account = selection.accounts.find((candidate) => candidate.accountId === accountId);
	const connect = useConnectCloudflareOAuth();
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!account || connect.isPending || connect.isError) return;
		connect.mutate({ selectionId: selection.selectionId, accountId: account.accountId }, { onSuccess: onClose });
	};
	const close = () => {
		if (!connect.isPending) onClose();
	};

	return (
		<Modal show onHide={close} aria-labelledby={`${id}-title`}>
			<Form onSubmit={submit}>
				<Modal.Header closeButton={!connect.isPending} closeLabel={intl.formatMessage({ id: "action.close" })}>
					<Modal.Title id={`${id}-title`}>
						<T id="cloudflare.choose-account" />
					</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					{connect.error && (
						<Alert variant="danger" className="text-break">
							<p className="mb-1">{cloudflareErrorMessage(connect.error)}</p>
							<T id="cloudflare.oauth-restart" />
						</Alert>
					)}
					<p className="text-secondary">
						<T id="cloudflare.oauth-selection-help" />
					</p>
					<Form.Group controlId={`${id}-account`}>
						<Form.Label>
							<T id="cloudflare.account" />
						</Form.Label>
						<Form.Select
							required
							value={accountId}
							disabled={connect.isPending || connect.isError}
							onChange={(event) => setAccountId(event.target.value)}
						>
							<option value="" disabled>
								{intl.formatMessage({ id: "cloudflare.choose-account" })}
							</option>
							{selection.accounts.map(({ accountId: value, name }) => (
								<option value={value} key={value}>
									{intl.formatMessage(
										{ id: "cloudflare.oauth-account-option" },
										{ name, accountId: value },
									)}
								</option>
							))}
						</Form.Select>
					</Form.Group>
					{account && (
						<div className="mt-3">
							<h4>
								<T id="cloudflare.domains" />
							</h4>
							<DomainList domains={account.domains} />
						</div>
					)}
				</Modal.Body>
				<Modal.Footer>
					<Button disabled={connect.isPending} onClick={close}>
						<T id="cancel" />
					</Button>
					<Button
						type="submit"
						actionType="primary"
						disabled={!account || connect.isPending || connect.isError}
						isLoading={connect.isPending}
					>
						<T id="cloudflare.connect-account" />
					</Button>
				</Modal.Footer>
			</Form>
		</Modal>
	);
}

function ConnectionRow({
	connection,
	busy,
	onReplaceToken,
	onDelete,
}: {
	connection: CloudflareConnection;
	busy: boolean;
	onReplaceToken: () => void;
	onDelete: () => void;
}) {
	const { id, name, authType, accountId, domains, tokenConfigured } = connection;
	const refresh = useRefreshCloudflareConnection();

	return (
		<div className="list-group-item px-0">
			<div className="d-flex flex-wrap align-items-start justify-content-between gap-2 mb-2">
				<div className="d-flex flex-wrap align-items-center gap-2">
					<h4 className="m-0 text-break">{name}</h4>
					<span className="badge bg-secondary-lt">
						<T id={authType === "manual" ? "cloudflare.manual-connection" : "cloudflare.oauth"} />
					</span>
				</div>
				<div className="btn-list">
					<Button
						size="sm"
						disabled={busy || refresh.isPending}
						isLoading={refresh.isPending}
						onClick={() => refresh.mutate(id)}
					>
						<T id="cloudflare.refresh-domains" />
					</Button>
					{authType === "manual" && (
						<Button size="sm" disabled={busy || refresh.isPending} onClick={onReplaceToken}>
							<T id="cloudflare.replace-api-token" />
						</Button>
					)}
					<Button size="sm" disabled={busy || refresh.isPending} onClick={onDelete}>
						<T id="action.delete" />
					</Button>
				</div>
			</div>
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
					{!tokenConfigured && (
						<span className="badge bg-yellow-lt">
							<T id="cloudflare.connection-credentials-unavailable" />
						</span>
					)}
				</dd>
				<dt className="col-sm-4">
					<T id="cloudflare.domains" />
				</dt>
				<dd className="col-sm-8 mb-0">
					<DomainList domains={domains} />
				</dd>
			</dl>
		</div>
	);
}

type OAuthCallbackState = "completing" | "failed" | CloudflareOAuthSelection | null;

export default function CloudflareConnections() {
	const id = useId();
	const connections = useCloudflareConnections();
	const deleteConnection = useDeleteCloudflareConnection();
	const oauthStart = useMutation({ mutationFn: oauthAuthorizationUrl, retry: false });
	const [manual, setManual] = useState<CloudflareConnection | "new" | null>(null);
	const [callback, setCallback] = useState<OAuthCallbackState>(null);
	const completion = useRef<Promise<CloudflareOAuthSelection> | null>(null);

	useEffect(() => {
		const handoff = takeOAuthCallback();
		// The Settings route requires an admin; never exchange without a current NPM bearer token.
		if (handoff === "error" || (handoff && !AuthStore.token?.token)) {
			setCallback("failed");
		} else if (handoff && !completion.current) {
			setCallback("completing");
			completion.current = completeCloudflareOAuth(handoff);
		}

		// StrictMode re-runs the effect, not the exchange. Reuse its promise after scrubbing the fragment.
		let active = true;
		void completion.current?.then(
			(selection) => {
				if (active) setCallback(selection);
			},
			() => {
				if (active) setCallback("failed");
			},
		);
		return () => {
			active = false;
		};
	}, []);

	const selection = typeof callback === "object" ? callback : null;
	const busy = manual !== null || oauthStart.isPending || callback === "completing" || !!selection?.accounts.length;
	const canStartOAuth = !busy && connections.isSuccess && connections.data.oauthAvailable;
	const startOAuth = () => {
		if (!canStartOAuth) return;
		setCallback(null);
		const source = window.location.href;
		const entry = window.history.state?.key;
		oauthStart.mutate(undefined, {
			// The per-call handler is discarded on unmount; also check that the history entry has not changed.
			onSuccess: (url) => {
				if (window.location.href === source && window.history.state?.key === entry) window.location.assign(url);
			},
		});
	};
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
				<div className="btn-list">
					<Button disabled={busy || !connections.isSuccess} onClick={() => setManual("new")}>
						<T id="cloudflare.manual-connection" />
					</Button>
					<Button
						actionType="primary"
						disabled={!canStartOAuth}
						isLoading={oauthStart.isPending}
						onClick={startOAuth}
					>
						<T id="cloudflare.connect-to-cloudflare" />
					</Button>
				</div>
			</div>
			<p className="text-secondary">
				<T id="cloudflare.connections-description" />
			</p>
			{connections.isSuccess && !connections.data.managedAvailable && (
				<Alert variant="warning">
					<T id="cloudflare.managed-unavailable" />
				</Alert>
			)}
			{connections.data && !connections.data.oauthAvailable && (
				<p className="text-secondary">
					<T id="cloudflare.oauth-unavailable" />
				</p>
			)}
			{(connections.isPending || callback === "completing") && (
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
			{callback === "failed" && (
				<Alert variant="danger">
					<T id="cloudflare.oauth-complete-failed" />
				</Alert>
			)}
			{selection && !selection.accounts.length && (
				<Alert variant="warning">
					<T id="cloudflare.oauth-no-accounts" />
				</Alert>
			)}
			{oauthStart.isError && (
				<Alert variant="danger">
					<T
						id={
							oauthStart.error.message === "cloudflare.oauth-origin"
								? "cloudflare.oauth-origin"
								: "cloudflare.oauth-start-failed"
						}
					/>
				</Alert>
			)}
			{connections.isSuccess && !connections.data.connections.length && (
				<p className="text-secondary mb-0">
					<T id="cloudflare.no-connections" />
				</p>
			)}
			<div className="list-group list-group-flush">
				{connections.data?.connections.map((connection) => (
					<ConnectionRow
						key={connection.id}
						connection={connection}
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
			{!!selection?.accounts.length && (
				<OAuthSelectionModal selection={selection} onClose={() => setCallback(null)} />
			)}
		</section>
	);
}
