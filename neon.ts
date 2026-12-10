import { defineConfig } from "@neon/config/v1";
import { readAppFile } from "./lib/github/app";

export default defineConfig({
  auth: true,
  // The panel's tailnet address differs per machine; the sealed query is the credential, and only the owner gets one.
  preview: { realtime: { allowedOrigins: ["*"] } },
  functions: {
    ingest: {
      name: "factory ingest",
      source: "functions/ingest/index.ts",
      env: {
        FACTORY_INGEST_SECRET: process.env.FACTORY_INGEST_SECRET!,
        LINEAR_WEBHOOK_SECRET: process.env.LINEAR_WEBHOOK_SECRET!,
        GITHUB_APP_WEBHOOK_SECRET: process.env.GITHUB_APP_WEBHOOK_SECRET || readAppFile().webhook_secret,
        // Match factory.teamKey and factory.label in the config when they differ from these.
        FACTORY_TEAM_KEY: process.env.FACTORY_TEAM_KEY ?? "FAC",
        FACTORY_LABEL: process.env.FACTORY_LABEL ?? "factory",
      },
    },
  },
});
