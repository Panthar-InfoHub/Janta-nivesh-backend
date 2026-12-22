import { db } from "../server.js";
import logger from "../middleware/logger.js";
import AppError from "../middleware/error.middleware.js";
import { MfTransactionState } from "../prisma/generated/prisma/enums.js";
import { SIF_ISIN_SET } from "../lib/constants/sif.js";

export type MfPlanType = "PURCHASE" | "REDEMPTION" | "SWITCH";

export type { MfTransactionState };

// Derived from the generated Prisma enum, deliberately NOT hand-listed: a hand-rolled copy silently
// drifts the moment a value is added to the schema, and the symptom is a 502 UNKNOWN_FP_STATE on a
// state Postgres would have accepted (which is exactly what happened when UNDER_REVIEW was added).
const MF_TRANSACTION_STATES: readonly string[] = Object.values(MfTransactionState);

// FP sends lowercase snake_case state strings (e.g. "review_completed"); our enum is
// SCREAMING_SNAKE_CASE to match every other enum in this codebase. Validates rather than
// blindly casting - an unrecognized value should fail loudly here, not as an opaque Postgres
// enum-constraint error out of the upsert below.
const to_mf_transaction_state = (raw: string): MfTransactionState => {
    const upper = raw.toUpperCase();
    if (MF_TRANSACTION_STATES.includes(upper)) {
        return upper as MfTransactionState;
    }
    logger.error("Unrecognized FP transaction state", { raw });
    throw new AppError(`Unrecognized transaction state from FP: ${raw}`, 502, "UNKNOWN_FP_STATE");
};

// One ledger for every MF transaction a user makes - systematic plans (SIP/SWP/STP) and
// one-shot orders (lumpsum purchase/redemption/switch) both live here, discriminated by
// `systematic`. The FP payloads across all of these are near-identical, so one upsert handles
// all of them - type-specific fields just come back undefined for the type that doesn't use them.
class MfTransactionPlanServiceClass {

    /**
     * `systematic` matters here: plans and one-shot orders share plan_type (a lumpsum purchase and
     * a SIP are both PURCHASE), so a listing that filters on plan_type alone would mix them.
     * Callers listing plans must pass true.
     */
    get_all = async (
        user_id: string,
        plan_type?: MfPlanType,
        systematic?: boolean,
        state?: MfTransactionState,
        include_product: boolean = true,
        exclude_schemes?: string[]
    ) => {
        return await db.mfTransactionPlan.findMany({
            where: {
                user_id,
                ...(plan_type ? { plan_type } : {}),
                ...(systematic === undefined ? {} : { systematic }),
                ...(state ? { state } : {}),
                ...(exclude_schemes && exclude_schemes.length > 0 ? { scheme: { notIn: exclude_schemes } } : {}),
            },
            include: include_product ? {
                mf_product: {
                    select: {
                        id: true,
                        name: true,
                        isin: true,
                        img_url: true,
                        latest_nav: true,
                        latest_nav_date: true,
                        scheme_plan: {
                            select: {
                                fund_category: true,
                                sub_category: true,
                                plan_type: true,
                                option: true,
                            },
                        },
                    },
                },
            } : undefined,
            orderBy: { createdAt: "desc" },
        });
    };

