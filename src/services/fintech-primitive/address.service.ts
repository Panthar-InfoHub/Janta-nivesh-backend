import axios from "axios";
import { env } from "../../lib/config-env.js";
import logger from "../../middleware/logger.js";
import AppError from "../../middleware/error.middleware.js";
import { provider_token_service } from "../tokens/provider-token.service.js";

const FP_ADDRESS_LINE_MAX_LENGTH = 120;

/**
 * Splits a single-string KYC/Aadhaar address into FP's line1/line2/line3 fields (each <= 120 chars),
 * breaking on comma/whitespace boundaries so folio_defaults.communication_address passes FP validation.
 */
export function split_address_lines(
    raw_address: string,
    max_len: number = FP_ADDRESS_LINE_MAX_LENGTH
): { line1: string; line2?: string; line3?: string } {
    const normalized = raw_address.replace(/\s+/g, " ").trim();
    if (normalized.length <= max_len) {
        return { line1: normalized };
    }

    const lines: string[] = [];
    let remaining = normalized;

    for (let i = 0; i < 2 && remaining.length > max_len; i++) {
        const slice = remaining.slice(0, max_len + 1);
        let split_idx = slice.lastIndexOf(", ");
        if (split_idx > 0) {
            lines.push(remaining.slice(0, split_idx).trim());
            remaining = remaining.slice(split_idx + 2).trim();
            continue;
        }
        split_idx = slice.lastIndexOf(" ");
        if (split_idx > 0) {
            lines.push(remaining.slice(0, split_idx).trim());
            remaining = remaining.slice(split_idx + 1).trim();
            continue;
        }
        lines.push(remaining.slice(0, max_len));
        remaining = remaining.slice(max_len).trim();
    }

    if (remaining.length > 0) {
        lines.push(remaining.slice(0, max_len).trim());
    }

    return {
        line1: lines[0],
        ...(lines[1] ? { line2: lines[1] } : {}),
        ...(lines[2] ? { line3: lines[2] } : {}),
    };
}

type CreateAddressInput = {
    line1: string;
    line2?: string;
    line3?: string;
    city?: string;
    state?: string;
    postal_code: string;
    country: string;
    nature?: "residential" | "business_location";
};

// Thin FP client. All fields except `nature` are immutable once set on FP's side (per docs).
class FintechPrimitiveAddressServiceClass {

    private base_url: string;

    constructor() {
        this.base_url = env.FINTECH_PRIMITIVE_API_BASE_URL;
    }

    private async auth_headers(extra: Record<string, string> = {}) {
        const token = await provider_token_service.get_fintech_primitive_token();
        return {
            Authorization: `Bearer ${token}`,
            "x-tenant-id": env.FINTECH_PRIMITIVE_TENANT_ID,
            ...extra,
        };
    }

    /** POST /v2/addresses */
    create_address = async (profile_id: string, input: CreateAddressInput) => {
        const payload = { profile: profile_id, ...input };

        logger.debug("Creating FP address", { profile_id });

        try {
            const response = await axios.post(`${this.base_url}/v2/addresses`, payload, {
                headers: await this.auth_headers({ "Content-Type": "application/json" }),
            });

            logger.debug("FP address create response ==> ", response.data);
            return response.data;
        } catch (error: any) {
            logger.error("Error creating FP address ==> ", error?.response?.data || error.message);
            throw new AppError("Failed to register address", 502, "FP_ADDRESS_CREATE_FAILED");
        }
    }
}

export const fintech_primitive_address_service = new FintechPrimitiveAddressServiceClass();
