import { Badge } from "@/components/ui/badge";
import type { Effort } from "@/lib/harness";
import { cn } from "@/lib/utils";

const TONES: Record<string, string> = {
  opus: "text-violet border-violet/35",
  sonnet: "text-info border-info/35",
  haiku: "text-success border-success/35",
  fable: "text-warning border-warning/35",
};

/** The model, and the reasoning effort its thread started with when one was set. */
export function ModelChip({ model, effort }: { model: string | null; effort?: Effort | null }) {
  if (!model) return null;
  const family = Object.keys(TONES).find((name) => model.includes(name));
  return (
    <Badge
      variant="outline"
      className={cn("rounded-md font-normal", family && TONES[family])}
    >
      {model.replace(/^claude-/, "")}
      {effort && ` · ${effort}`}
    </Badge>
  );
}
