import express from "express";
import cloudflare from "../internal/cloudflare.js";
import { completeOAuth, oauthConfigured, startOAuth } from "../lib/cloudflare-oauth.js";
import errs from "../lib/error.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import apiValidator from "../lib/validator/api.js";
import { getValidationSchema } from "../schema/index.js";

const router = express.Router({ caseSensitive: true, strict: true });

function admin(req, res, next) {
	if (req.method === "OPTIONS") return res.sendStatus(204);
	return jwtdecode()(req, res, (err) => {
		if (err) return next(err);
		const { access } = res.locals;
		return access.hasRole("admin") && access.token.hasScope("user") ? next() : next(new errs.PermissionError());
	});
}

const id = (value) => {
	if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647) throw new errs.ItemNotFoundError();
	return Number(value);
};
const input = (path, req) =>
	apiValidator(getValidationSchema(`/cloudflare${path}`, req.method.toLowerCase()), req.body);

async function manualInput(path, req) {
	// Reject non-string tokens before Ajv coerces types. Its debug payload includes the entire request body.
	if (req.body?.api_token !== undefined && typeof req.body.api_token !== "string") {
		throw new errs.ValidationError("Enter a valid Cloudflare API token.");
	}
	try {
		return await input(path, req);
	} catch (error) {
		if (!(error instanceof errs.ValidationError)) throw error;
		throw new errs.ValidationError("Check the Cloudflare connection fields and enter a valid API token.");
	}
}

// This is a browser redirect, not an authenticated API call. Exchange happens only
// after the frontend resumes its authenticated NPM session and submits the state.
router.get("/oauth/callback", (req, res) => {
	if (!oauthConfigured()) throw new errs.ConfigurationError("Cloudflare OAuth is not configured on this server.");
	const { code, state, error } = req.query;
	let fragment = "cloudflare_error=1";
	if (
		error === undefined &&
		typeof code === "string" &&
		/^[!-~]{1,2048}$/.test(code) &&
		typeof state === "string" &&
		/^[A-Za-z0-9_-]{43}$/.test(state)
	) {
		const handoff = new URLSearchParams({ cloudflare_state: state, cloudflare_code: code }).toString();
		if (handoff.length <= 3000) fragment = handoff;
	}
	res.set("Referrer-Policy", "no-referrer").set("Location", `/settings?tab=cloudflare#${fragment}`).status(303).end();
});

router.use(admin);
router.get("/connections", async (_, res) => res.send(await cloudflare.connections()));
router.post("/connections", async (req, res) => {
	if (typeof req.body?.name !== "string" || typeof req.body?.account_id !== "string") {
		throw new errs.ValidationError("Enter the Cloudflare account name and ID.");
	}
	res.status(201).send(await cloudflare.addConnection(await manualInput("/connections", req)));
});
router.put("/connections/:connectionID/token", async (req, res) => {
	const connectionId = id(req.params.connectionID);
	const credential = await manualInput("/connections/{connectionID}/token", req);
	res.send(await cloudflare.replaceConnectionToken(connectionId, credential));
});
router.post("/connections/:connectionID/refresh", async (req, res) =>
	res.send(await cloudflare.refreshConnection(id(req.params.connectionID))),
);
router.delete("/connections/:connectionID", async (req, res) => {
	await cloudflare.deleteConnection(id(req.params.connectionID));
	res.send({});
});
router.post("/oauth/start", async (req, res) => {
	await input("/oauth/start", req);
	res.send(await startOAuth(res.locals.token));
});
router.post("/oauth/complete", async (req, res) => {
	if (typeof req.body?.code !== "string" || typeof req.body?.state !== "string") {
		throw new errs.ValidationError("Invalid Cloudflare OAuth response.");
	}
	res.send(await completeOAuth(res.locals.token, await input("/oauth/complete", req)));
});
router.post("/oauth/connect", async (req, res) =>
	res.send(await cloudflare.connectOAuth(res.locals.token, await input("/oauth/connect", req))),
);
router.get("/accounts", async (_, res) => res.send(await cloudflare.accounts()));
router.post("/accounts", async (req, res) =>
	res.status(201).send(await cloudflare.saveAccount(await input("/accounts", req))),
);
router.put("/accounts/:accountID", async (req, res) =>
	res.send(await cloudflare.saveAccount(await input("/accounts/{accountID}", req), id(req.params.accountID))),
);
router.delete("/accounts/:accountID", async (req, res) => {
	await cloudflare.deleteAccount(id(req.params.accountID));
	res.send({});
});
router.get("/hosts/:hostID", async (req, res) => res.send(await cloudflare.publications(id(req.params.hostID))));
router.post("/hosts/:hostID/named", async (req, res) =>
	res
		.status(201)
		.send(await cloudflare.publishNamed(id(req.params.hostID), await input("/hosts/{hostID}/named", req))),
);
router.post("/hosts/:hostID/quick", async (req, res) =>
	res.status(201).send(await cloudflare.startQuick(id(req.params.hostID), await input("/hosts/{hostID}/quick", req))),
);
for (const mode of ["named", "quick"]) {
	router.delete(`/hosts/:hostID/${mode}`, async (req, res) => {
		await cloudflare.unpublish(id(req.params.hostID), mode);
		res.send({});
	});
}

export default router;
