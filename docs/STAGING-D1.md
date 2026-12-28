# AICafeBot staging D1

- Database: `aicafebot-staging` (EU jurisdiction).
- Used only by Worker Previews through `previews.d1_databases`.
- The default/production Worker configuration has no D1 binding.
- `wrangler.preview-migrations.jsonc` is the explicit migration target.
- CI applies migrations to Wrangler's local D1 emulator only (`--local`).
- Remote staging migrations must be run explicitly against this database after review.
- Never point this configuration at any existing database belonging to another project or at the production `aicafebot` Worker.
