import { Router } from "express";
import { mount_routes, type RouteEntry } from "./route-registry.js";
import { v1_router } from "./v1.router.js";
import { v2_router } from "./v2.router.js";

const API_VERSION_ROUTES: readonly RouteEntry[] = [
    { path: "/v1", router: v1_router },
    { path: "/v2", router: v2_router },
];

export const api_router = mount_routes(Router(), API_VERSION_ROUTES);
