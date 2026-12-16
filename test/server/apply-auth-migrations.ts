import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file gets its own D1 storage, so every file starts from the committed migrations.
await applyD1Migrations(env.AUTH_DB, env.TEST_AUTH_MIGRATIONS);
