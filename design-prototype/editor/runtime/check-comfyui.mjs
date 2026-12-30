import { createComfyProvider } from "./card-comfyui.mjs";

// Run in the worker's network namespace before enabling the provider. No jobs
// or images, no redirects and no response bodies, URLs or credentials in logs.
export async function checkComfy(env, request = fetch) {
  const start = Date.now();
  const result = { ready: false };
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return { ...result, error: "tls_disabled" };
  if (!env.MTS_PHOTO_TOKEN) return { ...result, error: "missing_token" };
  try {
    const provider = createComfyProvider({
      baseUrl: env.MTS_PHOTO_BASE_URL, token: env.MTS_PHOTO_TOKEN,
      request: async (url, options) => {
        try {
          const response = await request(url, options);
          result.status = response.status;
          return response;
        } catch (error) {
          result.error = error?.name === "TimeoutError" ? "timeout" : "connection_failed";
          throw error;
        }
      },
    });
    result.ready = await provider.health();
  } catch {
    result.error = "invalid_configuration";
  }
  return { ...result, durationMs: Date.now() - start };
}

if (import.meta.main) {
  const result = await checkComfy(process.env);
  console.log(JSON.stringify({ utc: new Date().toISOString(), ...result }));
  if (!result.ready) process.exitCode = 1;
}
