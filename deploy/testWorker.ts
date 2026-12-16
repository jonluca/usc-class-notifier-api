import { Miniflare, type MiniflareFetcherBinding, type WorkerOptions } from "miniflare";

interface TestWorkerOptions {
  script: string;
  nodeCompat?: boolean;
  queryCompiler?: Uint8Array<ArrayBuffer>;
  env?: WorkerOptions["config"]["env"];
  outboundService?: MiniflareFetcherBinding["handler"];
}

/** Run an in-memory Worker with the same compatibility date as the deployment configs. */
export function createTestWorker({ script, nodeCompat, queryCompiler, env, outboundService }: TestWorkerOptions) {
  return new Miniflare({
    cf: false,
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "usc-test",
          compatibilityDate: "2026-11-01",
          compatibilityFlags: nodeCompat ? ["nodejs_compat"] : [],
          manifest: {
            mainModule: "worker.mjs",
            modules: {
              "worker.mjs": { type: "esm", contents: script },
              ...(queryCompiler && { "query-compiler.wasm": { type: "wasm", contents: queryCompiler } }),
            },
          },
          env,
        },
        dev: {
          outboundService: outboundService && { type: "fetcher", handler: outboundService },
        },
      },
    ],
  });
}
