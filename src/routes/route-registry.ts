import { Router } from "express";

export type RouteEntry = {
    path: string;
    router: Router;
};

/**
 * Mounts a declarative list of `{ path, router }` entries onto a parent Express
 * router and guards against accidental duplicate path registrations.
 */
export function mount_routes(parent: Router, routes: readonly RouteEntry[]): Router {
    const seen = new Set<string>();

    for (const { path, router } of routes) {
        if (seen.has(path)) {
            throw new Error(`Duplicate route path "${path}" registered in router`);
        }
        seen.add(path);
        parent.use(path, router);
    }

    return parent;
}
