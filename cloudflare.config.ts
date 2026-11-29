import { bindings, defineConfig } from "cf/config";
import { personalWorkerConfig } from "./workers/personal/config.ts";

export default defineConfig({
  worker: {
    ...personalWorkerConfig,
    env: {
      ACCESS_ISSUER: bindings.secret(),
      ACCESS_AUDIENCE: bindings.secret(),
      OWNER_IDENTITY: bindings.secret(),
      NEON_FUNCTION_ORIGIN: bindings.secret(),
      NEON_SERVICE_TOKEN: bindings.secret(),
    },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
  },
});
