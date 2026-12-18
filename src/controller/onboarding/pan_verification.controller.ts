import { NextFunction, Request, Response } from "express";
import AppError from "../../middleware/error.middleware.js";
import logger from "../../middleware/logger.js";
import { pan_verification_schema } from "../../lib/zod-schemas/kyc-onboarding.schema.js";
import { cybrilla_pan_verification_service, evaluate_pre_verification } from "../../services/cybrilla/pan_verification.service.js";
import { kyc_profile_service } from "../../services/kyc/kyc-profile.service.js";
import { kyc_approval_service } from "../../services/kyc/kyc-approval.service.js";
import { user_onboarding_service } from "../../services/kyc/user.onboarding.service.js";
import { user_bank_details_service } from "../../services/user-bank-details.service.js";
import { sync_investment_account } from "../../services/kyc/investment-account-sync.service.js";
import { penny_drop_controller } from "./penny_drop.controller.js";

class PanVerificationControllerClass {

    /**
     * PAN readiness check, and the one place the user can defer the rest of onboarding.
     *
     * skip: true  -> readiness_status: SKIPPED, current_stage left at PAN_VERIFICATION so the
     *                client can resume here later. No "resume" endpoint exists - the user coming
     *                back and submitting this same endpoint with skip:false is what un-skips them,
     *                same shape as the nominee skip. Nothing is sent to Cybrilla.
     * skip: false -> the real readiness check. name/dob come from the basic-details stage that
     *                runs first, never from this request body.
     */
    verify_pan = async (req: Request, res: Response, next: NextFunction) => {
        try {
            logger.info("PAN readiness verification requested");

            const user_id = req.user?.id!;
            const input = pan_verification_schema.parse(req.body);

            if (input.skip === true) {
                logger.info("User skipped the PAN stage (deferring onboarding)", { user_id });
                await user_onboarding_service.update_stage(user_id, {
                    readiness_status: "SKIPPED",
                    has_navigated_home: true,
                });

                res.status(200).json({
                    success: true,
                    message: "Onboarding skipped",
                    data: { onboarding: await user_onboarding_service.get_status_summary(user_id) }
                });
                return;
            }

            const { pan } = input;

            // name/dob now come from the basic-details stage that runs first, not this request body.
            const kyc_profile = await kyc_profile_service.get_by_user_id(user_id);
            if (!kyc_profile?.full_name || !kyc_profile?.dob) {
                throw new AppError("Complete basic details first", 400, "BASIC_DETAILS_REQUIRED");
            }
            const name = kyc_profile.full_name;
            const date_of_birth = kyc_profile.dob;

            await user_onboarding_service.update_stage(user_id, { readiness_status: "IN_PROGRESS" });

            const pre_verification = await cybrilla_pan_verification_service.create_pre_verification({
                pan,
                name,
                date_of_birth
            });

            if (!pre_verification?.id) {
                logger.error("Cybrilla pre-verification response missing id ==> ", pre_verification);
                throw new AppError("PAN readiness check failed to initiate", 502, "PAN_READINESS_CHECK_FAILED");
            }

            logger.info(`Per verification request submitted to cybrilla...`)

            await kyc_profile_service.upsert_pre_verification(user_id, {
                pan,
                full_name: name,
                dob: date_of_birth,
                pre_verification_response: pre_verification
            });

            // Cybrilla processes this async - "accepted" now, readiness.status fills in later
            // (poll/webhook - not wired up yet). Stage stays IN_PROGRESS until that lands.
            const onboarding = await user_onboarding_service.get_status_summary(user_id);

            res.status(202).json({
                success: true,
                message: "PAN readiness check submitted",
                data: {
                    pre_verification_id: pre_verification.id,
                    status: pre_verification.status,
                    onboarding
                }
            });
            return;
        } catch (error) {
            logger.error("Error in verify_pan controller:", error);
            next(error);
            return;
        }
    }

    check_pan_verification_status = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user_id = req.user?.id!;

            logger.info("Polling PAN readiness verification status", { user_id });

            const kyc_profile = await kyc_profile_service.get_by_user_id(user_id);
            if (!kyc_profile?.cybrilla_pre_verification_id) {
                logger.warn(`No PAN readiness check found for user ${user_id} - submit one first`)
                throw new AppError("No PAN readiness check found - submit one first", 404, "PRE_VERIFICATION_NOT_FOUND");
            }

            const pre_verification = await cybrilla_pan_verification_service.get_pre_verification(
                kyc_profile.cybrilla_pre_verification_id
            );

