import { IconTrash } from "@tabler/icons-react";
import { type FormEvent, useId, useRef, useState } from "react";
import { Alert, Form } from "react-bootstrap";
import type { CloudflareAccount, CloudflareAccountInput, CloudflareDomain } from "src/api/backend/cloudflare";
import { Button, Loading } from "src/components";
import {
	cloudflareAccountIdPattern,
	cloudflareErrorMessage,
	cloudflareTokenPrefix,
	normalizeCloudflareDomain,
	useCloudflareAccounts,
	useDeleteCloudflareAccount,
	useSaveCloudflareAccount,
} from "src/hooks/useCloudflare";
import { intl, T } from "src/locale";
import { showDeleteConfirmModal } from "src/modals/DeleteConfirmModal";
import CloudflareConnections from "./CloudflareConnections";

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const tokenEnvironmentPattern = /^CLOUDFLARE_API_TOKEN_[A-Z0-9_]{1,48}$/;

const accountFields = [
	{ field: "name", label: "cloudflare.account-name" },
	{ field: "accountId", label: "cloudflare.account-id" },
	{ field: "tunnelId", label: "cloudflare.tunnel-id" },
	{ field: "tokenEnvironment", label: "cloudflare.token-environment" },
] as const;

interface AccountFormProps {
	account?: CloudflareAccount;
	accounts: CloudflareAccount[];
	onClose: () => void;
}

