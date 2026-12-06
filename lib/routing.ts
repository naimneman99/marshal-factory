import { z } from "zod";
import { effortSchema } from "./harness";

// Which model and effort a factory run's subagents use, per role. The factory decides it in
// Settings and names it in the launch message, so no machine's pstack-models.md does.

export const ROLES = ["implementer", "reviewer", "helper"] as const;
export type Role = (typeof ROLES)[number];

/** The model aliases the Agent tool takes: always a named model, never left to the parent. */
export const ROUTE_MODELS = ["opus", "sonnet", "haiku", "fable"] as const;
export const routeModelSchema = z.enum(ROUTE_MODELS);
export type RouteModel = z.infer<typeof routeModelSchema>;

export const routeSchema = z.object({ model: routeModelSchema, effort: effortSchema });
export type Route = z.infer<typeof routeSchema>;
export type Routing = Record<Role, Route>;

/** Each role's name in the panel, what its subagents do, and the route it has until Settings change it. */
export const ROLE_TABLE: Record<Role, { label: string; purpose: string; route: Route }> = {
  implementer: { label: "Implementer", purpose: "writes the code", route: { model: "opus", effort: "high" } },
  reviewer: { label: "Reviewer", purpose: "reviews and judges diffs, plans", route: { model: "opus", effort: "medium" } },
  helper: { label: "Helper", purpose: "mechanical work such as screenshots or a rerun of checks", route: { model: "sonnet", effort: "medium" } },
};

export const DEFAULT_ROUTING: Routing = {
  implementer: ROLE_TABLE.implementer.route,
  reviewer: ROLE_TABLE.reviewer.route,
  helper: ROLE_TABLE.helper.route,
};

export const routingSchema = z.object({ implementer: routeSchema, reviewer: routeSchema, helper: routeSchema });

/** A stored routing, each role that is missing or invalid at its default, so old rows and nulls parse. */
export function parseRouting(value: unknown): Routing {
  const stored = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const route = (role: Role) => routeSchema.safeParse(stored[role]).data ?? DEFAULT_ROUTING[role];
  return { implementer: route("implementer"), reviewer: route("reviewer"), helper: route("helper") };
}

/** The launch message's `## Model routing` section. */
export const routingSection = (routing: Routing) =>
  [
    "## Model routing",
    "",
    "Each subagent runs on its role's model and effort:",
    "",
    ...ROLES.map((role) => `- ${role} (${ROLE_TABLE[role].purpose}): \`${routing[role].model}\` at \`${routing[role].effort}\` effort`),
    "",
    "These win over any line in `pstack-models.md` and over skill defaults. Pass the role's model and effort as `model` and `effort` on every Agent call. Start each Agent `description` with the role name and a colon, as in `implementer: add role routing`, so the factory can group spend by role.",
  ].join("\n");

const ROLE_PREFIX = new RegExp(`^\\s*(${ROLES.join("|")})\\s*:`, "i");

/** The role an Agent description names in its prefix, as the routing section asks; null without one. */
export function roleOf(description: string | null | undefined): Role | null {
  const match = description?.match(ROLE_PREFIX);
  return match ? (match[1]!.toLowerCase() as Role) : null;
}