    /**
     * Paginated transaction listing with optional filters by plan_type, systematic, and state.
     * Includes enriched fund catalogue details (name, isin, img_url logo, latest NAV).
     */
    get_paginated = async ({
        user_id,
        plan_type,
        systematic,
        state,
        page = 1,
        limit = 20,
    }: {
        user_id: string;
        plan_type?: MfPlanType;
        systematic?: boolean;
        state?: MfTransactionState;
        page?: number;
        limit?: number;
    }) => {
        const where = {
            user_id,
            ...(plan_type ? { plan_type } : {}),
            ...(systematic === undefined ? {} : { systematic }),
            ...(state ? { state } : {}),
        };

        const [items, total] = await Promise.all([
            db.mfTransactionPlan.findMany({
                where,
                select: {
                    id: true,
                    user_id: true,
                    plan_type: true,
                    fp_id: true,
                    fp_old_id: true,
                    fp_payment_id: true,
                    payment_status: true,
                    mf_investment_account: true,
                    scheme: true,
                    folio_number: true,
                    amount: true,
                    units: true,
                    systematic: true,
                    frequency: true,
                    installment_day: true,
                    scheduled_on: true,
                    number_of_installments: true,
                    remaining_installments: true,
                    state: true,
                    payment_method: true,
                    payment_source: true,
                    switch_to_scheme: true,
                    traded_on: true,
                    submitted_at: true,
                    succeeded_at: true,
                    allotted_units: true,
                    allotted_nav_date: true,
                    purchased_amount: true,
                    purchased_price: true,
                    failed_at: true,
                    reason: true,
                    fp_created_at: true,
                    createdAt: true,
                    updatedAt: true,
                    // raw_response is omitted!

                    // Relations are supported directly inside select:
                    mf_product: {
                        select: {
                            id: true,
                            name: true,
                            isin: true,
                            img_url: true,
                            latest_nav: true,
                            latest_nav_date: true,
                            scheme_plan: {
                                select: {
                                    fund_category: true,
                                    sub_category: true,
                                    plan_type: true,
                                    option: true,
                                },
                            },
                        },
                    },
                },
                orderBy: [
                    { fp_created_at: { sort: "desc", nulls: "last" } },
                    { createdAt: "desc" },
                ],
                skip: (page - 1) * limit,
                take: limit,
            }),
            db.mfTransactionPlan.count({ where }),
        ]);

        return {
            items,
            pagination: {
                page,
                limit,
                total,
                total_pages: Math.ceil(total / limit) || 1,
            },
        };
    };

    get_by_fp_id = async (user_id: string, fp_plan_id: string) => {
        return await db.mfTransactionPlan.findFirst({ where: { user_id, fp_id: fp_plan_id } });
    }