            await kyc_profile_service.update_pre_verification_status(user_id, pre_verification);

            const evaluation = evaluate_pre_verification(pre_verification);

            if (evaluation.outcome === "IN_PROGRESS") {
                logger.warn(`PAN readiness check of user ${user_id} is not completed yet, Kindly refetch again after sometime `)
                throw new AppError(`PAN readiness check is not completed yet, Kindly refetch again after some time`, 400, `PAN_READINESS_CHECK_IN_PROGRESS`)
            }

            const is_processing_complete = !!pre_verification?.completed_at;

            switch (evaluation.outcome) {
                case "PAN_FAILED": {
                    const { code, reason } = evaluation;
                    logger.error("PAN verification failed", { code, reason });
                    await user_onboarding_service.update_stage(user_id, {
                        readiness_status: "FAILED",
                        current_stage: "PAN_VERIFICATION",
                    });

                    switch (code) {
                        case "invalid":
                            throw new AppError("PAN number is invalid or non-existent", 400, "PAN_INVALID");
                        case "aadhaar_not_linked":
                            throw new AppError("Aadhaar is not linked with PAN record. Please seed Aadhaar with PAN.", 400, "PAN_AADHAAR_NOT_LINKED");
                        case "upstream_error":
                            throw new AppError("Upstream error contacting IT department for PAN verification.", 502, "PAN_UPSTREAM_ERROR");
                        default:
                            throw new AppError(`PAN verification failed: ${reason || code || "Unknown error"}`, 400, "PAN_VERIFICATION_FAILED");
                    }
                }

                case "NAME_FAILED": {
                    const { code, reason } = evaluation;
                    logger.error("Name verification failed", { code, reason });
                    await user_onboarding_service.update_stage(user_id, {
                        readiness_status: "FAILED",
                        ...(code === "mismatch"
                            ? { basic_details_status: "PENDING", current_stage: "BASIC_DETAILS" }
                            : { current_stage: "PAN_VERIFICATION" }),
                    });

                    switch (code) {
                        case "mismatch":
                            throw new AppError("Name does not match with the PAN records at IT department", 400, "NAME_MISMATCH");
                        case "upstream_error":
                            throw new AppError("Upstream error contacting IT department for Name verification", 502, "NAME_UPSTREAM_ERROR");
                        default:
                            throw new AppError(`Name verification failed: ${reason || code || "Unknown error"}`, 400, "NAME_VERIFICATION_FAILED");
                    }
                }

                case "DOB_FAILED": {
                    const { code, reason } = evaluation;
                    logger.error("Date of birth verification failed", { code, reason });
                    await user_onboarding_service.update_stage(user_id, {
                        readiness_status: "FAILED",
                        ...(code === "mismatch"
                            ? { basic_details_status: "PENDING", current_stage: "BASIC_DETAILS" }
                            : { current_stage: "PAN_VERIFICATION" }),
                    });

                    switch (code) {
                        case "mismatch":
                            throw new AppError("Date of birth does not match with the PAN records at IT department", 400, "DOB_MISMATCH");
                        case "upstream_error":
                            throw new AppError("Upstream error contacting IT department for Date of Birth verification", 502, "DOB_UPSTREAM_ERROR");
                        default:
                            throw new AppError(`Date of Birth verification failed: ${reason || code || "Unknown error"}`, 400, "DOB_VERIFICATION_FAILED");
                    }
                }

                // Cybrilla rate-limit recovery: keep readiness IN_PROGRESS and submit a fresh request
                case "RATE_LIMIT_EXCEEDED": {
                    if (!kyc_profile.pan || !kyc_profile.full_name || !kyc_profile.dob) {
                        throw new AppError("Complete basic details first", 400, "BASIC_DETAILS_REQUIRED");
                    }

                    logger.warn("PAN readiness hit rate limit; creating new pre-verification request", { user_id });

                    await user_onboarding_service.update_stage(user_id, { readiness_status: "IN_PROGRESS" });

                    const new_pre_verification = await cybrilla_pan_verification_service.create_pre_verification({
                        pan: kyc_profile.pan,
                        name: kyc_profile.full_name,
                        date_of_birth: kyc_profile.dob,
                    });

                    if (!new_pre_verification?.id) {
                        logger.error("Cybrilla re-submitted pre-verification response missing id ==> ", new_pre_verification);
                        throw new AppError("PAN readiness check failed to initiate", 502, "PAN_READINESS_CHECK_FAILED");
                    }

                    await kyc_profile_service.upsert_pre_verification(user_id, {
                        pan: kyc_profile.pan,
                        full_name: kyc_profile.full_name,
                        dob: kyc_profile.dob,
                        pre_verification_response: new_pre_verification,
                    });

                    const onboarding = await user_onboarding_service.get_status_summary(user_id);

                    res.status(200).json({
                        success: true,
                        message: "PAN readiness check re-initiated",
                        data: {
                            pre_verification_id: new_pre_verification.id,
                            status: new_pre_verification.status,
                            is_processing_complete: false,
                            readiness: new_pre_verification.readiness ?? null,
                            bank_accounts: new_pre_verification.bank_accounts ?? null,
                            onboarding,
                        },
                    });
                    return;
                }

                case "READINESS_FAILED": {
                    const { code, reason, requires_kyc_form } = evaluation;
                    logger.error("Readiness check failed", { code, reason });
                    await user_onboarding_service.update_stage(user_id, {
                        readiness_status: "FAILED",
                        current_stage: requires_kyc_form ? "KYC_VERIFICATION" : "PAN_VERIFICATION",
                    });

                    switch (code) {
                        case "kyc_unavailable":
                        case "kyc_rejected":
                            throw new AppError("KYC unavailable or rejected. Submit a new KYC form via KYC Forms API.", 400, "READINESS_KYC_NEW_REQUIRED");
                        case "kyc_incomplete":
                        case "kyc_onhold":
                        case "kyc_legacy":
                            throw new AppError("KYC incomplete, on hold, or legacy. Modify KYC record via KYC Forms API.", 400, "READINESS_KYC_MODIFY_REQUIRED");
                        case "kyc_underprocess":
                            throw new AppError("KYC is under process at KRA. Please wait for status update.", 400, "READINESS_KYC_UNDER_PROCESS");
                        case "kyc_deactivated":
                            throw new AppError("KYC deactivated. Investments cannot be accepted for this investor.", 400, "READINESS_KYC_DEACTIVATED");
                        case "upstream_error":
                            throw new AppError("Upstream error during readiness check. Please retry after some time.", 502, "READINESS_UPSTREAM_ERROR");
                        default:
                            throw new AppError(`Readiness check failed: ${reason || code || "Unknown error"}`, 400, "READINESS_FAILED");
                    }
                }

                case "VERIFIED": {
                    // Advance readiness_status and current_stage only the FIRST time (this endpoint
                    // is also polled after penny drop when the user is already past PAN_VERIFICATION).
                    logger.info("PAN readiness and hashes verified successfully", { user_id });

                    const onboarding_before = await user_onboarding_service.get_or_create(user_id);
                    await user_onboarding_service.update_stage(user_id, {
                        readiness_status: "VERIFIED",
                        kyc_status: "VERIFIED",
                        ...(onboarding_before.current_stage === "PAN_VERIFICATION" ? { current_stage: "EMAIL_VERIFICATION" } : {}),
                    });

                    if (
                        onboarding_before.current_stage === "KYC_VERIFICATION" ||
                        kyc_profile.kyc_poll_status === "PENDING"
                    ) {
                        await kyc_approval_service.complete_kyc_approval(user_id);
                    }
                    break;
                }
            }