function AccountForm({ account, accounts, onClose }: AccountFormProps) {
	const id = useId();
	const [draft, setDraft] = useState(() => ({
		name: account?.name ?? "",
		accountId: account?.accountId ?? "",
		tunnelId: account?.tunnelId ?? "",
		tokenEnvironment: account?.tokenEnvironment ?? "",
		domains: (account?.domains.length ? account.domains : [{ name: "", zoneId: "" }]).map((domain, key) => ({
			...domain,
			key,
		})),
	}));
	const nextKey = useRef(draft.domains.length);
	const [validationError, setValidationError] = useState<string | null>(null);
	const saveAccount = useSaveCloudflareAccount();

	const update = (values: Partial<typeof draft>) => {
		setDraft((current) => ({ ...current, ...values }));
		if (validationError) setValidationError(null);
		if (saveAccount.isError) saveAccount.reset();
	};

	const updateDomain = (key: number, values: Partial<CloudflareDomain>) => {
		update({ domains: draft.domains.map((domain) => (domain.key === key ? { ...domain, ...values } : domain)) });
	};

	const save = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (saveAccount.isPending) return;
		const fail = (id: string, data?: Record<string, string>) =>
			setValidationError(intl.formatMessage({ id }, data));
		const name = draft.name.trim();
		const accountId = draft.accountId.trim().toLowerCase();
		const tunnelId = draft.tunnelId.trim().toLowerCase();
		const tokenEnvironment = draft.tokenEnvironment.trim();
		if (!name) return fail("cloudflare.account-name-required");
		if (accounts.some((item) => item.id !== account?.id && item.name.toLowerCase() === name.toLowerCase())) {
			return fail("cloudflare.duplicate-account");
		}
		if (!cloudflareAccountIdPattern.test(accountId)) return fail("cloudflare.invalid-account-id");
		if (!uuidPattern.test(tunnelId)) return fail("cloudflare.invalid-tunnel-id");
		if (!tokenEnvironmentPattern.test(tokenEnvironment)) {
			return fail("cloudflare.invalid-token-environment", { prefix: cloudflareTokenPrefix });
		}
		const domains: CloudflareDomain[] = [];
		const names = new Set<string>();
		for (const input of draft.domains) {
			if (!input.name.trim()) return fail("cloudflare.domain-name-required");
			const domain = normalizeCloudflareDomain(input.name);
			if (!domain) return fail("cloudflare.invalid-domain", { domain: input.name });
			const zoneId = input.zoneId.trim().toLowerCase();
			if (!cloudflareAccountIdPattern.test(zoneId)) return fail("cloudflare.invalid-zone-id", { domain });
			if (names.has(domain)) return fail("cloudflare.duplicate-domain", { domain });
			names.add(domain);
			domains.push({ name: domain, zoneId });
		}
		const values: CloudflareAccountInput = { name, accountId, tunnelId, tokenEnvironment, domains };
		saveAccount.mutate({ id: account?.id, values }, { onSuccess: onClose });
	};

	const error = validationError ?? (saveAccount.error && cloudflareErrorMessage(saveAccount.error));
	return (
		<Form className="border-bottom pb-3 mb-3" noValidate onSubmit={save}>
			<h4>
				<T id={account ? "cloudflare.edit-external-profile" : "cloudflare.add-external-profile"} />
			</h4>
			{error && (
				<Alert variant="danger" className="text-break">
					{error}
				</Alert>
			)}
			<fieldset disabled={saveAccount.isPending}>
				<div className="row g-3 mb-3">
					{accountFields.map(({ field, label }) => (
						<Form.Group key={field} className="col-12 col-lg-6" controlId={`${id}-${field}`}>
							<Form.Label className="required">
								<T id={label} />
							</Form.Label>
							<Form.Control
								value={draft[field]}
								maxLength={field === "name" ? 80 : undefined}
								autoComplete="off"
								spellCheck={field === "name"}
								autoCapitalize={field === "name" ? undefined : "none"}
								aria-describedby={field === "tokenEnvironment" ? `${id}-token-help` : undefined}
								onChange={(event) => update({ [field]: event.target.value })}
								required
							/>
							{field === "tokenEnvironment" && (
								<Form.Text id={`${id}-token-help`}>
									<T id="cloudflare.token-help" data={{ prefix: cloudflareTokenPrefix }} />
								</Form.Text>
							)}
						</Form.Group>
					))}
				</div>
				<fieldset className="mb-3">
					<legend className="h4">
						<T id="cloudflare.domains" />
					</legend>
					{draft.domains.map(({ key, name, zoneId }, index) => (
						<div key={key} className="row gx-2 gy-2 align-items-end mb-2">
							<Form.Group className="col-12 col-md" controlId={`${id}-domain-${key}`}>
								<Form.Label className="required">
									<T id="cloudflare.domain-name" />
								</Form.Label>
								<Form.Control
									value={name}
									placeholder="example.com"
									autoComplete="off"
									spellCheck={false}
									autoCapitalize="none"
									onChange={(event) => updateDomain(key, { name: event.target.value })}
									required
								/>
							</Form.Group>
							<Form.Group className="col col-md" controlId={`${id}-zone-${key}`}>
								<Form.Label className="required">
									<T id="cloudflare.zone-id" />
								</Form.Label>
								<Form.Control
									value={zoneId}
									autoComplete="off"
									spellCheck={false}
									autoCapitalize="none"
									onChange={(event) => updateDomain(key, { zoneId: event.target.value })}
									required
								/>
							</Form.Group>
							<div className="col-auto">
								<button
									type="button"
									className="btn btn-icon"
									aria-label={intl.formatMessage(
										{ id: "cloudflare.remove-domain" },
										{ count: index + 1 },
									)}
									disabled={draft.domains.length <= 1}
									onClick={() =>
										update({ domains: draft.domains.filter((domain) => domain.key !== key) })
									}
								>
									<IconTrash size={16} aria-hidden="true" />
								</button>
							</div>
						</div>
					))}
					<Button
						size="sm"
						onClick={() =>
							update({ domains: [...draft.domains, { name: "", zoneId: "", key: nextKey.current++ }] })
						}
					>
						<T id="cloudflare.add-domain" />
					</Button>
				</fieldset>
				<div className="btn-list justify-content-end">
					<Button onClick={onClose}>
						<T id="cancel" />
					</Button>
					<Button type="submit" actionType="primary" isLoading={saveAccount.isPending}>
						<T id="save" />
					</Button>
				</div>
			</fieldset>
		</Form>
	);
}