    /**
     * Upserts from an FP plan/order payload (create/fetch/update all return the same shape),
     * keyed on fp_id so repeated syncs just refresh the row.
     *
     * `systematic` is an explicit argument, NOT read off the payload: the one-shot order endpoints
     * never send that field, so inferring it would silently persist every lumpsum order as a plan.
     */
    upsert_from_fp = async (
        user_id: string,
        plan_type: MfPlanType,
        plan: any,
        systematic: boolean,
        cancellation_code?: string,
        generate_first_installment_now?: boolean,
    ) => {
        const state = to_mf_transaction_state(plan?.state);
        logger.debug("Persisting mf transaction plan", { user_id, plan_type, systematic, fp_id: plan?.id, state });

        // Resolve the catalogue FK from the ISIN FP echoes back. Doing it here rather than in each
        // controller means every call site gets it, including flows not built yet. A miss is logged
        // but not thrown - FP has already accepted the order, so refusing to record it would lose
        // the transaction entirely over a catalogue gap.
        const product = await db.mfProduct.findUnique({ where: { isin: plan.scheme }, select: { id: true } });
        if (!product) {
            logger.warn("No MfProduct for this ISIN - transaction stored without a catalogue link", {
                isin: plan.scheme, fp_id: plan.id,
            });
        }

        const explicit_first_installment =
            generate_first_installment_now !== undefined
                ? generate_first_installment_now   // 1. Caller explicitly passed true/false (e.g. create_purchase_plan)
                : plan.generate_first_installment_now !== undefined
                    ? Boolean(plan.generate_first_installment_now) // 2. FP payload included it (currently FP omits it)
                    : SIF_ISIN_SET.has(plan.scheme) // 3. SIF fund -> always false
                        ? false
                        : undefined; // 4. Unknown -> keep nullable so frontend can prompt (e.g. for fresh lumpsum purchases)

        const base_data = {
            user_id,
            plan_type,
            fp_id: plan.id,
            fp_old_id: plan.old_id ?? null,
            mf_product_id: product?.id ?? null,
            mf_investment_account: plan.mf_investment_account,
            scheme: plan.scheme,
            switch_to_scheme: plan.switch_in_scheme ?? plan.switch_to_scheme ?? null,
            folio_number: plan.folio_number ?? null,
            amount: plan.amount ?? null,
            units: plan.units ?? null,
            systematic,
            frequency: plan.frequency ?? null,
            installment_day: plan.installment_day ?? null,
            scheduled_on: plan.scheduled_on ? new Date(plan.scheduled_on) : null,

            number_of_installments: plan.number_of_installments ?? null,
            remaining_installments: plan.remaining_installments ?? null,
            requested_activation_date: plan.requested_activation_date ? new Date(plan.requested_activation_date) : null,
            start_date: plan.start_date ? new Date(plan.start_date) : null,
            end_date: plan.end_date ? new Date(plan.end_date) : null,
            next_installment_date: plan.next_installment_date ? new Date(plan.next_installment_date) : null,
            previous_installment_date: plan.previous_installment_date ? new Date(plan.previous_installment_date) : null,

            state,
            auto_generate_installments: plan.auto_generate_installments ?? true,

            payment_method: plan.payment_method ?? null,
            payment_source: plan.payment_source ?? null,
            purpose: plan.purpose ?? null,

            source_ref_id: plan.source_ref_id ?? null,
            partner: plan.partner ?? null,
            gateway: plan.gateway ?? "ondc",
            euin: plan.euin ?? null,
            user_ip: plan.user_ip ?? null,
            server_ip: plan.server_ip ?? null,
            initiated_by: plan.initiated_by ?? null,
            initiated_via: plan.initiated_via ?? null,

            consent_email: plan.consent?.email ?? null,
            consent_isd_code: plan.consent?.isd_code ?? null,
            consent_mobile: plan.consent?.mobile ?? null,

            // Settlement / allotment - null until the RTA processes the order
            traded_on: plan.traded_on ? new Date(plan.traded_on) : null,
            submitted_at: plan.submitted_at ? new Date(plan.submitted_at) : null,
            succeeded_at: plan.succeeded_at ? new Date(plan.succeeded_at) : null,
            allotted_units: plan.allotted_units ?? null,
            allotted_nav_date: plan.allotted_nav_date ? new Date(plan.allotted_nav_date) : null,
            purchased_amount: plan.purchased_amount ?? null,
            purchased_price: plan.purchased_price ?? null,

            fp_created_at: plan.created_at ? new Date(plan.created_at) : null,
            activated_at: plan.activated_at ? new Date(plan.activated_at) : null,
            cancelled_at: plan.cancelled_at ? new Date(plan.cancelled_at) : null,
            cancellation_scheduled_on: plan.cancellation_scheduled_on ? new Date(plan.cancellation_scheduled_on) : null,
            cancellation_code: cancellation_code ?? plan.cancellation_code ?? null,
            auto_cancelled: plan.auto_cancelled ?? null,
            failed_at: plan.failed_at ? new Date(plan.failed_at) : null,
            completed_at: plan.completed_at ? new Date(plan.completed_at) : null,
            reason: plan.reason ?? null,

            raw_response: plan,
        };

        return await db.mfTransactionPlan.upsert({
            where: { fp_id: plan.id },
            create: {
                ...base_data,
                ...(plan.created_at ? { createdAt: new Date(plan.created_at) } : {}),
                generate_first_installment_now: explicit_first_installment ?? (plan_type === "PURCHASE" && systematic),
            },
            update: {
                ...base_data,
                // FP's PATCH/GET plan payloads omit generate_first_installment_now, so avoid
                // overwriting the creation-time flag unless explicitly resolved above.
                ...(explicit_first_installment !== undefined
                    ? { generate_first_installment_now: explicit_first_installment }
                    : {}),
            },
        });
    }

