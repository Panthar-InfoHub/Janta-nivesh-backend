import { Router } from "express";
import { admin_router } from "./admin.router.js";
import { auth_router } from "./auth.router.js";
import { bundle_router } from "./bundle.router.js";
import { fire_report_router } from "./fire-report.router.js";
import { frontend_router } from "./frontend.router.js";
import { job_router } from "./job.router.js";
import { mandate_router } from "./mandate.router.js";
import { mf_scheme_router } from "./mf-scheme.router.js";
import { mf_router } from "./mf.router.js";
import { onboarding_router } from "./onboarding_routers/index.js";
import { payment_router } from "./payment.router.js";
import { report_router } from "./report.router.js";
import { mount_routes, type RouteEntry } from "./route-registry.js";
import { user_goal_router } from "./user/user.goal.router.js";
import { user_router } from "./user/user.router.js";
import { webhook_router } from "./webhooks/index.js";

const V2_ROUTES: readonly RouteEntry[] = [
    { path: "/auth", router: auth_router },
    { path: "/onboarding", router: onboarding_router },
    { path: "/mandate", router: mandate_router },
    { path: "/webhook", router: webhook_router },
    { path: "/mf-scheme", router: mf_scheme_router },
    { path: "/mf", router: mf_router },
    { path: "/frontend", router: frontend_router },
    { path: "/user", router: user_router },
    { path: "/user-goal", router: user_goal_router },
    { path: "/report", router: report_router },
    { path: "/bundles", router: bundle_router },
    { path: "/payment", router: payment_router },
    // Admin/internal-ops routes. Mounted unconditionally - each route decides its own restriction
    // level via middleware (see admin.middleware.ts): /login additionally requires dev_only_require
    // since it mints auth tokens, but e.g. /mf-product-import needs to run in production too and
    // relies on admin_require's x-admin-secret check alone.
    { path: "/admin", router: admin_router },
    { path: "/jobs", router: job_router },
    { path: "/fire-report", router: fire_report_router },
];

export const v2_router = mount_routes(Router(), V2_ROUTES);
