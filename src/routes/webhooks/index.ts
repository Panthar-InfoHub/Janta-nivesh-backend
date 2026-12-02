import { Router } from "express";
import { mount_routes, type RouteEntry } from "../route-registry.js";
import { fp_webhook_router } from "./fp.webhook.router.js";
import { kyc_webhook_router } from "./kyc.webhook.router.js";
import { mandate_webhook_router } from "./mandate.webhook.router.js";

const WEBHOOK_ROUTES: readonly RouteEntry[] = [
    { path: "/mandate", router: mandate_webhook_router },
    { path: "/fp", router: fp_webhook_router },
    { path: "/kyc", router: kyc_webhook_router },
];

export const webhook_router = mount_routes(Router(), WEBHOOK_ROUTES);