    /**
     * Enriches systematic purchase plans (mfpp_*) with settled units, purchased amount, and folio
     * from their child installment orders (mfp_*) when `units` is null on the parent plan row.
     */
    enrich_purchase_plans_with_installments = async <T extends Record<string, any>>(
        user_id: string,
        plans: T[]
    ): Promise<T[]> => {
        if (plans.length === 0) return plans;

        const needs_enrichment = plans.some(
            (p) => p.units == null || p.allotted_units == null || !p.folio_number || p.purchased_amount == null
        );
        if (!needs_enrichment) return plans;

        const plan_fp_ids = new Set(plans.map((p) => p.fp_id).filter(Boolean));
        const schemes = Array.from(new Set(plans.map((p) => p.scheme).filter(Boolean)));
        if (plan_fp_ids.size === 0 || schemes.length === 0) return plans;

        const child_orders = await db.mfTransactionPlan.findMany({
            where: {
                user_id,
                plan_type: "PURCHASE",
                systematic: false,
                scheme: { in: schemes },
            },
            select: {
                state: true,
                folio_number: true,
                allotted_units: true,
                purchased_amount: true,
                raw_response: true,
            },
            orderBy: { createdAt: "desc" },
        });

        const agg_by_plan = new Map<string, {
            total_units: number;
            has_settled_units: boolean;
            total_purchased_amount: number;
            has_purchased_amount: boolean;
            folio_number: string | null;
        }>();

        for (const child of child_orders) {
            const raw = child.raw_response as Record<string, any> | null;
            const parent_fp_id = raw?.plan || raw?.mf_purchase_plan;
            if (typeof parent_fp_id !== "string" || !plan_fp_ids.has(parent_fp_id)) continue;

            let agg = agg_by_plan.get(parent_fp_id);
            if (!agg) {
                agg = {
                    total_units: 0,
                    has_settled_units: false,
                    total_purchased_amount: 0,
                    has_purchased_amount: false,
                    folio_number: null,
                };
                agg_by_plan.set(parent_fp_id, agg);
            }

            if (!agg.folio_number && child.folio_number) {
                agg.folio_number = child.folio_number;
            }

            if (child.state === MfTransactionState.SUCCESSFUL) {
                if (child.allotted_units != null) {
                    agg.total_units += Number(child.allotted_units);
                    agg.has_settled_units = true;
                }
                if (child.purchased_amount != null) {
                    agg.total_purchased_amount += Number(child.purchased_amount);
                    agg.has_purchased_amount = true;
                }
            }
        }

        return plans.map((plan) => {
            if (plan.units != null) return plan;

            const agg = agg_by_plan.get(plan.fp_id);
            if (!agg) return plan;

            const units_str = agg.has_settled_units
                ? String(Number(agg.total_units.toFixed(4)))
                : null;
            const purchased_amount_str = agg.has_purchased_amount
                ? String(Number(agg.total_purchased_amount.toFixed(2)))
                : null;

            return {
                ...plan,
                units: units_str,
                allotted_units: plan.allotted_units ?? units_str,
                purchased_amount: plan.purchased_amount ?? purchased_amount_str,
                folio_number: plan.folio_number ?? agg.folio_number ?? null,
            };
        });
    };

    /** Records that our own OTP gate was passed and consent was sent to FP - not the OTP value itself. */
    mark_consent_given = async (id: string) => {
        return await db.mfTransactionPlan.update({ where: { id }, data: { consent_given_at: new Date() } });
    }

    sync_purchase_from_webhook = async (purchase: any) => {
        const fp_id = purchase?.id;

        if (!fp_id) {
            throw new AppError(
                "MF purchase webhook is missing purchase id",
                400,
                "MF_PURCHASE_WEBHOOK_ID_MISSING",
            );
        }

        const existing = await db.mfTransactionPlan.findUnique({
            where: { fp_id },
            select: {
                user_id: true,
                plan_type: true,
                systematic: true,
            },
        });

        if (!existing) {
            // Check if this purchase is an installment generated for a purchase plan
            const plan_fp_id = purchase?.plan || purchase?.mf_purchase_plan;
            if (plan_fp_id) {
                const parent_plan = await db.mfTransactionPlan.findUnique({
                    where: { fp_id: plan_fp_id },
                    select: { user_id: true },
                });
                if (parent_plan) {
                    logger.info("MF purchase webhook matched parent purchase plan", {
                        fp_id,
                        plan_fp_id,
                        user_id: parent_plan.user_id,
                    });
                    return await this.upsert_from_fp(
                        parent_plan.user_id,
                        "PURCHASE",
                        purchase,
                        false,
                    );
                }
            }

            logger.warn("MF purchase webhook received for unknown FP id", {
                fp_id,
            });

            throw new AppError(
                "MF transaction not found for webhook purchase",
                404,
                "MF_PURCHASE_WEBHOOK_TRANSACTION_NOT_FOUND",
            );
        }

        if (existing.plan_type !== "PURCHASE") {
            logger.error("MF purchase webhook matched non-purchase transaction", {
                fp_id,
                plan_type: existing.plan_type,
            });

            throw new AppError(
                "Webhook purchase does not match a purchase transaction",
                409,
                "MF_PURCHASE_WEBHOOK_PLAN_TYPE_MISMATCH",
            );
        }

        return await this.upsert_from_fp(
            existing.user_id,
            "PURCHASE",
            purchase,
            existing.systematic,
        );
    };