            // Bank account verification (only present once penny drop has fired a second
            // pre_verification with bank_accounts attached) - sync UserBankDetails & evaluate outcome
            const bank_accounts = pre_verification?.bank_accounts;
            if (Array.isArray(bank_accounts) && bank_accounts.length > 0) {
                const primary_bank = await user_bank_details_service.get_primary(user_id);
                if (primary_bank) {
                    await penny_drop_controller.handle_bank_verification_result(
                        user_id,
                        primary_bank.id,
                        bank_accounts[0],
                        kyc_profile
                    );
                }
            }

            // Sync investment account if investor profile is already created, and recompute onboarding completion
            await sync_investment_account(user_id);
            await user_onboarding_service.recompute_completion(user_id);

            const onboarding = await user_onboarding_service.get_status_summary(user_id);

            res.status(200).json({
                success: true,
                message: "PAN readiness status fetched",
                data: {
                    pre_verification_id: pre_verification?.id,
                    status: pre_verification?.status,
                    is_processing_complete,
                    readiness: pre_verification?.readiness,
                    bank_accounts: pre_verification?.bank_accounts ?? null,
                    onboarding
                }
            });
            return;
        } catch (error) {
            logger.error("Error in check_pan_verification_status controller:", error);
            next(error);
            return;
        }
    }
}

export const pan_verification_controller = new PanVerificationControllerClass();
