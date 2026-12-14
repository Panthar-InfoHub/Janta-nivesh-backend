import { Router } from "express";
import { admin_controller } from "../controller/admin.controller.js";
import { admin_require } from "../middleware/admin.middleware.js";

export const admin_router = Router();

// Admin OTP-bypass login - gated by admin_require (x-admin-secret header) in all environments.
admin_router.post("/login", admin_require, admin_controller.admin_login);

// Bulk-inserts/updates the curated ISIN list (Excel -> JSON, converted externally). Runs in
// production, so admin_require's secret header is the only gate - no dev_only_require.
admin_router.post("/mf-product-import", admin_require, admin_controller.import_mf_products);

admin_router.post("/mf-sub-category-import", admin_require, admin_controller.import_mf_sub_category);
admin_router.post("/mf-nav-history-import", admin_require, admin_controller.import_mf_nav_history);