import { repoPushDetailSchema } from "../../lib/webhooks";
import { defineIntent } from "../intents";
import { onboardRepo, repoPushed, requestRebuild } from "../onboarding";
import type { Plugin } from "../plugin";

// Onboarding a repository and keeping its warm image fresh: the Repositories page records the
// first two with the repo as detail, and a push to a default branch records repo_push.

export const repoIntents = {
  name: "repos",
  intents: [
    defineIntent({
      kind: "onboard_repo",
      handle: async (intent) => ({ onboarding: await onboardRepo(intent.detail!) }),
    }),
    defineIntent({
      kind: "rebuild_repo_image",
      handle: async (intent) => ({ rebuild: await requestRebuild(intent.detail!, "the owner asked for a rebuild") }),
    }),
    defineIntent({
      kind: "repo_push",
      detail: repoPushDetailSchema,
      handle: async (intent) => ({ push: await repoPushed(intent.detail) }),
    }),
  ],
} satisfies Plugin;
