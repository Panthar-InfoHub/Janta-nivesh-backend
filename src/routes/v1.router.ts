import { Router } from "express";
import { fd_router } from "./fd.router.js";
import { migration_router } from "./migration.router.js";
import { report_router } from "./report.router.js";
import { mount_routes, type RouteEntry } from "./route-registry.js";
import { test_router } from "./test.router.js";
import { user_assets_router } from "./user/user.assets.router.js";
import { user_finance_router } from "./user/user.finance.router.js";
import { user_goal_router } from "./user/user.goal.router.js";
import { user_insurance_router } from "./user/user.insurance.router.js";
import { user_loan_router } from "./user/user.loan.router.js";
import { user_router } from "./user/user.router.js";
import { webhook_router as fd_webhook_router } from "./webhook.validation.router.js";

const V1_ROUTES: readonly RouteEntry[] = [
    { path: "/migration", router: migration_router },
    { path: "/user", router: user_router },
    { path: "/fd", router: fd_router },
    { path: "/test", router: test_router },
    { path: "/fd/webhook", router: fd_webhook_router },
    { path: "/user-assets", router: user_assets_router },
    { path: "/user-finance", router: user_finance_router },
    { path: "/user-loan", router: user_loan_router },
    { path: "/user-insurance", router: user_insurance_router },
    { path: "/user-goal", router: user_goal_router },
    { path: "/report", router: report_router },
];

export const v1_router = mount_routes(Router(), V1_ROUTES);

// Health check
v1_router.get("/ping", (_req, res) => {
    res.status(200).send({ message: "server is running....." });
});
