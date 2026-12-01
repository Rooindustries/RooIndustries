import { handleCmsRequest } from "../../../../../src/server/cms/http.js";
import { executeGlobalCmsCommand } from "../../../../../src/server/cms/publishCommand.js";
import { refreshPublicContent } from "../../../../../src/server/content/publicRefresh.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (request, context) => handleCmsRequest(request, context, async ({ request, params, body, client, env, signal, actor }) => {
  let committed = false;
  let result;
  try {
    result = await executeGlobalCmsCommand({ body, supabaseClient: client, env, actor, onCommit: () => { committed = true; } });
  } finally {
    const refresh = await refreshPublicContent(committed);
    if (result) result = { ...result, refresh };
  }
  return result;
}, { write: true });
