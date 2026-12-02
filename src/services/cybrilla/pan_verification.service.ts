import axios from "axios";
import { env } from "../../lib/config-env.js";
import logger from "../../middleware/logger.js";
import AppError from "../../middleware/error.middleware.js";
import { provider_token_service } from "../tokens/provider-token.service.js";

type PreVerificationInput = {
    pan: string;
    name: string;
    date_of_birth: string; // YYYY-MM-DD
    bank_accounts?: Array<{
        account_number: string;
        ifsc_code: string;
        account_type: string;
        bank_account_proof?: string; // file_id from POST /poa/files
        verify_manually_if_required?: boolean;
    }>;
};

const format_cybrilla_account_type = (type?: string): string => {
    if (!type) return "savings";
    const lower = type.toLowerCase();
    if (lower === "nre" || lower === "nre_savings") return "nre_savings";
    if (lower === "nro" || lower === "nro_savings") return "nro_savings";
    if (lower === "current") return "current";
    return "savings";
};

// Thin Cybrilla API client - no DB writes here, that's the controller's job (calls this,
// then persists via kyc-profile / user-onboarding services). Keeps the provider seam clean
// per the Finnsys -> Cybrilla migration convention (see GUIDE.md).
class CybrillaPanVerificationServiceClass {

    private base_url: string;

    constructor() {
        this.base_url = env.CYBRILLA_API_BASE_URL;
    }

    /**
     * POST /poa/files - uploads a document (e.g. cancelled cheque, bank statement) to Cybrilla.
     * Purpose defaults to "bank account proof". Returns { id: string, created_at: string }.
     */
    upload_file = async (file_buffer: Buffer, file_name: string, mime_type: string, purpose: string = "bank account proof") => {
        const token = await provider_token_service.get_cybrilla_token();

        logger.debug("Uploading file to Cybrilla /poa/files", { file_name, mime_type, purpose });

        const form_data = new FormData();
        form_data.append("purpose", purpose);
        form_data.append("file", new Blob([new Uint8Array(file_buffer)], { type: mime_type }), file_name);

        try {
            const response = await axios.post(`${this.base_url}/poa/files`, form_data, {
                headers: {
                    Authorization: `Bearer ${token}`,
                },
            });

            logger.debug("Cybrilla file upload response ==> ", response.data);
            return response.data as { id: string; created_at: string };
        } catch (error: any) {
            logger.error("Error uploading file to Cybrilla ==> ", error?.response?.data || error.message);
            throw new AppError("Failed to upload bank account proof to provider", 502, "BANK_PROOF_UPLOAD_FAILED");
        }
    };

    /**
     * POST /poa/pre_verifications - kicks off the PAN readiness check, optionally also
     * verifying a bank account in the same call (fired again after penny drop, once we have
     * the account details - this is the SAME resource/poll endpoint, just an extended response).
     * Async: response comes back with status "accepted" and readiness.status still null.
     * Cybrilla finishes processing later (poll or webhook - TBD, not wired up yet).
     */
    create_pre_verification = async ({ pan, name, date_of_birth, bank_accounts }: PreVerificationInput) => {
        const token = await provider_token_service.get_cybrilla_token();

        const payload = {
            investor_identifier: pan,
            pan: { value: pan },
            name: { value: name },
            date_of_birth: { value: date_of_birth },
            ...(bank_accounts ? {
                bank_accounts: bank_accounts.map((b) => ({
                    value: {
                        account_number: b.account_number,
                        ifsc_code: b.ifsc_code,
                        account_type: format_cybrilla_account_type(b.account_type),
                        ...(b.bank_account_proof ? { bank_account_proof: b.bank_account_proof } : {}),
                    },
                    ...(b.verify_manually_if_required !== undefined ? { verify_manually_if_required: b.verify_manually_if_required } : {}),
                })),
            } : {}),
        };

        logger.debug("Creating Cybrilla pre-verification (PAN readiness check)", { payload });

        try {
            const response = await axios.post(`${this.base_url}/poa/pre_verifications`, payload, {
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${token}`,
                },
            });

            logger.debug("Cybrilla pre-verification response ==> ", response.data);
            return response.data;
        } catch (error: any) {
            logger.error("Error creating Cybrilla pre-verification ==> ", error?.response?.data || error.message);
            const errData = error?.response?.data;
            const errMsg =
                errData?.error?.errors?.[0]?.message ||
                errData?.error?.message ||
                errData?.message ||
                "Failed to submit PAN readiness check";
            const status = error?.response?.status && error.response.status < 500 ? error.response.status : 502;
            throw new AppError(errMsg, status, "PAN_READINESS_CHECK_FAILED", errData);
        }
    }

    /**
     * GET /poa/pre_verifications/:id - poll for the outcome of a previously created
     * pre-verification. Once `completed_at` is set, `readiness`/`name`/`pan`/`date_of_birth`/
     * `bank_accounts` sub-objects should have their `status`/`reason` fields populated.
     */
    get_pre_verification = async (pre_verification_id: string) => {
        const token = await provider_token_service.get_cybrilla_token();

        logger.debug("Fetching Cybrilla pre-verification status", { pre_verification_id });

        try {
            const response = await axios.get(`${this.base_url}/poa/pre_verifications/${pre_verification_id}`, {
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${token}`,
                },
            });

            logger.debug("Cybrilla pre-verification status response ==> ", response.data);
            return response.data;
        } catch (error: any) {
            logger.error("Error fetching Cybrilla pre-verification status ==> ", error?.response?.data || error.message);
            throw new AppError("Failed to fetch PAN readiness status", 502, "PAN_READINESS_STATUS_FETCH_FAILED");
        }
    }
}

