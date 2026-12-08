import { Hono } from "hono";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import type { Config } from "./config.js";
import { workosTestAuth } from "./test-workos-env.js";

const routes = vi.hoisted(() => vi.fn());
vi.mock("./security-events.js", async original => ({
  ...await original<typeof import("./security-events.js")>(),
  createSecurityEventRoutes: (...args: unknown[]) => { routes(...args); return new Hono(); },
}));
const { createApp } = await import("./app.js");

const pool = { query: () => { throw new Error("unused"); } } as unknown as pg.Pool;
const config = (resume?: boolean): Config => ({
  databaseUrl: "postgres://unused", auth: workosTestAuth(), workos: null, inviteLinkBase: "https://app.example.test/invite",
  port: 8080, isProduction: true, deploymentChannel: "production", github: null, feedback: null, cloudWorkspaces: null,
  ...(resume === undefined ? {} : { authEventsResume: resume }),
});

it.each([[undefined, false], [false, false], [true, true]] as const)(
  "offers security-resume-v1 on /v1/auth/events only with AUTH_EVENTS_RESUME (%s)", (flag, offered) => {
    routes.mockClear();
    createApp(config(flag), pool, { from: "x@example.test" } as never);
    expect(routes).toHaveBeenCalledOnce();
    expect(routes.mock.calls[0]![2]).toEqual(expect.objectContaining({ iosPushRegistration: false }));
    expect((routes.mock.calls[0]![2] as { resume?: boolean }).resume === true).toBe(offered);
  });

it.each([[undefined, false], [false, false], [true, true]] as const)(
  "offers catalog-delivery-v1 on /v1/auth/events only with AUTH_EVENTS_CATALOG_DELIVERY (%s)", (flag, offered) => {
    routes.mockClear();
    createApp({ ...config(), ...(flag === undefined ? {} : { authEventsCatalogDelivery: flag }) }, pool, { from: "x@example.test" } as never);
    expect(routes).toHaveBeenCalledOnce();
    expect((routes.mock.calls[0]![2] as { delivery?: boolean }).delivery === true).toBe(offered);
  });

it.each([[undefined, false], [false, false], [true, true]] as const)(
  "reads catalog hints with catalogScope only with AUTH_EVENTS_CATALOG_SCOPE (%s)", (flag, scoped) => {
    routes.mockClear();
    createApp({ ...config(), ...(flag === undefined ? {} : { authEventsCatalogScope: flag }) }, pool, { from: "x@example.test" } as never);
    expect((routes.mock.calls[0]![2] as { catalogScope?: boolean }).catalogScope === true).toBe(scoped);
  });
