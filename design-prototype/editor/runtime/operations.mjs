const routes = new Map([
  ["/local/state", "participant_state"], ["/local/entry", "entry_submit"], ["/local/event", "participant_event"],
  ["/local/profile-city", "profile_city"], ["/local/story-like", "story_like"], ["/local/map-vote", "map_vote"],
  ["/local/map-results", "map_results"],
  ["/local/card-generation", "card_generation"], ["/local/card-delete", "card_delete"], ["/local/card-hide", "card_hide"],
  ["/admin/api/card-generation", "card_generation_stats"], ["/admin/api/card-intake", "card_intake"],
  ["/admin/api/card-processing", "card_processing"], ["/admin/api/card-provider", "card_provider"],
  ["/admin/api/card-admin-generation", "card_admin_generation"],
  ["/admin/api/card-account", "card_account"],
  ["/local/account-register", "account_register"], ["/local/account-resend", "account_resend"],
  ["/local/account-recover", "account_recover"], ["/local/mail-status", "mail_status"],
  ["/local/account-link", "account_link"], ["/local/account-complete", "account_complete"],
  ["/local/account-quick", "account_quick"], ["/local/account-reset", "account_reset"],
  ["/local/account-login", "account_login"], ["/local/account-change", "account_change"],
  ["/local/account-logout", "account_logout"], ["/admin/api/statistics", "editor_statistics"],
  ["/admin/api/daily-report", "daily_report"], ["/admin/api/users-export", "users_export"], ["/admin/api/open-final", "open_final"],
  ["/admin/api/answer-key", "answer_key"], ["/admin/api/answer-draw", "answer_draw"],
  ["/admin/api/edit", "moderation"], ["/admin/api/message", "moderator_message"], ["/admin/api/chat-mode", "chat_mode"],
  ["/admin/api/user-reset-advent", "advent_reset"], ["/admin/api/user-reset-card-limit", "card_limit_reset"], ["/admin/api/user-role", "user_role"],
  ["/admin/api/account-invite", "account_invite"],
  ["/admin/api/registration-requests", "registration_requests"], ["/admin/api/registration-history", "registration_history"],
  ["/admin/api/mail", "mail_lookup"], ["/admin/api/mail-addresses", "mail_addresses"],
  ["/admin/api/mail-address", "mail_address"], ["/callbacks/unisender", "mail_callback"],
]);

const browserOperations = new Set([
  ...Array.from({ length: 12 }, (_, i) => "door_" + (i + 1)),
  "entry_air", "entry_greetings", "entry_stories", "entry_tracks", "entry_traditions", "entry_cards", "entry_answers", "entry_chat", "map_vote",
  "quiz_result", "quiz_download", "forecast_result", "forecast_download", "jingle_generate", "jingle_download",
  "card_prepare", "card_mask", "card_generate", "card_ready", "card_download", "editor_media_download", "audio_play", "greeting_file", "radio_start",
  "draw_video", "support_request", "support_reply", "video_ready",
]);
const browserResults = new Set(["ok", "failed", "cancelled"]);
export const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function operationFor(path, media) {
  return media ?? routes.get(path);
}

export function stage(metrics, operation, step, result, detail, log = true) {
  if (!operation) return;
  metrics?.stage?.(operation, step, result, detail.durationMs);
  if (log) console.log(JSON.stringify({ event: "operation", at: new Date().toISOString(), operation, stage: step, result, ...detail }));
}

export function isBrowserMeasurement({ operation, result, id, durationMs }) {
  return browserOperations.has(operation) && browserResults.has(result) && typeof id === "string" && operationId.test(id)
    && Number.isSafeInteger(durationMs) && durationMs >= 0 && durationMs <= 600000;
}
