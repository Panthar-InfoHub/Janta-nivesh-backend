import { NextFunction, Request, Response } from "express";
import { isIPv4 } from "net";
import { db } from "../server.js";
import AppError from "../middleware/error.middleware.js";
import logger from "../middleware/logger.js";
import { SIF_ISIN_SET } from "../lib/constants/sif.js";
import { notification_type } from "../lib/types.js";
import {
    create_mf_purchase_schema,
    verify_sif_purchase_confirmation_otp_schema,
    type ResolvedMfPurchaseInput,
} from "../lib/zod-schemas/mf-purchase.schema.js";
import { mf_purchase_controller } from "./mf-purchase.controller.js";
import { fintech_primitive_mandate_service } from "../services/fintech-primitive/mandate.service.js";
import { fintech_primitive_mf_purchase_service } from "../services/fintech-primitive/mf_purchase.service.js";
import { fintech_primitive_payment_service } from "../services/fintech-primitive/payment.service.js";
import { mandate_service } from "../services/mandate.service.js";
import { mf_transaction_plan_service } from "../services/mf-transaction-plan.service.js";
import { mf_product_service } from "../services/mutual-funds/mf-product.service.js";
import { mf_threshold_validation_service } from "../services/mutual-funds/mf-threshold-validation.service.js";
import { notification_producer_service } from "../services/notification.producer.service.js";
import { plan_confirmation_otp_service } from "../services/plan-confirmation-otp.service.js";
import { user_service } from "../services/user.service.js";

/**
 * SIF Lumpsum purchase via eNACH (E_MANDATE):
 *   create -> under_review -> pending
 *   -> PATCH consent -> POST /api/pg/payments/nach (with APPROVED E_MANDATE) -> PATCH state:confirmed
 */
class SifPurchaseControllerClass {

    create_purchase = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user_id = req.user?.id!;
            const input = create_mf_purchase_schema.parse(req.body);
            const raw_ip = req.headers["x-forwarded-for"] || req.ip || req.socket.remoteAddress || "127.0.0.1";
            let user_ip = (Array.isArray(raw_ip) ? raw_ip[0] : raw_ip).split(",")[0].replace("::ffff:", "").trim();

            if (!isIPv4(user_ip)) {
                user_ip = "127.0.0.1";
            }

            const user = await user_service.get_user_by_id(user_id);
            if (!user?.investment_account) {
                throw new AppError("Investment account not set up yet - complete the profile stage first", 400, "INVESTMENT_ACCOUNT_MISSING");
            }

            const product = await mf_product_service.get_by_id(input.mf_product_id);
            if (!product) {
                throw new AppError("Fund not found in the catalogue", 404, "MF_PRODUCT_NOT_FOUND");
            }

            if (!SIF_ISIN_SET.has(product.isin)) {
                throw new AppError(
                    "Only SIF funds are allowed on this endpoint. Use /api/v2/mf/purchase for regular mutual funds.",
                    400,
                    "NON_SIF_FUND_NOT_ALLOWED"
                );
            }

            const { mf_product_id, ...rest } = input;
            const resolved_input: ResolvedMfPurchaseInput = { ...rest, scheme: product.isin };

            logger.info("Creating SIF MF purchase", { user_id, scheme: product.isin, amount: input.amount });

            await mf_threshold_validation_service.validate_lumpsum(product.isin, input.amount);

            const purchase = await fintech_primitive_mf_purchase_service.create_purchase(resolved_input, user.investment_account, user_ip);

            if (!purchase?.id) {
                logger.error("FP SIF mf_purchase response missing id ==> ", purchase);
                throw new AppError("Failed to create SIF MF purchase", 502, "MF_PURCHASE_CREATE_FAILED");
            }

            const saved = await mf_transaction_plan_service.upsert_from_fp(user_id, "PURCHASE", purchase, false);

