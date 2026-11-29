import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { personalWorkerConfig } from "./workers/personal/config.ts";

export default defineConfig({
  plugins: [
    cloudflare({
      config: (resolved) => ({
        ...resolved,
        worker: {
          ...resolved.worker,
          name: personalWorkerConfig.name,
          entrypoint: personalWorkerConfig.entrypoint,
          compatibilityDate: personalWorkerConfig.compatibilityDate,
        },
      }),
    }),
  ],
});
