import { db } from "../server.js";
import type { Prisma } from "../prisma/generated/prisma/client.js";
import logger from "../middleware/logger.js";
import AppError from "../middleware/error.middleware.js";

class MandateServiceClass {

    get_all = async (
        user_id: string,
        status?: "PENDING" | "SUCCESS" | "FAILED",
        mandate_type?: "UPI" | "E_MANDATE",
    ) => {
        return await db.mandate.findMany({
            where: {
                user_id,
                ...(status ? { status } : {}),
                ...(mandate_type ? { mandate_type } : {}),
            },
            orderBy: { createdAt: "desc" },
        });
    };

    /**
     * Finds an approved, non-expired mandate covering the required amount.
     * Throws specific AppError if no approved mandate exists, if all are expired, or if limit is insufficient.
     */
    find_valid_mandate_for_sip = async (user_id: string, required_amount?: number) => {
        const mandates = await this.get_all(user_id);
        const approved_mandates = mandates.filter((m) => m.status === "SUCCESS");

        if (approved_mandates.length === 0) {
            throw new AppError("No approved mandate found - create and authorize a mandate first", 400, "APPROVED_MANDATE_REQUIRED");
        }

        const now = new Date();
        const active_mandates = approved_mandates.filter((m) => !m.end_date || new Date(m.end_date) >= now);

        if (active_mandates.length === 0) {
            throw new AppError("Approved mandate has expired. Please authorize a new mandate.", 400, "MANDATE_EXPIRED");
        }

        if (required_amount != null && required_amount > 0) {
            const covering_mandates = active_mandates.filter((m) => Number(m.amount) >= required_amount);
            if (covering_mandates.length === 0) {
                const max_limit = Math.max(...active_mandates.map((m) => Number(m.amount)));
                throw new AppError(
                    `Approved mandate limit (₹${max_limit}) is less than required SIP installment amount (₹${required_amount}). Please authorize a new mandate.`,
                    400,
                    "MANDATE_LIMIT_EXCEEDED"
                );
            }
            return covering_mandates[0];
        }

        return active_mandates[0];
    };

    get_by_fp_payment_id = async (fp_payment_id: string) => {
        return await db.mandate.findFirst({ where: { fp_payment_id } });
    }

    create = async (user_id: string, data: {
        mandate_id: string;
        amount: number;
        bank_account: string;
        fp_bank_account_id: string;
        mandate_type?: "UPI" | "E_MANDATE";
        fp_payment_id?: string | null;
        start_date?: Date | null;
        end_date?: Date | null;
    }) => {
        logger.debug("Persisting mandate", { user_id, mandate_id: data.mandate_id, mandate_type: data.mandate_type ?? "UPI" });

        return await db.mandate.create({
            data: {
                user_id,
                mandate_id: data.mandate_id,
                mandate_type: data.mandate_type ?? "UPI",
                amount: data.amount,
                bank_account: data.bank_account,
                fp_bank_account_id: data.fp_bank_account_id,
                fp_payment_id: data.fp_payment_id ?? null,
                start_date: data.start_date ?? null,
                end_date: data.end_date ?? null,
            }
        });
    }

    update = async (id: string, data: Prisma.MandateUpdateInput) => {
        return await db.mandate.update({ where: { id }, data });
    }

    /** Ownership-scoped lookup by FP's mandate id (what the client gets back from create). */
    get_by_mandate_id = async (user_id: string, mandate_id: string) => {
        return await db.mandate.findFirst({ where: { user_id, mandate_id } });
    }

    /** Ownership-scoped lookup matching either FP's mandate_id or our internal CUID id. */
    get_user_mandate = async (user_id: string, mandate_id: string) => {
        return await db.mandate.findFirst({
            where: {
                user_id,
                OR: [
                    { mandate_id },
                    { id: mandate_id },
                ],
            },
        });
    }

    /**
     * FP mandate_status -> our 3-state enum. Full FP vocab per the webhook event list:
     * created / received / submitted / approved / rejected / cancelled.
     */
    private map_status = (mandate_status?: string): "PENDING" | "SUCCESS" | "FAILED" => {
        switch ((mandate_status ?? "").toUpperCase()) {
            case "APPROVED":
                return "SUCCESS";
            case "REJECTED":
            case "CANCELLED":
                return "FAILED";
            default: // CREATED / RECEIVED / SUBMITTED - still in flight
                return "PENDING";
        }
    }

    /** Refreshes our row from a GET /api/pg/mandates/:id response. */
    sync_from_fp = async (id: string, fp_mandate: any) => {
        logger.debug("Syncing mandate from FP", { id, mandate_status: fp_mandate?.mandate_status });

        return await this.update(id, {
            status: this.map_status(fp_mandate?.mandate_status),
            umrn: fp_mandate?.umrn ?? undefined,
            failure_reason: fp_mandate?.rejected_reason ?? undefined,
            mandate_type: fp_mandate?.mandate_type ?? undefined,
            provider_name: fp_mandate?.provider_name ?? undefined,
            amount: fp_mandate?.mandate_limit ?? undefined,
            start_date: fp_mandate?.valid_from ? new Date(fp_mandate.valid_from) : undefined,
        });
    }
}

export const mandate_service = new MandateServiceClass();
