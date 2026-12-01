import { handleCmsRequest } from "../../../../../../src/server/cms/http.js";
import { finalizeCmsUpload } from "../../../../../../src/server/cms/assets.js";
import { refreshPublicContent } from "../../../../../../src/server/content/publicRefresh.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = (request, context) => handleCmsRequest(request, context, async ({ body, client, env, signal, actor }) => {
  let registered = false;
  try {
    const result = await finalizeCmsUpload({ body, client, env, signal, actor });
    registered = true;
    return result;
  } finally {
    await refreshPublicContent(registered);
  }
}, { write: true, timeoutMs: 240000 });
