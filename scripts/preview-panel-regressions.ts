import assert from "node:assert/strict";
import { previewEnv } from "../lib/preview-env";

const production = "postgresql://u:p@ep-prod-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
const base = {
  DATABASE_URL: production.replace("ep-prod-123", "ep-prod-123-pooler"),
  DATABASE_URL_UNPOOLED: production,
  NEON_BRANCH: "main",
  NEON_BRANCH_ID: "br-main",
  NEON_AUTH_BASE_URL: "https://ep-prod-123.neonauth.example/neondb/auth",
  NEON_AUTH_JWKS_URL: "https://ep-prod-123.neonauth.example/neondb/auth/.well-known/jwks.json",
  NEON_REALTIME_URL: "wss://ep-prod-123.rt.example/",
  NEON_REALTIME_SECRET: "main-secret",
  NEXT_PUBLIC_NEON_REALTIME_URL: "wss://ep-prod-123.rt.example/",
  FACTORY_OWNER_EMAILS: "owner@example.com,other@example.com",
  NEON_AUTH_COOKIE_SECRET: "cookie",
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: "vapid",
  PATH: "/usr/bin",
};
const preview = "postgresql://u:p@ep-preview-9.us-east-2.aws.neon.tech/neondb?sslmode=require";
const branch = {
  DATABASE_URL: preview.replace("ep-preview-9", "ep-preview-9-pooler"),
  DATABASE_URL_UNPOOLED: preview,
  NEON_BRANCH: "preview-panel-x",
  FACTORY_TEST_BRANCH_ID: "br-preview",
  FACTORY_TEST_ENDPOINT_ID: "ep-preview-9",
};
const services = {
  NEON_AUTH_BASE_URL: "https://ep-preview-9.neonauth.example/neondb/auth",
  NEON_AUTH_JWKS_URL: "https://ep-preview-9.neonauth.example/neondb/auth/.well-known/jwks.json",
  NEON_REALTIME_URL: "wss://ep-preview-9.rt.example/",
  NEON_REALTIME_SECRET: "preview-secret",
};

const env = previewEnv(base, branch, services, "preview-owner@example.com", "ws://localhost:4567/");

// Every database, auth and realtime value is the branch's, so nothing the panel does reaches main.
for (const [name, value] of Object.entries(env)) {
  if (name === "NEON_AUTH_COOKIE_SECRET" || name === "NEXT_PUBLIC_VAPID_PUBLIC_KEY" || name === "PATH") continue;
  assert.doesNotMatch(value!, /ep-prod-123|br-main|main-secret|^main$/, `${name} still names main`);
}
assert.equal(env.DATABASE_URL, branch.DATABASE_URL);
assert.equal(env.DATABASE_URL_UNPOOLED, branch.DATABASE_URL_UNPOOLED);
assert.equal(env.NEON_BRANCH, "preview-panel-x");
assert.equal(env.NEON_BRANCH_ID, "br-preview");
assert.equal(env.NEON_AUTH_BASE_URL, services.NEON_AUTH_BASE_URL);
assert.equal(env.NEON_AUTH_JWKS_URL, services.NEON_AUTH_JWKS_URL);
assert.equal(env.NEON_REALTIME_URL, services.NEON_REALTIME_URL);
assert.equal(env.NEXT_PUBLIC_NEON_REALTIME_URL, "ws://localhost:4567/");
assert.equal(env.NEON_REALTIME_SECRET, "preview-secret");
// Test mode is on, so Linear, GitHub, T3 and the deployed ingest throw instead of acting on production.
assert.equal(env.FACTORY_TEST_BRANCH_ID, "br-preview");
assert.equal(env.FACTORY_TEST_ENDPOINT_ID, "ep-preview-9");

// Only the test owner is an owner; main's owners are not.
assert.equal(env.FACTORY_OWNER_EMAILS, "preview-owner@example.com");

// What a branch does not replace is kept.
assert.equal(env.NEON_AUTH_COOKIE_SECRET, "cookie");
assert.equal(env.NEXT_PUBLIC_VAPID_PUBLIC_KEY, "vapid");
assert.equal(env.PATH, "/usr/bin");

// A "branch" on the base database's endpoint is refused: the preview never runs on it.
assert.throws(() => previewEnv(base, { ...branch, DATABASE_URL_UNPOOLED: production }, services, "x@example.com", "ws://localhost:4567/"), /shares an endpoint/);
assert.throws(() => previewEnv(base, { ...branch, DATABASE_URL: base.DATABASE_URL }, services, "x@example.com", "ws://localhost:4567/"), /shares an endpoint/);

console.log("preview-panel regressions passed");