export type PreVerificationOutcome =
    | { outcome: "IN_PROGRESS" }
    | { outcome: "PAN_FAILED"; code?: string; reason?: string }
    | { outcome: "NAME_FAILED"; code?: string; reason?: string }
    | { outcome: "DOB_FAILED"; code?: string; reason?: string }
    | { outcome: "RATE_LIMIT_EXCEEDED" }
    | { outcome: "READINESS_FAILED"; code?: string; reason?: string; requires_kyc_form: boolean }
    | { outcome: "VERIFIED" };

const KYC_FORM_REQUIRED_CODES = new Set([
    "kyc_unavailable",
    "kyc_rejected",
    "kyc_incomplete",
    "kyc_onhold",
    "kyc_legacy",
]);

/**
 * Evaluates a Cybrilla `GET /poa/pre_verifications/:id` response using a single
 * canonical priority order across PAN readiness, post-KYC approval polling, and
 * bank account verification:
 *   1. `completed_at` missing -> IN_PROGRESS
 *   2. `pan.status === "failed"` -> PAN_FAILED
 *   3. `name.status === "failed"` -> NAME_FAILED
 *   4. `date_of_birth.status === "failed"` -> DOB_FAILED
 *   5. `readiness.code === "kyc_rate_limit_exceeded"` -> RATE_LIMIT_EXCEEDED (evaluated
 *      before generic readiness failures so callers re-create the pre-verification request)
 *   6. `readiness.status === "failed"` -> READINESS_FAILED
 *   7. All four (`readiness`, `pan`, `name`, `date_of_birth`) === "verified" -> VERIFIED
 */
export function evaluate_pre_verification(pre_verification: any): PreVerificationOutcome {
    if (!pre_verification?.completed_at) {
        return { outcome: "IN_PROGRESS" };
    }

    const readiness = pre_verification?.readiness;
    const pan_obj = pre_verification?.pan;
    const name_obj = pre_verification?.name;
    const dob_obj = pre_verification?.date_of_birth;

    // 1. PAN hash check (highest priority - invalid PAN / Aadhaar unlinked)
    if (pan_obj?.status === "failed") {
        return { outcome: "PAN_FAILED", code: pan_obj?.code, reason: pan_obj?.reason };
    }

    // 2. Name hash check
    if (name_obj?.status === "failed") {
        return { outcome: "NAME_FAILED", code: name_obj?.code, reason: name_obj?.reason };
    }

    // 3. Date of birth hash check
    if (dob_obj?.status === "failed") {
        return { outcome: "DOB_FAILED", code: dob_obj?.code, reason: dob_obj?.reason };
    }

    // 4. Rate limit check (must run before generic readiness failure handling)
    if (readiness?.code === "kyc_rate_limit_exceeded") {
        return { outcome: "RATE_LIMIT_EXCEEDED" };
    }

    // 5. Remaining readiness failures (KRA status / upstream error)
    if (readiness?.status === "failed") {
        const code = readiness?.code;
        return {
            outcome: "READINESS_FAILED",
            code,
            reason: readiness?.reason,
            requires_kyc_form: KYC_FORM_REQUIRED_CODES.has(code),
        };
    }

    // 6. All four identity & KRA checks must pass
    if (
        readiness?.status === "verified" &&
        pan_obj?.status === "verified" &&
        name_obj?.status === "verified" &&
        dob_obj?.status === "verified"
    ) {
        return { outcome: "VERIFIED" };
    }

    return { outcome: "IN_PROGRESS" };
}

export const cybrilla_pan_verification_service = new CybrillaPanVerificationServiceClass();
