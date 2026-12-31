import { processInboxBatch } from "./inbox-runner";
import { recoverExpiredOutboxBatch } from "./outbox";
import { createStartRegistrationHandler } from "./start-registration";
import { createSpecialistCategoryCallbackHandler } from "./specialist-category-callback";
import { createInteractiveOutboxReviewHandler } from "./interactive-outbox-review-command";
import { createListUnknownOutboxHandler } from "./list-unknown-outbox-command";
import { deliverNextInteractiveOutboxOperation } from "./interactive-outbox-delivery";
import { runInteractiveOutboxBatch, runInteractiveOutboxIfConfigured } from "./interactive-outbox-scheduler";
import { createTelegramInteractiveTransport } from "./telegram-interactive-transport";
import { recoverExpiredInteractiveOutboxBatch } from "./interactive-outbox";
import { createTelegramFileIntakeHandler } from "./telegram-file-intake-handler";

export interface Env {
  DB?: D1Database;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_INTERACTIVE_DELIVERY_ENABLED?: string;
  TELEGRAM_BOT_TOKEN?: string;
}

const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const TELEGRAM_SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";

async function readLimitedBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function secretMatches(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;

  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(providedDigest);
  const right = new Uint8Array(expectedDigest);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

function isTelegramUpdate(value: unknown): value is Record<string, unknown> & { update_id: number } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const updateId = (value as Record<string, unknown>).update_id;
  return typeof updateId === "number" && Number.isSafeInteger(updateId) && updateId >= 0;
}

const worker = {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.DB) return;

    // Expired sends are ambiguous: recover them to 'unknown', never back to 'pending'.
    // This performs only D1 state maintenance and does not contact Telegram.
    await recoverExpiredOutboxBatch(env.DB, { maxBatchSize: 10 });
    // Interactive sends are also ambiguous after a worker crash; expire them to
    // unknown so they can be reviewed and are never silently stuck in sending.
    await recoverExpiredInteractiveOutboxBatch(env.DB, { maxBatchSize: 10 });

    await processInboxBatch(env.DB, {
      maxBatchSize: 10,
      handlers: {
        message: async (update, context) => {
          const registration = await createStartRegistrationHandler(env.DB!)(update, context);
          if (registration.domainEffects.length) return registration;
          const review = await createInteractiveOutboxReviewHandler(env.DB!)(update, context);
          if (review.domainEffects.length) return review;
          const unknownOutbox = await createListUnknownOutboxHandler(env.DB!)(update, context);
          if (unknownOutbox.domainEffects.length) return unknownOutbox;
          return createTelegramFileIntakeHandler(env.DB!)(update, context);
        },
        callback_query: createSpecialistCategoryCallbackHandler(env.DB),
      },
    });

    // The activation helper must approve both settings before transport construction
    // or the first outbox claim can happen.
    await runInteractiveOutboxIfConfigured(
      env.TELEGRAM_INTERACTIVE_DELIVERY_ENABLED,
      env.TELEGRAM_BOT_TOKEN,
      async (botToken) => {
        const transport = createTelegramInteractiveTransport({ botToken });
        await runInteractiveOutboxBatch(
          true,
          () => deliverNextInteractiveOutboxOperation(env.DB!, transport),
          5,
        );
      },
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        status: "ok",
        service: "ai-cafe-platform",
      });
    }

    if (url.pathname === "/telegram/webhook") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }

      const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET;
      if (!expectedSecret) {
        return Response.json({ error: "webhook_not_configured" }, { status: 503 });
      }

      const providedSecret = request.headers.get(TELEGRAM_SECRET_HEADER) ?? "";
      if (!(await secretMatches(providedSecret, expectedSecret))) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }

      if (!env.DB) {
        return Response.json({ error: "webhook_storage_unavailable" }, { status: 503 });
      }

      const contentType = request.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("application/json")) {
        return Response.json({ error: "unsupported_media_type" }, { status: 415 });
      }

      const rawBody = await readLimitedBody(request);
      if (rawBody === null) {
        return Response.json({ error: "payload_too_large_or_empty" }, { status: 413 });
      }

      let update: unknown;
      try {
        update = JSON.parse(rawBody);
      } catch {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }

      if (!isTelegramUpdate(update)) {
        return Response.json({ error: "invalid_telegram_update" }, { status: 400 });
      }

      try {
        const result = await env.DB.prepare(
          "INSERT INTO telegram_update_inbox (update_id, payload_json, status, received_at) VALUES (?, ?, 'received', ?) ON CONFLICT(update_id) DO NOTHING",
        )
          .bind(String(update.update_id), rawBody, new Date().toISOString())
          .run();

        if (!result.success) {
          return Response.json({ error: "inbox_write_failed" }, { status: 503 });
        }

        return Response.json({ ok: true, duplicate: result.meta.changes === 0 });
      } catch {
        return Response.json({ error: "inbox_write_failed" }, { status: 503 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

export default worker;