            res.status(200).json({
                success: true,
                message: "SIF MF purchase created",
                data: {
                    fp_id: saved.fp_id,
                    user_id: saved.user_id,
                    plan_type: saved.plan_type,
                    systematic: saved.systematic,
                    mf_investment_account: saved.mf_investment_account,
                    fp_payment_id: saved.fp_payment_id,
                    fp_created_at: saved.fp_created_at,
                    scheduled_on: purchase.scheduled_on,
                }
            });
            return;
        } catch (error) {
            logger.error("Error in sif create_purchase controller:", error);
            next(error);
            return;
        }
    }

    // Use same API as lumpsum
    fetch_purchase = mf_purchase_controller.fetch_purchase;

    // Use same API as lumpsum
    request_confirmation_otp = mf_purchase_controller.request_confirmation_otp;

    verify_confirmation_otp = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user_id = req.user?.id!;
            const fp_id = req.params.id as string;
            const { otp, mandate_id } = verify_sif_purchase_confirmation_otp_schema.parse(req.body);

            logger.debug(`Verifying user ${user_id} SIF purchase confirmation for SIF lumpsum ${fp_id}`);

            // Validate that transaction is stored.
            const purchase = await mf_transaction_plan_service.get_by_fp_id(user_id, fp_id);
            if (!purchase) {
                throw new AppError("MF purchase not found", 404, "MF_PURCHASE_NOT_FOUND");
            }

            if (!SIF_ISIN_SET.has(purchase.scheme)) {
                throw new AppError(
                    "Only SIF funds can be confirmed via /api/v2/mf/sif-purchase",
                    400,
                    "NON_SIF_FUND_NOT_ALLOWED"
                );
            }

            const user = await user_service.get_user_by_id(user_id);
            if (!user?.email || !user?.phone_no) {
                throw new AppError("User email and phone number are required to confirm", 400, "USER_CONTACT_INFO_MISSING");
            }

            // Validate eNACH mandate ownership, type, approval state, expiry, limit, and non-reuse
            let mandate = await mandate_service.get_user_mandate(user_id, mandate_id);
            if (!mandate) {
                throw new AppError("Mandate not found for this user", 404, "MANDATE_NOT_FOUND");
            }

            if (mandate.status === "PENDING") {
                const fp_mandate = await fintech_primitive_mandate_service.get_mandate(mandate.mandate_id);
                mandate = await mandate_service.sync_from_fp(mandate.id, fp_mandate);
            }

            if (mandate.mandate_type !== "E_MANDATE") {
                throw new AppError(
                    "An eNACH (E_MANDATE) mandate is required for SIF lumpsum purchases",
                    400,
                    "ENACH_MANDATE_REQUIRED"
                );
            }

            if (mandate.status !== "SUCCESS") {
                throw new AppError(
                    "Mandate is not approved yet. Complete authorization before confirming the purchase.",
                    400,
                    "MANDATE_NOT_APPROVED"
                );
            }

            if (mandate.end_date && new Date(mandate.end_date) < new Date()) {
                throw new AppError("Approved mandate has expired. Please authorize a new mandate.", 400, "MANDATE_EXPIRED");
            }

            if (purchase.amount && Number(mandate.amount) < Number(purchase.amount)) {
                throw new AppError(
                    `Approved mandate limit (₹${Number(mandate.amount)}) is less than order amount (₹${Number(purchase.amount)}).`,
                    400,
                    "MANDATE_LIMIT_EXCEEDED"
                );
            }

            if (!purchase.fp_payment_id) {
                const is_already_used = await mf_transaction_plan_service.is_mandate_already_used(mandate.mandate_id, purchase.id);
                if (is_already_used) {
                    throw new AppError(
                        "This mandate is already linked to an existing investment. Every investment requires a newly created mandate.",
                        400,
                        "MANDATE_ALREADY_USED"
                    );
                }
            }

            logger.debug(`All mandate checks passed for SIF purchase confirmation. Checking if mandate is already used.`);
            logger.info("Verifying SIF MF purchase confirmation OTP", { user_id, fp_id, mandate_id: mandate.mandate_id });

            await plan_confirmation_otp_service.verify_otp(user_id, fp_id, otp);

            // 1. Consent - immutable on FP's side once set, so never re-send on retry.
            if (!purchase.consent_given_at) {
                await fintech_primitive_mf_purchase_service.update_purchase(fp_id, {
                    consent: {
                        email: user.email,
                        isd_code: "91",
                        mobile: user.phone_no,
                    },
                });
                await mf_transaction_plan_service.mark_consent_given(purchase.id);
            }

            // 2. eNACH payment against the approved mandate.
            // FP does not deduplicate /api/pg/payments/nach calls, so guard strictly on !fp_payment_id.
            let fp_payment_id = purchase.fp_payment_id;
            let payment: any = null;

            if (!fp_payment_id) {
                if (!purchase.fp_old_id) {
                    logger.error("SIF MF purchase has no fp_old_id, cannot create eNACH payment", { fp_id });
                    throw new AppError("Order is missing its numeric id - re-sync it before confirming", 409, "MF_PURCHASE_OLD_ID_MISSING");
                }

                payment = await fintech_primitive_payment_service.create_nach_payment({
                    mandate_id: Number(mandate.mandate_id),
                    amc_order_ids: [purchase.fp_old_id],
                });

                if (!payment?.id) {
                    logger.error("FP NACH payment response missing id ==> ", payment);
                    throw new AppError("Failed to create eNACH payment", 502, "NACH_PAYMENT_CREATE_FAILED");
                }

                fp_payment_id = String(payment.id);
                await db.mfTransactionPlan.update({
                    where: { id: purchase.id },
                    data: {
                        fp_payment_id,
                        payment_status: payment?.status ?? "PENDING",
                        payment_method: "mandate",
                        payment_source: mandate.mandate_id,
                    },
                });
            }

            // 3. Confirm the order on FP.
            const confirmed = await fintech_primitive_mf_purchase_service.update_purchase(fp_id, { state: "confirmed" });
            const updated = await mf_transaction_plan_service.upsert_from_fp(user_id, "PURCHASE", confirmed, false);

            await notification_producer_service.publish_notification_event(
                user.id,
                "TRANSACTION",
                "SIF Lumpsum purchase initiated",
                `Your SIF lumpsum purchase has been initiated via eNACH`,
                {
                    txn: "mf",
                    sub_type: notification_type.FUND_INC,
                }
            );

            res.status(200).json({
                success: true,
                message: "SIF MF purchase confirmed",
                data: {
                    payment_id: fp_payment_id,
                    payment_status: payment?.status ?? updated.payment_status ?? "PENDING",
                    payment_mode: "E_MANDATE",
                    payment_url: null,
                    purchase: updated,
                }
            });
            return;
        } catch (error) {
            logger.error("Error in sif verify_confirmation_otp controller:", error);
            next(error);
            return;
        }
    }
}

export const sif_purchase_controller = new SifPurchaseControllerClass();
