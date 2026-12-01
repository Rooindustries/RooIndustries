import { handleCmsRequest } from "../../../../../../src/server/cms/http.js";
import { issueCmsUpload } from "../../../../../../src/server/cms/assets.js";
import { refreshPublicContent } from "../../../../../../src/server/content/publicRefresh.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (request, context) => handleCmsRequest(request, context, async ({ body, client, env, actor }) => {
  const result = await issueCmsUpload({ body, client, env, actor });
  if (result.alreadyExists) await refreshPublicContent(true);
  return result;
}, { write: true });
