export interface Env {
  DB?: D1Database;
}

const PURGE_EXPIRED_PAYLOADS_SQL = `
  UPDATE telegram_update_inbox
  SET payload_json = ''
  WHERE payload_json <> ''
    AND julianday(received_at) <= julianday('now', '-24 hours')
`;

const worker = {
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    if (!env.DB) {
      throw new Error("retention_database_unavailable");
    }

    const result = await env.DB.prepare(PURGE_EXPIRED_PAYLOADS_SQL).run();
    if (!result.success) {
      throw new Error("retention_purge_failed");
    }

    console.info("telegram_payload_retention_purge_completed", {
      cleared_payloads: result.meta.changes,
    });
  },
} satisfies ExportedHandler<Env>;

export default worker;
