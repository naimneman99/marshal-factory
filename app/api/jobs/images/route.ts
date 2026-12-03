import { auth } from "@/lib/auth/server";
import { uploadJobImage } from "@/lib/new-job";
import { panelSource } from "@/lib/sources";
import { SOURCE_SHAPES } from "@/lib/sources/shapes";
import type { ImageFile } from "@/lib/sources/types";

/** A source without uploads, such as GitHub, which has no API for them, refuses each image with a reason the form shows. */
function upload(image: ImageFile) {
  const source = panelSource();
  if (!source.uploadImage) throw new Error(`${SOURCE_SHAPES[source.source].label} takes no image uploads from the panel; link the image in the description instead`);
  return source.uploadImage(image);
}

/** A route, not a server action: server actions take 1 MB bodies, and a screenshot is often more. */
export async function POST(request: Request) {
  const form = await request.formData().catch(() => null);
  const file = form?.get("image");
  const outcome = await uploadJobImage(
    { user: async () => (await auth.getSession()).data?.user, upload },
    file instanceof File ? file : null,
  );
  return Response.json(outcome, { status: outcome.ok ? 200 : outcome.status });
}
