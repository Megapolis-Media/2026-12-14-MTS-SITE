import assert from "node:assert/strict";
import { test } from "node:test";
import { createUniSenderTransport } from "./unisender.mjs";
import { parseDeliveryReport, readDeliveryReport } from "./mail-delivery-report.mjs";

const smtp = new URL("smtp://test-user:test-key@smtp.go2.unisender.ru:587");
const sender = { address: "noreply@example.org", name: "Radio" };
const letter = {
  to: { address: "person@example.org" },
  subject: "Код входа",
  text: "Код 123456",
  html: '<img src="cid:banner" alt="">Код 123456',
  attachments: [{ cid: "banner", filename: "banner.jpg", contentType: "image/jpeg", content: Buffer.from("image") }],
  messageId: "<mail-job@example.org>",
};

test("UniSender backend is selected per message and the inline banner stays linked", async context => {
  const fetcher = context.mock.method(globalThis, "fetch", async () => Response.json({
    status: "success", job_id: "provider-job", emails: [letter.to.address],
  }));
  const transport = createUniSenderTransport(smtp, "54357", [sender]);
  assert.deepEqual(await transport.sendMail(letter), {
    accepted: [letter.to.address], provider: { jobId: "provider-job", http: 200, code: null },
  });
  assert.equal(fetcher.mock.callCount(), 1);
  const [url, options] = fetcher.mock.calls[0].arguments;
  assert.equal(url, "https://goapi.unisender.ru/ru/transactional/api/v1/email/send.json");
  assert.equal(options.headers["X-API-KEY"], "test-key");
  assert.equal(options.redirect, "error");
  const { message } = JSON.parse(options.body);
  assert.deepEqual(message.options, { custom_backend_id: 54357 });
  assert.equal(message.track_links, 0);
  assert.equal(message.track_read, 0);
  assert.equal(message.from_email, sender.address);
  assert.equal(message.from_name, sender.name);
  assert.deepEqual(message.body, { plaintext: letter.text, html: letter.html });
  assert.deepEqual(message.inline_attachments, [{ name: "banner", type: "image/jpeg", content: "aW1hZ2U=" }]);
  assert.equal(message.global_metadata.mts_message_id, letter.messageId);
});

test("429 respects Retry-After in seconds and HTTP dates without resubmitting", async context => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  context.mock.timers.enable({ apis: ["Date"], now });
  const transport = createUniSenderTransport(smtp, "54357", [sender]);
  for (const [value, retryAfterMs] of [["15", 15000], [new Date(now + 6000).toUTCString(), 6000], ["invalid", undefined]]) {
    const fetcher = context.mock.method(globalThis, "fetch", async () =>
      new Response("", { status: 429, headers: { "Retry-After": value } }));
    await assert.rejects(transport.sendMail(letter), { mailFailure: "transient", retryAfterMs });
    assert.equal(fetcher.mock.callCount(), 1);
    fetcher.mock.restore();
  }
});

test("Only explicit account or domain quota rejections trigger a shared pause", async context => {
  const transport = createUniSenderTransport(smtp, "54357", [sender]);
  for (const code of [901, 902, 905, 1599, 903]) {
    const fetcher = context.mock.method(globalThis, "fetch", async () =>
      Response.json({ status: "error", code }, { status: 403 }));
    await assert.rejects(transport.sendMail(letter), code === 903
      ? { mailFailure: "rejected" }
      : { mailFailure: "transient", retryAfterMs: 300000, provider: { http: 403, code, jobId: null, reason: "provider_quota" } });
    fetcher.mock.restore();
  }
});

test("A backend rejection fails the mail without a fallback submission", async context => {
  const fetcher = context.mock.method(globalThis, "fetch", async () => Response.json({
    status: "error", code: 213,
  }, { status: 400 }));
  const transport = createUniSenderTransport(smtp, "54357", [sender]);
  await assert.rejects(transport.sendMail(letter), { mailFailure: "rejected",
    provider: { http: 400, code: 213, jobId: null, reason: "request_rejected" } });
  assert.equal(fetcher.mock.callCount(), 1);
});

test("Recipient suppression is preserved without retrying an unavailable recipient", async context => {
  const fetcher = context.mock.method(globalThis, "fetch", async () => Response.json({
    status: "error", code: 204, failed_emails: { [letter.to.address]: "permanent_unavailable" },
  }, { status: 400 }));
  const transport = createUniSenderTransport(smtp, "54357", [sender]);
  await assert.rejects(transport.sendMail(letter), { mailFailure: "rejected",
    provider: { http: 400, code: 204, jobId: null, reason: "permanent_unavailable" } });
  assert.equal(fetcher.mock.callCount(), 1);
});

test("Delivery reports accept only the site sender and retain technical outcomes", () => {
  const rows = [
    "event_time,job_id,from_email,status,delivery_status,destination_response",
    '2026-01-01 11:00:00,fixture-job-123,radio@radiomts.ru,hard_bounced,err_spam_rejected,"550 policy, ""blocked""\r\ncontact admin"',
    "2026-01-01 11:00:00,fixture-job-456,other@example.org,delivered,ok_delivered,250 ok",
    "2026-01-01 11:00:00,fixture-job-123,radio@radiomts.ru,opened,ok_read,",
  ];
  assert.deepEqual(parseDeliveryReport("\uFEFF" + rows.join("\r\n") + "\r\n", "radio@radiomts.ru"), {
    count: 3, data: [{ local_id: null, job_id: "fixture-job-123", email: null, status: "hard_bounced",
      at: Date.parse("2026-01-01T11:00:00Z"), reason: "err_spam_rejected", smtp: 550 }],
  });
  assert.throws(() => parseDeliveryReport("invalid,header\n", "radio@radiomts.ru"), /report_header/);
});

test("A single delivery report can contain multiple CSV files", async context => {
  const header = "event_time,job_id,from_email,status,delivery_status,destination_response\n";
  const origin = "https://go2.s3.unisender.ru";
  const files = [
    { url: origin + "/sample-1.csv", size: 200 },
    { url: origin + "/sample-2.csv", size: 200 },
  ];
  const fetcher = context.mock.method(globalThis, "fetch", async url => new Response(header + (url.pathname === "/sample-1.csv"
    ? "2026-01-01 11:00:00,demo-job-1,radio@radiomts.ru,delivered,ok_delivered,250 ok\n"
    : "2026-01-01 11:00:00,demo-job-2,radio@radiomts.ru,hard_bounced,err_spam_rejected,550 blocked\n")));
  const report = await readDeliveryReport(files, "radio@radiomts.ru", () => AbortSignal.timeout(1000));
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(report.count, 2);
  assert.deepEqual(report.data.map(({ job_id, status, smtp }) => [job_id, status, smtp]), [
    ["demo-job-1", "delivered", 250], ["demo-job-2", "hard_bounced", 550],
  ]);
});
