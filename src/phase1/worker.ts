import { createDownloadHandler, type DownloadEnv, type AccessContext } from "./download.ts";

export interface WorkerEnv extends DownloadEnv {}

export default {
  fetch(request: Request, env: WorkerEnv, context: AccessContext): Promise<Response> {
    return createDownloadHandler()(request, env, context);
  },
};
