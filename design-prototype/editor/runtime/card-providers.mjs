import { adminCardWindowOpen, cardGenerationPolicy, cardGenerationStats, cardProcessingSettings, cardWindowOpen } from "./card-generation.mjs";

// Both API and worker get the same list. Only the worker gets outbound credentials.
export function configuredCardRoutes(env, accounts) {
  const primary = env.MTS_CARD_PROVIDER || "ideogram";
  const providers = new Set([primary, ...(env.MTS_CARD_PROVIDERS || "").split(",").map(s => s.trim()).filter(Boolean)]);
  if (env.MTS_PHOTO_ENABLED === "1") providers.add("comfyui");
  const routes = new Map();
  for (const provider of providers) {
    if (!["ideogram", "codex", "comfyui"].includes(provider)) throw Error("Проверьте MTS_CARD_PROVIDER");
    if (provider === "comfyui" && env.MTS_PHOTO_ENABLED !== "1") throw Error("Укажите MTS_PHOTO_ENABLED=1 для ComfyUI");
    const policy = cardGenerationPolicy({ ...env, MTS_CARD_PROVIDER: provider }, accounts);
    routes.set(provider, {
      ...policy, provider, mode: provider === "comfyui" ? "postcard" : "clothing",
      photoOnly: provider !== "ideogram", adminEnabled: accounts && provider !== "ideogram",
    });
  }
  return { primary, routes };
}

export function cardRoute(registry, config) {
  const provider = config.cardProvider ?? registry.primary;
  // Never send an image to an alternative service after a deployment change.
  return registry.routes.get(provider) ?? { provider, enabled: false, adminEnabled: false,
    mode: provider === "comfyui" ? "postcard" : "clothing", photoOnly: true, limit: 0 };
}

export async function portraitReady(db, now = Date.now()) {
  const health = await db.get("SELECT healthy,checked_at FROM card_provider_health WHERE provider='comfyui:postcard'");
  return health?.healthy === true && Number(health.checked_at) > now - 45000;
}

export async function providerSettings(db, registry, config) {
  const route = cardRoute(registry, config);
  const paused = config.cardIntakePaused === true;
  const healthy = !registry.routes.has(route.provider) ? false :
    db.pg && route.provider === "comfyui" ? await portraitReady(db) : null;
  const online = db.pg && healthy !== false;
  return {
    ...await cardGenerationStats(db, route.limit, route.provider),
    providers: [...registry.routes.keys()], provider: route.provider, mode: route.mode, healthy,
    paused, enabled: online && route.enabled && cardWindowOpen(config) && !paused,
    adminAfterLive: config.cardAdminAfterLive === true,
    adminEnabled: online && route.adminEnabled && adminCardWindowOpen(config),
    processing: cardProcessingSettings(config.cardProcessing),
  };
}

// Reserve the acknowledgement in a short transaction. DELETE is idempotent and can
// be repeated after a crashed worker. A rollback of the result must never trigger it.
export async function acknowledgePortraits(store, provider, signal, now = Date.now()) {
  const jobs = await store.transaction(false, db => db.all(`WITH due AS (
    SELECT id FROM card_generation_jobs WHERE cleanup_at<=? AND provider='comfyui' AND state='ready'
    ORDER BY cleanup_at LIMIT 4 FOR UPDATE SKIP LOCKED
  ) UPDATE card_generation_jobs j SET cleanup_at=? FROM due WHERE j.id=due.id RETURNING j.id`,
  now, now + 60000));
  await Promise.all(jobs.map(async ({ id }) => {
    const result = await provider.acknowledge(id, signal);
    if (result.ok) {
      await store.transaction(false, db => db.run(
        "UPDATE card_generation_jobs SET cleanup_at=NULL WHERE id=? AND provider='comfyui'", id));
    } else if (result.retryAfterMs) {
      // Respect the response time even if the DELETE itself took several seconds.
      await store.transaction(false, db => db.run(
        "UPDATE card_generation_jobs SET cleanup_at=? WHERE id=? AND provider='comfyui' AND cleanup_at=?",
        Math.max(now + 60000, Date.now() + result.retryAfterMs), id, now + 60000));
    }
  }));
}

export function startPortraitMaintenance(store, provider, metrics) {
  const controller = new AbortController();
  const { signal } = controller;
  const timers = [], active = new Set();
  function every(ms, run, errorMetric) {
    let pending;
    function tick() {
      if (pending || signal.aborted) return;
      pending = run().catch(() => metrics?.inc(errorMetric)).finally(() => {
        active.delete(pending);
        pending = null;
      });
      active.add(pending);
    }
    timers.push(setInterval(tick, ms));
    tick();
  }
  every(15000, async () => {
    const healthy = await provider.health(signal).catch(() => false);
    if (signal.aborted) return;
    metrics?.set("card_comfyui_up", Number(healthy));
    await store.transaction(false, db => db.run(`INSERT INTO card_provider_health(provider,healthy,checked_at)
      VALUES ('comfyui:postcard',?,?) ON CONFLICT (provider) DO UPDATE SET healthy=excluded.healthy,checked_at=excluded.checked_at`,
    healthy, Date.now()));
  }, "card_comfyui_health_errors");
  every(2000, () => acknowledgePortraits(store, provider, signal), "card_comfyui_cleanup_errors");
  return {
    async close() {
      timers.forEach(clearInterval);
      controller.abort();
      await Promise.allSettled(active);
    },
  };
}
