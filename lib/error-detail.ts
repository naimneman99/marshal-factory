const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Cause = { message: string; code?: string | number };
const codeOf = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? { code } : {};
};
const causeOf = (error: unknown) => (error as { cause?: unknown } | null)?.cause;
const CAUSE_DEPTH = 5;

/**
 * An error as a log line's fields. Drizzle's "Failed query: ..." names only the query; why it failed
 * (pg's reason and code) is in `cause`, so the chain is kept, cut off at a depth a loop cannot pass.
 */
export function errorDetail(error: unknown): { error: string; code?: string | number; cause?: Cause[] } {
  const cause: Cause[] = [];
  for (let next = causeOf(error); next !== undefined && cause.length < CAUSE_DEPTH; next = causeOf(next)) {
    cause.push({ message: message(next), ...codeOf(next) });
  }
  return { error: message(error), ...codeOf(error), ...(cause.length > 0 && { cause }) };
}
