import { backlogQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(backlogQuery());
}
