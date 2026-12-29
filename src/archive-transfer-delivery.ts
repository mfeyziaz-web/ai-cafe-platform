import {
  claimNextArchiveTransfer,
  failArchiveTransfer,
  markArchiveTransferSent,
  markArchiveTransferUnknown,
  retryArchiveTransfer,
  type ClaimedArchiveTransfer,
} from "./archive-transfer-runner";
import type { TelegramArchiveCopyResult } from "./telegram-archive-transport";

export interface ArchiveTransferTransport {
  copyMessage(input: {
    destinationChatId: string;
    sourceChatId: string;
    sourceMessageId: string;
  }): Promise<TelegramArchiveCopyResult>;
}

export interface ArchiveDestinationConfig {
  projectArchiveChatId?: string;
  identityArchiveChatId?: string;
}

export type ArchiveDeliveryOutcome =
  | { status: "idle" }
  | { status: "sent"; jobId: string }
  | { status: "rescheduled"; jobId: string }
  | { status: "failed"; jobId: string; errorCode: string }
  | { status: "unknown"; jobId: string; errorCode: string };

/**
 * Processes at most one queued copy. This module is deliberately not wired to
 * Worker fetch/scheduled handlers; callers must opt in explicitly.
 * The destination is derived exclusively from the persisted job classification.
 */
export async function deliverNextArchiveTransfer(
  db: D1Database,
  transport: ArchiveTransferTransport,
  destinations: ArchiveDestinationConfig,
  options: { now?: string; leaseToken?: string } = {},
): Promise<ArchiveDeliveryOutcome> {
  const job = await claimNextArchiveTransfer(db, options);
  if (!job) return { status: "idle" };

  const destinationChatId = job.archive_destination === "identity_archive"
    ? destinations.identityArchiveChatId
    : destinations.projectArchiveChatId;

  if (!destinationChatId || !/^-?\\d{1,32}$/.test(destinationChatId)) {
    const errorCode = "archive_destination_unconfigured";
    const failed = await failArchiveTransfer(db, job.id, job.lease_token, errorCode, { now: options.now });
    return failed
      ? { status: "failed", jobId: job.id, errorCode }
      : { status: "unknown", jobId: job.id, errorCode: "archive_lease_lost" };
  }

  let result: TelegramArchiveCopyResult;
  try {
    result = await transport.copyMessage({
      destinationChatId,
      sourceChatId: job.source_chat_id,
      sourceMessageId: job.source_message_id,
    });
  } catch {
    // An unexpected adapter exception may occur after Telegram accepted the copy.
    result = { status: "unknown", errorCode: "telegram_transport_unknown" };
  }

  if (result.status === "sent") {
    const saved = await markArchiveTransferSent(
      db, job.id, job.lease_token, result.destinationMessageId, { now: options.now },
    );
    return saved
      ? { status: "sent", jobId: job.id }
      : { status: "unknown", jobId: job.id, errorCode: "archive_lease_lost" };
  }

  if (result.status === "retryable_failure") {
    const retried = await retryArchiveTransfer(
      db, job.id, job.lease_token, result.errorCode, { now: options.now },
    );
    return retried === "rescheduled"
      ? { status: "rescheduled", jobId: job.id }
      : retried === "failed"
        ? { status: "failed", jobId: job.id, errorCode: result.errorCode }
        : { status: "unknown", jobId: job.id, errorCode: "archive_lease_lost" };
  }

  if (result.status === "permanent_failure") {
    const failed = await failArchiveTransfer(
      db, job.id, job.lease_token, result.errorCode, { now: options.now },
    );
    return failed
      ? { status: "failed", jobId: job.id, errorCode: result.errorCode }
      : { status: "unknown", jobId: job.id, errorCode: "archive_lease_lost" };
  }

  const unknown = await markArchiveTransferUnknown(
    db, job.id, job.lease_token, result.errorCode, { now: options.now },
  );
  return unknown
    ? { status: "unknown", jobId: job.id, errorCode: result.errorCode }
    : { status: "unknown", jobId: job.id, errorCode: "archive_lease_lost" };
}
