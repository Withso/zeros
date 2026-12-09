import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import type { PostgresSecurityEventBroker } from "../security-events.js";

const created = vi.hoisted(() => [] as unknown[]);
vi.mock("../security-events.js", async original => {
  const actual = await original<typeof import("../security-events.js")>();
  return { ...actual, createSecurityEventTopic: (...args: Parameters<typeof actual.createSecurityEventTopic>) => {
    created.push(args[2]); return actual.createSecurityEventTopic(...args);
  } };
});
const { accountStreamSecurityTopic } = await import("./account-stream-runtime.js");

describe("the account stream's security topic switch (AUTH_EVENTS_TOPIC)", () => {
  const broker = {} as PostgresSecurityEventBroker, pool = {} as pg.Pool;
  const config = (overrides: { topics?: boolean; stream?: boolean; topic?: boolean; push?: boolean; quiet?: boolean } = {}) => ({
    authEventsTopic: overrides.topic ?? true, authEventsPush: overrides.push ?? true, authEventsTopicQuietRenewal: overrides.quiet ?? false,
    cloudV2: { accountStream: overrides.stream ?? true, accountStreamTopics: overrides.topics ?? true, realtimeUrl: "wss://realtime.example.test/" },
  }) as unknown as Config;

  it("serves the topic only while AUTH_EVENTS_TOPIC, AUTH_EVENTS_PUSH, topics-v1 and the account stream are all on", () => {
    expect(accountStreamSecurityTopic(config(), pool, broker)).toBeDefined();
    for (const off of [{ topic: false }, { push: false }, { topics: false }, { stream: false }])
      expect(accountStreamSecurityTopic(config(off), pool, broker), JSON.stringify(off)).toBeUndefined();
    expect(accountStreamSecurityTopic(config(), pool, undefined)).toBeUndefined();
    expect(accountStreamSecurityTopic({ authEventsTopic: true, authEventsPush: true } as Config, pool, broker)).toBeUndefined();
  });

  it("carries on at a quiet token change only with AUTH_EVENTS_TOPIC_QUIET_RENEWAL", () => {
    created.length = 0;
    accountStreamSecurityTopic(config(), pool, broker);
    accountStreamSecurityTopic(config({ quiet: true }), pool, broker);
    expect(created.map(options => (options as { quietRenewal?: boolean }).quietRenewal)).toEqual([undefined, true]);
  });
});
