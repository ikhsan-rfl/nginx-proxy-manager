import express from "express";
import cloudflare from "../internal/cloudflare.js";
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

router.use(admin);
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
