import type { InteractiveOutboxDeliveryResult } from "./interactive-outbox-delivery";

export type InteractiveOutboxBatchResult =
  | { status: "disabled"; results: [] }
  | { status: "completed" | "stopped"; results: InteractiveOutboxDeliveryResult[] };

export type DeliverOneInteractiveOperation = () => Promise<InteractiveOutboxDeliveryResult>;

export type InteractiveOutboxActivationResult =
  | { status: "disabled" }
  | { status: "enabled" };

/**
 * Enforces the Worker activation gate before constructing a transport or
 * attempting any queue claim. The callback receives the token only after
 * both explicit opt-in and a non-blank token are present.
 */
export async function runInteractiveOutboxIfConfigured(
  featureFlag: string | undefined,
  botToken: string | undefined,
  run: (token: string) => Promise<void>,
): Promise<InteractiveOutboxActivationResult> {
  if (
    featureFlag !== "true" ||
    typeof botToken !== "string" ||
    botToken.trim().length === 0
  ) {
    return { status: "disabled" };
  }
  await run(botToken);
  return { status: "enabled" };
}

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
