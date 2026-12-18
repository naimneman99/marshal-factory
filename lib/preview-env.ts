import { z } from "zod";
import type { NeonBranch } from "./neon-branch";
import { endpointOf } from "./test-mode";

/** What `neon env pull` reports for the branch's own Neon Auth and Realtime. */
export const branchServices = z.object({
  NEON_AUTH_BASE_URL: z.url(),
  NEON_AUTH_JWKS_URL: z.url(),
  NEON_REALTIME_URL: z.url(),
  NEON_REALTIME_SECRET: z.string().min(1),
});

export type BranchServices = z.infer<typeof branchServices>;

/**
 * The env `next dev` runs with on a preview branch: the live checkout's values for everything a
 * branch does not replace, and the branch's own database, auth and realtime for everything it does,
 * so nothing reaches main's users or database. Only the test owner is an owner. The browser's
 * realtime socket goes to `browserRealtime`, which relays to the branch's realtime host.
 */
export function previewEnv(base: Record<string, string | undefined>, branch: NeonBranch["env"], services: BranchServices, owner: string, browserRealtime: string): Record<string, string | undefined> {
  const production = ["DATABASE_URL", "DATABASE_URL_UNPOOLED"].flatMap((name) => (base[name] ? [endpointOf(base[name])] : []));
  if (production.includes(endpointOf(branch.DATABASE_URL)) || production.includes(endpointOf(branch.DATABASE_URL_UNPOOLED))) {
    throw new Error("the preview branch shares an endpoint with the base database");
  }
  return {
    ...base,
    ...branch,
    ...services,
    NEON_BRANCH_ID: branch.FACTORY_TEST_BRANCH_ID,
    NEXT_PUBLIC_NEON_REALTIME_URL: browserRealtime,
    FACTORY_OWNER_EMAILS: owner,
  };
}
