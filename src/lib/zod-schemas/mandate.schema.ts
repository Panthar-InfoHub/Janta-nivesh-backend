import { z } from "zod";

// provider_name is NOT client-controlled - always "CYBRILLAPOA" (ondc gateway requires CYBRILLAPOA).
// mandate_type supports "UPI" (default, max ₹1,00,000) and "E_MANDATE" (eNACH, max ₹1,00,00,000).
// bank_account_id isn't client-controlled either - pulled from the user's primary bank record
// (UserBankDetails.fp_bank_account_old_id), registered with FP during the Profile stage.
export const create_mandate_schema = z.union([
    z.object({
        skip: z.literal(true),
    }),
    z.object({
        skip: z.literal(false).optional().default(false),
        mandate_type: z.enum(["UPI", "E_MANDATE"]).optional().default("UPI"),
        mandate_limit: z.number().int().positive(),
        valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "valid_from must be YYYY-MM-DD").optional(),
        valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "valid_to must be YYYY-MM-DD").optional(),
        payment_postback_url: z.string().url().optional(), // where the app redirects after bank-side auth
    }).superRefine((data, ctx) => {
        if (data.mandate_type === "UPI" && data.mandate_limit > 100_000) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["mandate_limit"],
                message: "UPI mandate limit cannot exceed ₹1,00,000",
            });
        }
        if (data.mandate_type === "E_MANDATE" && data.mandate_limit > 10_000_000) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["mandate_limit"],
                message: "eNACH mandate limit cannot exceed ₹1,00,00,000",
            });
        }
    }),
]);

export type CreateMandateInput = z.infer<typeof create_mandate_schema>;
