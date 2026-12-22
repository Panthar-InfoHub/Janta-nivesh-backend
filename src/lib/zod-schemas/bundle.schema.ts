import { z } from "zod";

export const bundle_slot_schema = z.object({
    allocation_percentage: z.number().min(0).max(100),
    default_rank: z.number().int().positive(),
    pre_selected_product_id: z.string().optional().nullable(),
});

export const bundle_category_schema = z.object({
    category_name: z.string().min(1),
    display_name: z.string().min(1),
    total_percentage: z.number().min(0).max(100),
    slots: z.array(bundle_slot_schema).min(1, "At least one slot is required in a category"),
});

export const bundle_type_schema = z.object({
    investment_type: z.enum(["DAILY_SIP", "MONTHLY_SIP", "LUMPSUM"]),
    start_amount: z.number().min(0, "Start amount must be positive"),
    categories: z.array(bundle_category_schema).min(1, "At least one category is required in a bundle type"),
});

export const create_bundle_zod_schema = z.object({
    bundle_name: z.string().min(1, "Bundle name is required"),
    bundle_description: z.string().min(1, "Bundle description is required"),
    is_published: z.boolean().optional().default(false),
    is_velvet: z.boolean().optional().default(false),
    equity_percentage: z.number().min(0).max(100).optional().default(0),
    hybrid_percentage: z.number().min(0).max(100).optional().default(0),
    commodity_percentage: z.number().min(0).max(100).optional().default(0),
    debt_percentage: z.number().min(0).max(100).optional().default(0),
    meta_data: z.record(z.string(), z.any()).optional().nullable(),
    types: z.array(bundle_type_schema).min(1, "At least one bundle type is required"),
});

export type CreateBundleInput = z.infer<typeof create_bundle_zod_schema>;

export const update_bundle_zod_schema = z.object({
    bundle_name: z.string().min(1).optional(),
    bundle_description: z.string().min(1).optional(),
    is_published: z.boolean().optional(),
    is_velvet: z.boolean().optional(),
    equity_percentage: z.number().min(0).max(100).optional(),
    hybrid_percentage: z.number().min(0).max(100).optional(),
    commodity_percentage: z.number().min(0).max(100).optional(),
    debt_percentage: z.number().min(0).max(100).optional(),
    img_url: z.string().nullable().optional(),
    hex: z.string().nullable().optional(),
    meta_data: z.record(z.string(), z.any()).optional().nullable(),
    overwrite_meta_data: z.boolean().optional().default(false),
});

export type UpdateBundleInput = z.infer<typeof update_bundle_zod_schema>;

// ─── Add Bundle to Cart ───────────────────────────────────────────────────────

export const bundle_selection_schema = z.object({
    mf_product_id: z.string(),
    allocation_percentage: z.number().min(0).max(100),
});

const selections_sum_to_100 = (selections: z.infer<typeof bundle_selection_schema>[]) => {
    const total = selections.reduce((sum, s) => sum + s.allocation_percentage, 0);
    return Math.abs(total - 100) <= 0.5;
};

export const add_bundle_sip_schema = z.object({
    type: z.literal("SIP"),
    bundle_id: z.string().min(1, "bundle_id is required"),
    amount: z.number().positive("amount must be positive"),
    sip_st_date: z.string().refine((date) => {
        const now = new Date();
        const inputDate = new Date(date);
        return inputDate.getTime() - now.getTime() >= 30 * 24 * 60 * 60 * 1000;
    }, { message: "SIP start date must be at least 30 days in the future" }),
    sip_en_date: z.string().refine((date) => {
        const inputDate = new Date(date);
        const maxDate = new Date("2099-12-31");
        return inputDate <= maxDate;
    }, { message: "SIP end date must be on or before December 31, 2099" }),
    sip_freq: z.enum(["DZ", "D", "OM", "Q", "WD", "OW", "H", "Y"]),
    sip_day: z.number(),
    selections: z.array(bundle_selection_schema).min(1, "At least one fund selection is required"),
});

export const add_bundle_lumpsum_schema = z.object({
    type: z.literal("LUMPSUM"),
    bundle_id: z.string().min(1, "bundle_id is required"),
    amount: z.number().positive("amount must be positive"),
    selections: z.array(bundle_selection_schema).min(1, "At least one fund selection is required"),
});

export const add_bundle_to_cart_schema = z.discriminatedUnion("type", [
    add_bundle_sip_schema,
    add_bundle_lumpsum_schema,
]).refine((data) => selections_sum_to_100(data.selections), {
    message: "selections' allocation_percentage must sum to 100",
    path: ["selections"],
});

export type AddBundleToCartInput = z.infer<typeof add_bundle_to_cart_schema>;
