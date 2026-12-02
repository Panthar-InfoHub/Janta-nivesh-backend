import { Router } from "express";
import { mount_routes, type RouteEntry } from "../route-registry.js";
import { assets_router } from "./assets.router.js";
import { basic_details_router } from "./basic_details.router.js";
import { email_verification_router } from "./email_verification.router.js";
import { finance_router } from "./finance.router.js";
import { goals_router } from "./goals.router.js";
import { insurance_router } from "./insurance.router.js";
import { investor_profile_router } from "./investor_profile.router.js";
import { kyc_form_router } from "./kyc_form.router.js";
import { loans_router } from "./loans.router.js";
import { nominee_router } from "./nominee.router.js";
import { pan_verification_router } from "./pan_verification.router.js";
import { penny_drop_router } from "./penny_drop.router.js";
import { reverse_penny_router } from "./reverse_penny.router.js";

const ONBOARDING_ROUTES: readonly RouteEntry[] = [
    { path: "/basic-details", router: basic_details_router },
    { path: "/pan-verification", router: pan_verification_router },
    { path: "/kyc-form", router: kyc_form_router },
    { path: "/reverse-penny", router: reverse_penny_router },
    { path: "/penny-drop", router: penny_drop_router },
    { path: "/email", router: email_verification_router },
    { path: "/investor-profile", router: investor_profile_router },
    { path: "/nominee", router: nominee_router },
    { path: "/finance", router: finance_router },
    { path: "/assets", router: assets_router },
    { path: "/loans", router: loans_router },
    { path: "/insurance", router: insurance_router },
    { path: "/goals", router: goals_router },
];

export const onboarding_router = mount_routes(Router(), ONBOARDING_ROUTES);
