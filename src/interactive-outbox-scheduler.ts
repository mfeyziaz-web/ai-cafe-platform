import type { InteractiveOutboxDeliveryResult } from "./interactive-outbox-delivery";

export type InteractiveOutboxBatchResult =
  | { status: "disabled"; results: [] }
  | { status: "completed" | "stopped"; results: InteractiveOutboxDeliveryResult[] };

export type DeliverOneInteractiveOperation = () => Promise<InteractiveOutboxDeliveryResult>;

/**
 * Runs a strictly bounded batch. Disabled mode never invokes deliverOne and
 * therefore cannot claim queue rows or contact Telegram.
 */
export async function runInteractiveOutboxBatch(
  enabled: boolean,
  deliverOne: DeliverOneInteractiveOperation,
  maxOperations = 5,
): Promise<InteractiveOutboxBatchResult> {
  if (enabled !== true) return { status: "disabled", results: [] };
  if (!Number.isInteger(maxOperations) || maxOperations < 1 || maxOperations > 10) {
    throw new Error("invalid_interactive_outbox_batch_size");
  }

  const results: InteractiveOutboxDeliveryResult[] = [];
  for (let index = 0; index < maxOperations; index += 1) {
    const result = await deliverOne();
    if (result.status === "idle") return { status: "completed", results };
    results.push(result);
    if (result.status === "unknown" || result.status === "lease_lost") {
      return { status: "stopped", results };
    }
  }
  return { status: "completed", results };
}
