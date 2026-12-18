import { recentIntentsQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(recentIntentsQuery());
}
