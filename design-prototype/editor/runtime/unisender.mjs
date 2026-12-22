const recipientFailures = new Set([
  "unsubscribed", "invalid", "duplicate", "temporary_unavailable", "permanent_unavailable", "complained", "blocked",
]);

export const uniSenderJobId = /^[a-zA-Z0-9-]{8,64}$/;
export const isRecipientFailure = (status) => recipientFailures.has(status) || status === "recipient_rejected";

export function createUniSenderTransport(smtp, backendId, senders) {
  const backend = Number(backendId);
  const sender = senders.length === 1 ? senders[0] : null;
  if (!/^[1-9]\d*$/.test(backendId) || !Number.isSafeInteger(backend)
      || smtp.hostname !== "smtp.go2.unisender.ru" || !smtp.password || !sender?.address) {
    throw Error("Проверьте SMTP-реквизиты и backend UniSender Go");
  }
  const apiKey = decodeURIComponent(smtp.password);

  return {
    async sendMail({ to, subject, text, html, attachments, messageId, signal }) {
      const inline = [];
      const files = [];
      for (const { cid, filename, contentType, content } of attachments) {
        (cid ? inline : files).push({
          name: cid || filename,
          type: contentType || "application/octet-stream",
          content: content.toString("base64"),
        });
      }
      const message = {
        recipients: [{ email: to.address }],
        from_email: sender.address,
        from_name: sender.name || undefined,
        subject,
        body: { plaintext: text, html },
        track_links: 0,
        track_read: 0,
        headers: { "X-UNISENDER-GO-Template-Engine": "none" },
        global_metadata: { mts_message_id: messageId },
        inline_attachments: inline.length ? inline : undefined,
        attachments: files.length ? files : undefined,
        options: { custom_backend_id: backend },
      };
      const response = await fetch("https://goapi.unisender.ru/ru/transactional/api/v1/email/send.json", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-KEY": apiKey },
        body: JSON.stringify({ message }),
        redirect: "error",
        signal,
      });
      const receipt = await response.json().catch(() => null);
      const http = response.status;
      const code = Number.isSafeInteger(receipt?.code) && receipt.code >= 0 && receipt.code <= 99999 ? receipt.code : null;
      const jobId = typeof receipt?.job_id === "string" && uniSenderJobId.test(receipt.job_id) ? receipt.job_id : null;
      const rejected = receipt?.failed_emails?.[to.address];
      function fail(mailFailure, reason, retryAfterMs) {
        throw Object.assign(Error("Не удалось подтвердить приём письма через UniSender Go"), {
          mailFailure, retryAfterMs, provider: { jobId, http, code, reason },
        });
      }
      if (http === 429) {
        const value = response.headers.get("retry-after")?.trim() || "";
        const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        fail("transient", "rate_limit", ms > 0 ? Math.min(ms, 86400000) : undefined);
      }
      // UniSender returns a definitive rejection on account/domain quota exhaustion.
      // Let the worker pause the queue before probing again.
      if (http === 403 && [901, 902, 905, 1599].includes(code) && !jobId)
        fail("transient", "provider_quota", 300000);
      if (isRecipientFailure(rejected)) fail("rejected", rejected);
      if (code === 204) fail("rejected", "recipient_rejected");
      if (http >= 400 && http < 500 && http !== 408) fail("rejected", "request_rejected");
      if (!response.ok) fail("unconfirmed", "no_acknowledgement");
      if (rejected !== undefined || (Array.isArray(receipt?.emails) && !receipt.emails.includes(to.address)))
        fail("rejected", "recipient_rejected");
      if (receipt?.status !== "success" || !jobId) fail("unconfirmed", "invalid_receipt");
      return { accepted: [to.address], provider: { jobId, http, code } };
    },
  };
}
