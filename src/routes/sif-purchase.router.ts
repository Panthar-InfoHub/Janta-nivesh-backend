import { Router } from "express";
import { sif_purchase_controller } from "../controller/sif-purchase.controller.js";
import { login_require } from "../middleware/session.middleware.js";
import { plan_otp_rate_limiter, transaction_rate_limiter } from "../middleware/rate-limiter.middleware.js";

export const sif_purchase_router = Router();

sif_purchase_router.post("/", login_require, transaction_rate_limiter, sif_purchase_controller.create_purchase);
sif_purchase_router.get("/:id", login_require, sif_purchase_controller.fetch_purchase);
sif_purchase_router.post("/:id/confirm/request-otp", login_require, plan_otp_rate_limiter, sif_purchase_controller.request_confirmation_otp);
sif_purchase_router.post("/:id/confirm/verify-otp", login_require, sif_purchase_controller.verify_confirmation_otp);
