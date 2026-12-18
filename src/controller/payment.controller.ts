import { NextFunction, Request, Response } from "express";
import { db } from "../server.js";
import logger from "../middleware/logger.js";
import AppError from "../middleware/error.middleware.js";
import { fintech_primitive_payment_service } from "../services/fintech-primitive/payment.service.js";
import { mf_transaction_plan_service } from "../services/mf-transaction-plan.service.js";

class PaymentControllerClass {
    /**
     * GET /api/v2/payment/:id
     * Returns payment status and details for given payment ID (ownership-scoped).
     */
    get_payment_status = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user_id = req.user?.id!;
            const payment_id = req.params.id as string;

            if (!payment_id) {
                throw new AppError("Payment ID is required", 400, "PAYMENT_ID_REQUIRED");
            }

            const [owned_plan, owned_mandate] = await Promise.all([
                db.mfTransactionPlan.findFirst({
                    where: { user_id, fp_payment_id: payment_id },
                    select: { id: true, payment_status: true },
                }),
                db.mandate.findFirst({
                    where: { user_id, fp_payment_id: payment_id },
                    select: { id: true },
                }),
            ]);

            if (!owned_plan && !owned_mandate) {
                logger.error(`Payment ${payment_id} not belong to user ${user_id}`);
                throw new AppError("Payment not belong to user", 403, "PAYMENT_NOT_BELONG");
            }

            logger.info("Fetching payment status", { user_id, payment_id });
            const result = await fintech_primitive_payment_service.fetch_payment(payment_id);

            if (owned_plan && result?.status && result.status !== owned_plan.payment_status) {
                await mf_transaction_plan_service.set_payment_status(owned_plan.id, result.status);
            }

            res.status(200).json({
                success: true,
                message: "Payment status fetched successfully",
                data: result,
            });
            return;
        } catch (error) {
            logger.error("Error in get_payment_status controller:", error);
            next(error);
            return;
        }
    };
}

export const payment_controller = new PaymentControllerClass();