    sync_purchase_plan_from_webhook = async (purchase_plan: any) => {
        const fp_id = purchase_plan?.id;

        if (!fp_id) {
            throw new AppError(
                "MF purchase plan webhook is missing purchase plan id",
                400,
                "MF_PURCHASE_PLAN_WEBHOOK_ID_MISSING",
            );
        }

        const existing = await db.mfTransactionPlan.findUnique({
            where: { fp_id },
            select: {
                user_id: true,
                plan_type: true,
                systematic: true,
            },
        });

        if (!existing) {
            logger.warn("MF purchase plan webhook received for unknown FP id", {
                fp_id,
            });

            throw new AppError(
                "MF transaction not found for webhook purchase plan",
                404,
                "MF_PURCHASE_PLAN_WEBHOOK_TRANSACTION_NOT_FOUND",
            );
        }

        if (existing.plan_type !== "PURCHASE") {
            logger.error(
                "MF purchase plan webhook matched non-purchase transaction",
                {
                    fp_id,
                    plan_type: existing.plan_type,
                },
            );

            throw new AppError(
                "Webhook purchase plan does not match a purchase transaction",
                409,
                "MF_PURCHASE_PLAN_WEBHOOK_PLAN_TYPE_MISMATCH",
            );
        }

        if (!existing.systematic) {
            logger.error(
                "MF purchase plan webhook matched a non-systematic transaction",
                {
                    fp_id,
                    systematic: existing.systematic,
                },
            );

            throw new AppError(
                "Webhook purchase plan does not match a SIP transaction",
                409,
                "MF_PURCHASE_PLAN_WEBHOOK_NOT_SYSTEMATIC",
            );
        }

        return await this.upsert_from_fp(
            existing.user_id,
            "PURCHASE",
            purchase_plan,
            true,
        );
    };
    /**
     * Stores the payment created against a one-shot order. Written before the order is confirmed,
     * so a retry of the confirm sequence can tell "payment already created" from "not yet" and
     * skip it rather than charging twice.
     */

    sync_switch_from_webhook = async (switch_order: any) => {
        const fp_id = switch_order?.id;

        if (!fp_id) {
            throw new AppError(
                "MF switch webhook is missing switch id",
                400,
                "MF_SWITCH_WEBHOOK_ID_MISSING",
            );
        }

        const existing = await db.mfTransactionPlan.findUnique({
            where: { fp_id },
            select: {
                user_id: true,
                plan_type: true,
                systematic: true,
            },
        });

        if (!existing) {
            logger.warn("MF switch webhook received for unknown FP id", {
                fp_id,
            });

            throw new AppError(
                "MF transaction not found for webhook switch",
                404,
                "MF_SWITCH_WEBHOOK_TRANSACTION_NOT_FOUND",
            );
        }

        if (existing.plan_type !== "SWITCH") {
            logger.error("MF switch webhook matched non-switch transaction", {
                fp_id,
                plan_type: existing.plan_type,
            });

            throw new AppError(
                "Webhook switch does not match a switch transaction",
                409,
                "MF_SWITCH_WEBHOOK_PLAN_TYPE_MISMATCH",
            );
        }

        return await this.upsert_from_fp(
            existing.user_id,
            "SWITCH",
            switch_order,
            existing.systematic,
        );
    };

    set_payment_id = async (id: string, fp_payment_id: string) => {
        return await db.mfTransactionPlan.update({ where: { id }, data: { fp_payment_id } });
    }

    set_payment_status = async (id: string, payment_status: string) => {
        return await db.mfTransactionPlan.update({ where: { id }, data: { payment_status } });
    }