function ExternalAccounts() {
	const id = useId();
	const settings = useCloudflareAccounts();
	const deleteAccount = useDeleteCloudflareAccount();
	const [editing, setEditing] = useState<CloudflareAccount | "new" | null>(null);
	const accounts = settings.data?.accounts ?? [];
	const actionsDisabled = !!editing || deleteAccount.isPending || !settings.isSuccess;

	const removeAccount = (account: CloudflareAccount) => {
		showDeleteConfirmModal({
			tTitle: "cloudflare.delete-account",
			children: <T id="cloudflare.delete-account-description" data={{ name: account.name }} />,
			formatError: cloudflareErrorMessage,
			onConfirm: () => deleteAccount.mutateAsync(account.id),
		});
	};

	return (
		<section className="border-top pt-4 mt-4" aria-labelledby={`${id}-title`}>
			<div className="d-flex flex-wrap gap-2 align-items-center justify-content-between mb-3">
				<h3 className="m-0" id={`${id}-title`}>
					<T id="cloudflare.external-profiles" />
				</h3>
				<Button disabled={actionsDisabled} onClick={() => setEditing("new")}>
					<T id="cloudflare.add-external-profile" />
				</Button>
			</div>
			<p className="text-secondary">
				<T id="cloudflare.settings-description" />
			</p>
			{settings.isPending && (
				<div role="status">
					<Loading noLogo />
				</div>
			)}
			{settings.isError && (
				<Alert variant="danger" className="text-break">
					<p className="mb-2">
						<T id="cloudflare.accounts-load-failed" /> {cloudflareErrorMessage(settings.error)}
					</p>
					<Button size="sm" disabled={settings.isFetching} onClick={() => void settings.refetch()}>
						<T id="cloudflare.retry" />
					</Button>
				</Alert>
			)}
			{settings.data && !settings.data.namedAvailable && (
				<Alert variant="warning">
					<T id="cloudflare.named-unavailable" />
				</Alert>
			)}
			{editing && (
				<AccountForm
					account={editing === "new" ? undefined : editing}
					accounts={accounts}
					onClose={() => setEditing(null)}
				/>
			)}
			{settings.isSuccess && !accounts.length && !editing && (
				<p className="text-secondary mb-0">
					<T id="cloudflare.no-external-profiles" />
				</p>
			)}
			<div className="list-group list-group-flush">
				{accounts.map((account) => (
					<div key={account.id} className="list-group-item px-0">
						<div className="d-flex flex-wrap align-items-start justify-content-between gap-2 mb-2">
							<h4 className="m-0 text-break">{account.name}</h4>
							<div className="btn-list">
								<Button size="sm" disabled={actionsDisabled} onClick={() => setEditing(account)}>
									<T id="action.edit" />
								</Button>
								<Button size="sm" disabled={actionsDisabled} onClick={() => removeAccount(account)}>
									<T id="action.delete" />
								</Button>
							</div>
						</div>
						<dl className="row mb-0">
							<dt className="col-sm-4">
								<T id="cloudflare.account-id" />
							</dt>
							<dd className="col-sm-8 text-break">
								<code>{account.accountId}</code>
							</dd>
							<dt className="col-sm-4">
								<T id="cloudflare.tunnel-id" />
							</dt>
							<dd className="col-sm-8 text-break">
								<code>{account.tunnelId}</code>
							</dd>
							<dt className="col-sm-4">
								<T id="cloudflare.token-environment" />
							</dt>
							<dd className="col-sm-8 d-flex flex-wrap align-items-center gap-2 text-break">
								<code>{account.tokenEnvironment}</code>
								<span className={`badge ${account.tokenConfigured ? "bg-green-lt" : "bg-yellow-lt"}`}>
									<T
										id={
											account.tokenConfigured
												? "cloudflare.token-configured"
												: "cloudflare.token-not-configured"
										}
									/>
								</span>
							</dd>
							<dt className="col-sm-4">
								<T id="cloudflare.domains" />
							</dt>
							<dd className="col-sm-8 d-flex flex-wrap gap-1 mb-0">
								{account.domains.map(({ name }) => (
									<span key={name} className="badge bg-teal-lt text-wrap text-break">
										{name}
									</span>
								))}
							</dd>
						</dl>
					</div>
				))}
			</div>
		</section>
	);
}

export default function Cloudflare() {
	return (
		<div className="card-body">
			<CloudflareConnections />
			<ExternalAccounts />
		</div>
	);
}