    sync_redemption_from_webhook = async (redemption: any) => {
        const fp_id = redemption?.id;

        if (!fp_id) {
            throw new AppError(
                "MF redemption webhook is missing redemption id",
                400,
                "MF_REDEMPTION_WEBHOOK_ID_MISSING",
            );
        }

        const existing = await db.mfTransactionPlan.findUnique({
            where: { fp_id },
            select: {
                user_id: true,
                plan_type: true,
                systematic: true,
            },
        });

        if (!existing) {
            logger.warn("MF redemption webhook received for unknown FP id", {
                fp_id,
            });

            throw new AppError(
                "MF transaction not found for webhook redemption",
                404,
                "MF_REDEMPTION_WEBHOOK_TRANSACTION_NOT_FOUND",
            );
        }

        if (existing.plan_type !== "REDEMPTION") {
            logger.error(
                "MF redemption webhook matched non-redemption transaction",
                {
                    fp_id,
                    plan_type: existing.plan_type,
                },
            );

            throw new AppError(
                "Webhook redemption does not match a redemption transaction",
                409,
                "MF_REDEMPTION_WEBHOOK_PLAN_TYPE_MISMATCH",
            );
        }

        if (existing.systematic) {
            logger.error(
                "MF redemption webhook matched systematic redemption",
                {
                    fp_id,
                },
            );

            throw new AppError(
                "Webhook redemption is not a one-shot redemption",
                409,
                "MF_REDEMPTION_WEBHOOK_SYSTEMATIC_MISMATCH",
            );
        }

        return await this.upsert_from_fp(
            existing.user_id,
            "REDEMPTION",
            redemption,
            false,
        );
    };

    sync_redemption_plan_from_webhook = async (redemption_plan: any) => {
        const fp_id = redemption_plan?.id;

        if (!fp_id) {
            throw new AppError(
                "MF redemption plan webhook is missing redemption plan id",
                400,
                "MF_REDEMPTION_PLAN_WEBHOOK_ID_MISSING",
            );
        }

        const existing = await db.mfTransactionPlan.findUnique({
            where: { fp_id },
            select: {
                user_id: true,
                plan_type: true,
                systematic: true,
            },
        });

        if (!existing) {
            logger.warn(
                "MF redemption plan webhook received for unknown FP id",
                { fp_id },
            );

            throw new AppError(
                "MF transaction not found for webhook redemption plan",
                404,
                "MF_REDEMPTION_PLAN_WEBHOOK_TRANSACTION_NOT_FOUND",
            );
        }

        if (existing.plan_type !== "REDEMPTION") {
            logger.error(
                "MF redemption plan webhook matched non-redemption transaction",
                {
                    fp_id,
                    plan_type: existing.plan_type,
                },
            );

            throw new AppError(
                "Webhook redemption plan does not match a redemption transaction",
                409,
                "MF_REDEMPTION_PLAN_WEBHOOK_PLAN_TYPE_MISMATCH",
            );
        }

        if (!existing.systematic) {
            logger.error(
                "MF redemption plan webhook matched non-systematic transaction",
                {
                    fp_id,
                },
            );

            throw new AppError(
                "Webhook redemption plan does not match a systematic redemption plan",
                409,
                "MF_REDEMPTION_PLAN_WEBHOOK_SYSTEMATIC_MISMATCH",
            );
        }

        return await this.upsert_from_fp(
            existing.user_id,
            "REDEMPTION",
            redemption_plan,
            true,
        );
    };

    /**
     * Checks if a mandate is already linked to an existing non-terminal purchase (SIP or lumpsum).
     */
    is_mandate_already_used = async (mandate_id: string, exclude_plan_id?: string): Promise<boolean> => {
        const existing = await db.mfTransactionPlan.findFirst({
            where: {
                payment_source: mandate_id,
                plan_type: "PURCHASE",
                state: { notIn: ["CANCELLED", "REVERSED", "FAILED"] },
                ...(exclude_plan_id ? { id: { not: exclude_plan_id } } : {}),
            },
            select: { id: true },
        });
        return !!existing;
    };
}

export const mf_transaction_plan_service = new MfTransactionPlanServiceClass();

