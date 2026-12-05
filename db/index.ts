import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";
import { evaluateTrackedAsset } from "../app/asset-core.js";
import { nextRecurringTaskDate } from "../app/recurring-task-core.js";
import { dateKeyInZone, localDateTimeToUtc, nextRecurringDate } from "../app/time-money.js";
import {
  ACCOUNT_TRANSFERS_APPLY_TRIGGER_SQL,
  ACCOUNT_TRANSFERS_APPLY_UPDATE_TRIGGER_SQL,
  ACCOUNT_TRANSFERS_LEDGER_INDEX_SQL,
  ACCOUNT_TRANSFERS_OCCURRENCE_INDEX_SQL,
  ACCOUNT_TRANSFERS_REVERSE_DELETE_TRIGGER_SQL,
  ACCOUNT_TRANSFERS_TABLE_SQL,
  ACCOUNT_TRANSFERS_VALIDATE_TRIGGER_SQL,
  ACCOUNT_TRANSFERS_VALIDATE_UPDATE_TRIGGER_SQL,
  SCHEDULED_OCCURRENCES_TABLE_SQL,
} from "./transfer-schema.js";

export const DB_SCHEMA_VERSION = "42";
const SCHEMA_VERSION = DB_SCHEMA_VERSION;
const ensuredDbBindings = new WeakSet<object>();
const ensureDbInFlight = new WeakMap<object, Promise<void>>();

export const FX_TO_CNY = { CNY: 1, USD: 7.2, JPY: 0.0462, EUR: 7.85 } as const;

export type DigitalAssetRow = {
  id: number;
  ledgerId: number;
  name: string;
  assetType: string;
  currency: "CNY" | "USD" | "JPY" | "EUR";
  valuationMode: "自动折旧" | "手动估值";
  manualValue: number | null;
  purchasePrice: number;
  purchaseDate: string;
  lifespanMonths: number;
  residualRateBps: number;
  heatLevel: "高" | "中" | "低" | null;
  updatedAt: string;
  createdAt: string;
};

export function evaluateDigitalAsset(
  asset: DigitalAssetRow,
  now = new Date(),
) {
  return evaluateTrackedAsset(asset, now);
}

export function getDbBinding() {
  if (!env.DB) throw new Error("本地 SQLite 数据库尚未连接");
  return env.DB;
}

export function getDb() {
  return drizzle(getDbBinding(), { schema });
}

async function runIdempotentAlter(binding: ReturnType<typeof getDbBinding>, sql: string) {
  try {
    await binding.prepare(sql).run();
  } catch (error) {
    if (!/duplicate column name/i.test(String(error))) throw error;
  }
}

async function runMigrationBatch(
  binding: ReturnType<typeof getDbBinding>,
  statements: Array<{ run(): Promise<unknown> }>,
) {
  for (const statement of statements) {
    try {
      await statement.run();
    } catch (error) {
      const message = String(error);
      if (!/already exists|duplicate column name|duplicate index/i.test(message))
        throw error;
    }
  }
}

async function tableExists(binding: ReturnType<typeof getDbBinding>, table: string) {
  const row = await binding
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?")
    .bind(table)
    .first<{ present: number }>();
  return Boolean(row);
}

async function tableHasColumn(
  binding: ReturnType<typeof getDbBinding>,
  table: string,
  column: string,
) {
  const rows: { results: Array<{ name: string }> } = await binding
    .prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>();
  return rows.results.some((item) => item.name === column);
}

async function ensureTransactionRevisions(binding: ReturnType<typeof getDbBinding>) {
  await binding.batch([
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS ledger_revisions(ledger_id INTEGER PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "INSERT OR IGNORE INTO ledger_revisions(ledger_id,revision,updated_at) SELECT ledger_id,0,CURRENT_TIMESTAMP FROM transactions GROUP BY ledger_id",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS transactions_revision_insert AFTER INSERT ON transactions BEGIN INSERT INTO ledger_revisions(ledger_id,revision,updated_at) VALUES(NEW.ledger_id,1,CURRENT_TIMESTAMP) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1,updated_at=CURRENT_TIMESTAMP; END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS transactions_revision_update AFTER UPDATE ON transactions WHEN OLD.ledger_id=NEW.ledger_id BEGIN INSERT INTO ledger_revisions(ledger_id,revision,updated_at) VALUES(NEW.ledger_id,1,CURRENT_TIMESTAMP) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1,updated_at=CURRENT_TIMESTAMP; END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS transactions_revision_move AFTER UPDATE ON transactions WHEN OLD.ledger_id<>NEW.ledger_id BEGIN INSERT INTO ledger_revisions(ledger_id,revision,updated_at) VALUES(OLD.ledger_id,1,CURRENT_TIMESTAMP) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1,updated_at=CURRENT_TIMESTAMP; INSERT INTO ledger_revisions(ledger_id,revision,updated_at) VALUES(NEW.ledger_id,1,CURRENT_TIMESTAMP) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1,updated_at=CURRENT_TIMESTAMP; END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS transactions_revision_delete AFTER DELETE ON transactions BEGIN INSERT INTO ledger_revisions(ledger_id,revision,updated_at) VALUES(OLD.ledger_id,1,CURRENT_TIMESTAMP) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1,updated_at=CURRENT_TIMESTAMP; END",
    ),
  ]);
}

async function ensureLedgerSyncRevisions(binding: ReturnType<typeof getDbBinding>) {
  const trackedTables = [
    "accounts",
    "transactions",
    "account_transfers",
    "scheduled_occurrences",
    "digital_assets",
    "subscriptions",
    "recurring_tasks",
    "installments",
    "savings_goals",
    "category_budgets",
    "expense_categories",
    "income_categories",
    "pending_transactions",
    "system_notifications",
    "members",
    "automation_rules",
    "fire_settings",
    "economic_settings",
    "side_hustle_deductions",
    "achievements",
    "transaction_reconciliation",
    "import_batches",
    "transaction_delete_snapshots",
    "crdt_tombstones",
    "sync_tombstones",
  ];
  const statements = [
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS ledger_sync_revisions(ledger_id INTEGER PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0)",
    ),
    binding.prepare(
      "INSERT OR IGNORE INTO ledger_sync_revisions(ledger_id,revision) SELECT id,0 FROM ledgers",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS owner_sync_revisions(owner_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0)",
    ),
    binding.prepare(
      "INSERT OR IGNORE INTO owner_sync_revisions(owner_id,revision) SELECT owner_id,0 FROM user_preferences",
    ),
  ];

  const bump = (ledgerId: string) =>
    `INSERT INTO ledger_sync_revisions(ledger_id,revision) VALUES(${ledgerId},1) ON CONFLICT(ledger_id) DO UPDATE SET revision=revision+1;`;
  for (const table of trackedTables) {
    statements.push(
      binding.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${table}_sync_revision_insert AFTER INSERT ON ${table} BEGIN ${bump("NEW.ledger_id")} END`,
      ),
      binding.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${table}_sync_revision_update AFTER UPDATE ON ${table} WHEN OLD.ledger_id=NEW.ledger_id BEGIN ${bump("NEW.ledger_id")} END`,
      ),
      binding.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${table}_sync_revision_move AFTER UPDATE ON ${table} WHEN OLD.ledger_id<>NEW.ledger_id BEGIN ${bump("OLD.ledger_id")} ${bump("NEW.ledger_id")} END`,
      ),
      binding.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${table}_sync_revision_delete AFTER DELETE ON ${table} BEGIN ${bump("OLD.ledger_id")} END`,
      ),
    );
  }
  statements.push(
    binding.prepare(
      `CREATE TRIGGER IF NOT EXISTS budget_settings_sync_revision_insert AFTER INSERT ON budget_settings BEGIN ${bump("NEW.id")} END`,
    ),
    binding.prepare(
      `CREATE TRIGGER IF NOT EXISTS budget_settings_sync_revision_update AFTER UPDATE ON budget_settings WHEN OLD.id=NEW.id BEGIN ${bump("NEW.id")} END`,
    ),
    binding.prepare(
      `CREATE TRIGGER IF NOT EXISTS budget_settings_sync_revision_move AFTER UPDATE ON budget_settings WHEN OLD.id<>NEW.id BEGIN ${bump("OLD.id")} ${bump("NEW.id")} END`,
    ),
    binding.prepare(
      `CREATE TRIGGER IF NOT EXISTS budget_settings_sync_revision_delete AFTER DELETE ON budget_settings BEGIN ${bump("OLD.id")} END`,
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS user_preferences_sync_revision_insert AFTER INSERT ON user_preferences BEGIN INSERT INTO owner_sync_revisions(owner_id,revision) VALUES(NEW.owner_id,1) ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1; END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS user_preferences_sync_revision_update AFTER UPDATE ON user_preferences BEGIN INSERT INTO owner_sync_revisions(owner_id,revision) VALUES(NEW.owner_id,1) ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1; END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS user_preferences_sync_revision_delete AFTER DELETE ON user_preferences BEGIN INSERT INTO owner_sync_revisions(owner_id,revision) VALUES(OLD.owner_id,1) ON CONFLICT(owner_id) DO UPDATE SET revision=revision+1; END",
    ),
  );
  await binding.batch(statements);
}

async function initializeDb(binding: ReturnType<typeof getDbBinding>) {
  if (ensuredDbBindings.has(binding)) return;
  // Inspect before any DDL: an unrecognized database must never reach the
  // legacy initialization branch below, which drops existing tables.
  const existingTables = await binding.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const names = existingTables.results.map((row) => row.name);
  if (names.includes('app_meta')) {
    const existingVersion = await binding
      .prepare("SELECT value FROM app_meta WHERE key='schema_version'")
      .first<{ value: string }>();
    const value = existingVersion?.value;
    if (!value || !/^(?:[4-9]|[1-3][0-9]|4[0-2])$/.test(value)) {
      throw new Error('Unsupported or missing database schema version; database left unchanged');
    }
  } else if (names.length > 0) {
    throw new Error('Existing unversioned database; initialization refused');
  }
  await binding
    .prepare(
      "CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    )
    .run();
  // Restore snapshots are additive and do not alter the main schema version,
  // so old self-hosted databases can receive the safety net without a
  // destructive migration.
  await binding.batch([
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS mobile_idempotency_responses(owner_id TEXT NOT NULL,idempotency_key TEXT NOT NULL,request_hash TEXT NOT NULL,lease_until INTEGER NOT NULL,response_status INTEGER,response_headers TEXT,response_body TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,completed_at TEXT,PRIMARY KEY(owner_id,idempotency_key))",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS mobile_idempotency_responses_created_idx ON mobile_idempotency_responses(created_at)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS restore_snapshots(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,checksum TEXT NOT NULL,total_bytes INTEGER NOT NULL,chunk_count INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS nas_backup_snapshots(id TEXT PRIMARY KEY,checksum TEXT NOT NULL,total_bytes INTEGER NOT NULL,chunk_count INTEGER NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('staging','committed')))",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS nas_backup_snapshots_committed_idx ON nas_backup_snapshots(status,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS nas_backup_chunks(snapshot_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(snapshot_id,chunk_index))",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS registration_invites(code_hash TEXT PRIMARY KEY,created_by TEXT NOT NULL,target_email TEXT NOT NULL COLLATE NOCASE,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,expires_at TEXT NOT NULL,used_at TEXT,used_by TEXT)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS registration_invites_created_idx ON registration_invites(created_by,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS restore_snapshot_chunks(snapshot_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(snapshot_id,chunk_index))",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS restore_snapshot_commits(snapshot_id TEXT PRIMARY KEY,committed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS restore_snapshot_commits_created_idx ON restore_snapshot_commits(committed_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS restore_snapshot_commit_migrations(id INTEGER PRIMARY KEY CHECK(id=1),migrated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS restore_snapshots_owner_idx ON restore_snapshots(owner_id,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS restore_locks(owner_id TEXT PRIMARY KEY,lock_id TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS restore_locks_expiry_idx ON restore_locks(expires_at)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS trusted_auth_nonces(nonce TEXT PRIMARY KEY,expires_at INTEGER NOT NULL)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS trusted_auth_nonces_expiry_idx ON trusted_auth_nonces(expires_at)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS audit_events(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,event_type TEXT NOT NULL,subject_type TEXT,subject_id TEXT,request_id TEXT,metadata_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS audit_events_owner_created_idx ON audit_events(owner_id,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS audit_events_append_only_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT,'audit_events are append-only'); END",
    ),
    binding.prepare(
      "CREATE TRIGGER IF NOT EXISTS audit_events_append_only_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT,'audit_events are append-only'); END",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS app_session_devices(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL,display_name TEXT NOT NULL DEFAULT '浏览器',user_agent TEXT,ip_address TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,expires_at TEXT NOT NULL,revoked_at TEXT)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS app_session_devices_user_idx ON app_session_devices(user_id,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS user_mfa(user_id TEXT PRIMARY KEY,secret TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,last_used_step INTEGER)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS user_mfa_recovery_codes(user_id TEXT NOT NULL,code_hash TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,used_at TEXT,PRIMARY KEY(user_id,code_hash))",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS user_mfa_recovery_available_idx ON user_mfa_recovery_codes(user_id,used_at)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS transaction_reconciliation(transaction_id INTEGER PRIMARY KEY,ledger_id INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('unreconciled','reconciled','exception')) DEFAULT 'unreconciled',note TEXT,reconciled_by TEXT,reconciled_at TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS transaction_reconciliation_ledger_idx ON transaction_reconciliation(ledger_id,status)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS automation_rules(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,ledger_id INTEGER NOT NULL,name TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 100,enabled INTEGER NOT NULL DEFAULT 0,conditions_json TEXT NOT NULL,actions_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS automation_rules_ledger_idx ON automation_rules(owner_id,ledger_id,enabled,priority)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS import_batches(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,ledger_id INTEGER NOT NULL,source_label TEXT NOT NULL DEFAULT '账单导入',imported_count INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'importing',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,completed_at TEXT,undone_at TEXT)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS import_batches_owner_idx ON import_batches(owner_id,ledger_id,created_at DESC)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS import_batch_items(batch_id TEXT NOT NULL,transaction_id INTEGER NOT NULL,offline_id TEXT NOT NULL,imported_updated_at TEXT NOT NULL,PRIMARY KEY(batch_id,transaction_id))",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS import_batch_items_transaction_idx ON import_batch_items(transaction_id)",
    ),
    binding.prepare(
      "CREATE TABLE IF NOT EXISTS transaction_delete_snapshots(token TEXT PRIMARY KEY,ledger_id INTEGER NOT NULL,transaction_id INTEGER NOT NULL,deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,payload TEXT NOT NULL)",
    ),
    binding.prepare(
      "CREATE INDEX IF NOT EXISTS transaction_delete_snapshots_ledger_idx ON transaction_delete_snapshots(ledger_id,deleted_at DESC)",
    ),
  ]);
  const version = await binding
    .prepare("SELECT value FROM app_meta WHERE key = 'schema_version'")
    .first<{ value: string }>();
  if (version?.value === SCHEMA_VERSION) {
    await ensureTransactionRevisions(binding);
    await ensureLedgerSyncRevisions(binding);
    ensuredDbBindings.add(binding);
    return;
  }
  if (version?.value === "41") {
    await runMigrationBatch(binding, [
      binding.prepare("DROP INDEX IF EXISTS transactions_offline_id_unique"),
      binding.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS transactions_ledger_offline_id_unique ON transactions(ledger_id,offline_id) WHERE offline_id IS NOT NULL",
      ),
      binding.prepare("UPDATE app_meta SET value='42' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "40") {
    await runIdempotentAlter(
      binding,
      "ALTER TABLE transactions ADD COLUMN source TEXT NOT NULL DEFAULT '账本'",
    );
    await runIdempotentAlter(
      binding,
      "ALTER TABLE transactions ADD COLUMN recognition_text TEXT",
    );
    await runIdempotentAlter(
      binding,
      "ALTER TABLE transactions ADD COLUMN recognition_completeness INTEGER",
    );
    await runIdempotentAlter(
      binding,
      "ALTER TABLE transactions ADD COLUMN recognition_corrections_json TEXT",
    );
    await binding.prepare("UPDATE app_meta SET value='41' WHERE key='schema_version'").run();
    return initializeDb(binding);
  }
  if (version?.value === "39") {
    await runMigrationBatch(binding, [
      binding.prepare("CREATE TABLE recurring_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,uuid TEXT NOT NULL UNIQUE,ledger_id INTEGER NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,name TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>0),type TEXT NOT NULL CHECK(type IN ('支出','收入')),account_id INTEGER NOT NULL REFERENCES accounts(id),cycle TEXT NOT NULL CHECK(cycle IN ('每天','每周','每月','每季','每年')),category TEXT NOT NULL,category_dynamic TEXT NOT NULL,next_run_date TEXT NOT NULL,reminder_days INTEGER NOT NULL DEFAULT 1 CHECK(reminder_days BETWEEN 0 AND 30),is_paused INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
      binding.prepare("CREATE INDEX recurring_tasks_due_idx ON recurring_tasks(is_paused,next_run_date,id)"),
      binding.prepare("CREATE INDEX recurring_tasks_ledger_idx ON recurring_tasks(ledger_id,is_paused,next_run_date,id)"),
      binding.prepare("CREATE TRIGGER recurring_tasks_touch_updated AFTER UPDATE ON recurring_tasks WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE recurring_tasks SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("UPDATE app_meta SET value='40' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "38") {
    await runIdempotentAlter(
      binding,
      "ALTER TABLE subscriptions ADD COLUMN is_paused INTEGER NOT NULL DEFAULT 0",
    );
    await binding.prepare("UPDATE app_meta SET value='39' WHERE key='schema_version'").run();
    return initializeDb(binding);
  }
  if (version?.value === "37") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "ALTER TABLE category_budgets ADD COLUMN carryover_enabled INTEGER NOT NULL DEFAULT 0",
      ),
      binding.prepare("UPDATE app_meta SET value='38' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "35") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE accounts ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1"),
      binding.prepare("ALTER TABLE accounts ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"),
      binding.prepare("UPDATE accounts SET sort_order=(SELECT (COUNT(*)-1)*10 FROM accounts prior WHERE prior.ledger_id=accounts.ledger_id AND prior.id<=accounts.id)"),
      binding.prepare("CREATE INDEX IF NOT EXISTS accounts_ledger_active_order_idx ON accounts(ledger_id,is_active,sort_order,id)"),
      binding.prepare("DROP TRIGGER IF EXISTS account_transfers_validate"),
      binding.prepare(ACCOUNT_TRANSFERS_VALIDATE_TRIGGER_SQL),
      binding.prepare("CREATE TRIGGER IF NOT EXISTS transactions_active_account_insert BEFORE INSERT ON transactions WHEN COALESCE((SELECT value FROM app_meta WHERE key='restore_mode'),'0')!='1' AND COALESCE((SELECT is_active FROM accounts WHERE id=NEW.account_id AND ledger_id=NEW.ledger_id),0)!=1 BEGIN SELECT RAISE(ABORT,'账户已停用，不能新增流水'); END"),
      binding.prepare("CREATE TRIGGER IF NOT EXISTS transactions_active_account_update BEFORE UPDATE OF account_id ON transactions WHEN COALESCE((SELECT value FROM app_meta WHERE key='restore_mode'),'0')!='1' AND NEW.account_id!=OLD.account_id AND COALESCE((SELECT is_active FROM accounts WHERE id=NEW.account_id AND ledger_id=NEW.ledger_id),0)!=1 BEGIN SELECT RAISE(ABORT,'账户已停用，不能转入流水'); END"),
      binding.prepare("UPDATE app_meta SET value='36' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "36") {
    await runMigrationBatch(binding, [
      binding.prepare("DROP TRIGGER IF EXISTS account_transfers_validate"),
      binding.prepare(ACCOUNT_TRANSFERS_VALIDATE_TRIGGER_SQL),
      binding.prepare("DROP TRIGGER IF EXISTS account_transfers_validate_update"),
      binding.prepare("DROP TRIGGER IF EXISTS account_transfers_apply_update"),
      binding.prepare("DROP TRIGGER IF EXISTS account_transfers_reverse_delete"),
      binding.prepare(ACCOUNT_TRANSFERS_VALIDATE_UPDATE_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_APPLY_UPDATE_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_REVERSE_DELETE_TRIGGER_SQL),
      binding.prepare("UPDATE app_meta SET value='37' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "34") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE expense_categories ADD COLUMN parent_id INTEGER"),
      binding.prepare("ALTER TABLE income_categories ADD COLUMN parent_id INTEGER"),
      binding.prepare("CREATE INDEX IF NOT EXISTS expense_categories_parent_idx ON expense_categories(ledger_id,parent_id,sort_order,id)"),
      binding.prepare("CREATE INDEX IF NOT EXISTS income_categories_parent_idx ON income_categories(ledger_id,parent_id,sort_order,id)"),
      binding.prepare("UPDATE app_meta SET value='35' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "33") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "ALTER TABLE user_preferences ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'",
      ),
      binding.prepare("UPDATE app_meta SET value='34' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "31") {
    await runIdempotentAlter(binding, "ALTER TABLE import_batches ADD COLUMN undo_started_at TEXT");
    await runIdempotentAlter(binding, "ALTER TABLE import_batches ADD COLUMN undo_lock_id TEXT");
    await binding.prepare("UPDATE app_meta SET value='32' WHERE key='schema_version'").run();
    return initializeDb(binding);
  }
  if (version?.value === "32") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE transactions ADD COLUMN note TEXT"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN reimbursable INTEGER NOT NULL DEFAULT 0"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN exclude_from_budget INTEGER NOT NULL DEFAULT 0"),
      binding.prepare("CREATE INDEX IF NOT EXISTS transactions_ledger_tags_idx ON transactions(ledger_id,tags_json)"),
      binding.prepare("UPDATE app_meta SET value='33' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "30") {
    await runIdempotentAlter(binding, "ALTER TABLE digital_assets ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    await binding.prepare("UPDATE digital_assets SET updated_at=created_at WHERE updated_at=''").run();
    await binding.prepare("CREATE INDEX IF NOT EXISTS digital_assets_ledger_updated_idx ON digital_assets(ledger_id,updated_at,id)").run();
    await binding.prepare("UPDATE app_meta SET value='31' WHERE key='schema_version'").run();
    return initializeDb(binding);
  }
  if (version?.value === "29") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS transactions_ledger_occurred_idx ON transactions(ledger_id,occurred_at DESC,id DESC)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS accounts_ledger_id_idx ON accounts(ledger_id,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS members_ledger_id_idx ON members(ledger_id,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS subscriptions_ledger_charge_idx ON subscriptions(ledger_id,next_charge_date,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS installments_ledger_id_idx ON installments(ledger_id,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS savings_goals_ledger_id_idx ON savings_goals(ledger_id,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS category_budgets_ledger_category_idx ON category_budgets(ledger_id,category)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS expense_categories_ledger_order_idx ON expense_categories(ledger_id,is_active,sort_order,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS income_categories_ledger_order_idx ON income_categories(ledger_id,is_active,sort_order,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS pending_transactions_ledger_status_idx ON pending_transactions(ledger_id,status,id)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS system_notifications_ledger_created_idx ON system_notifications(ledger_id,created_at DESC,id DESC)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS achievements_ledger_idx ON achievements(ledger_id,unlocked_at DESC)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS side_hustle_deductions_ledger_idx ON side_hustle_deductions(ledger_id,transaction_id)",
      ),
      binding.prepare("UPDATE app_meta SET value='30' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "28") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "CREATE TABLE IF NOT EXISTS user_passkeys(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,label TEXT NOT NULL,public_key TEXT NOT NULL,counter INTEGER NOT NULL DEFAULT 0,device_type TEXT NOT NULL,backed_up INTEGER NOT NULL DEFAULT 0,transports TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,last_used_at TEXT)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS user_passkeys_user_idx ON user_passkeys(user_id,created_at DESC)",
      ),
      binding.prepare(
        "CREATE TABLE IF NOT EXISTS webauthn_challenges(id TEXT PRIMARY KEY,user_id TEXT,purpose TEXT NOT NULL CHECK(purpose IN ('registration','authentication')),challenge TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE INDEX IF NOT EXISTS webauthn_challenges_expiry_idx ON webauthn_challenges(expires_at)",
      ),
      binding.prepare("UPDATE app_meta SET value='29' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "26") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "CREATE TABLE integration_events(owner_id TEXT NOT NULL,external_id TEXT NOT NULL,payload_hash TEXT NOT NULL,transaction_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(owner_id,external_id))",
      ),
      binding.prepare(
        "CREATE INDEX integration_events_created_idx ON integration_events(created_at)",
      ),
      binding.prepare(
        "CREATE TABLE peer_presence(owner_id TEXT NOT NULL,room TEXT NOT NULL,node_id TEXT NOT NULL,label TEXT NOT NULL,last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(owner_id,room,node_id))",
      ),
      binding.prepare(
        "CREATE INDEX peer_presence_active_idx ON peer_presence(owner_id,room,last_seen_at)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='27' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "27") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "CREATE TABLE nearby_packages(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,room TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,expires_at TEXT NOT NULL,consumed_at TEXT)",
      ),
      binding.prepare(
        "CREATE INDEX nearby_packages_lookup_idx ON nearby_packages(owner_id,room,created_at)",
      ),
      binding.prepare("UPDATE app_meta SET value='28' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "25") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE app_users ADD COLUMN avatar_url TEXT"),
      binding.prepare(
        "UPDATE app_meta SET value='26' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "24") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "ALTER TABLE app_users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0",
      ),
      // 已经绑过邮箱的老用户视为已验证，避免升级后被迫重新验证。
      binding.prepare(
        "UPDATE app_users SET email_verified=1 WHERE email IS NOT NULL",
      ),
      binding.prepare(
        "CREATE TABLE email_codes(id INTEGER PRIMARY KEY AUTOINCREMENT,email TEXT NOT NULL COLLATE NOCASE,purpose TEXT NOT NULL CHECK(purpose IN ('register','bind','reset')),code_hash TEXT NOT NULL,user_id TEXT,expires_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,consumed_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE INDEX email_codes_lookup_idx ON email_codes(email,purpose,created_at)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='25' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "23") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "ALTER TABLE app_users ADD COLUMN email TEXT COLLATE NOCASE",
      ),
      binding.prepare(
        "ALTER TABLE app_users ADD COLUMN password_enabled INTEGER NOT NULL DEFAULT 1",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX app_users_email_unique ON app_users(email) WHERE email IS NOT NULL",
      ),
      binding.prepare(
        "CREATE TABLE app_identities(provider TEXT NOT NULL CHECK(provider IN ('wechat','alipay')),subject TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,display_name TEXT,avatar_url TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(provider,subject),UNIQUE(provider,user_id))",
      ),
      binding.prepare(
        "CREATE TABLE oauth_states(state_hash TEXT PRIMARY KEY,provider TEXT NOT NULL CHECK(provider IN ('wechat','alipay')),user_id TEXT,return_to TEXT NOT NULL DEFAULT '/',expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE INDEX oauth_states_expiry_idx ON oauth_states(expires_at)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='24' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "22") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "CREATE TABLE app_users(id TEXT PRIMARY KEY,username TEXT NOT NULL COLLATE NOCASE UNIQUE,display_name TEXT NOT NULL,password_hash TEXT NOT NULL,password_salt TEXT NOT NULL,password_iterations INTEGER NOT NULL,disabled INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE TABLE app_sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,last_used_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,expires_at TEXT NOT NULL)",
      ),
      binding.prepare(
        "CREATE INDEX app_sessions_user_expiry_idx ON app_sessions(user_id,expires_at)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='23' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "21") {
    await runMigrationBatch(binding, [
      binding.prepare(
        "ALTER TABLE digital_assets ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'",
      ),
      binding.prepare(
        "ALTER TABLE digital_assets ADD COLUMN valuation_mode TEXT NOT NULL DEFAULT '自动折旧'",
      ),
      binding.prepare(
        "ALTER TABLE digital_assets ADD COLUMN manual_value INTEGER",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='22' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "20") {
    const transactionColumns: { results: Array<{ name: string }> } = await binding
      .prepare("PRAGMA table_info(transactions)")
      .all<{ name: string }>();
    const names = new Set(transactionColumns.results.map((column) => column.name));
    const repairs = [];
    if (!names.has("offline_id"))
      repairs.push(
        binding.prepare("ALTER TABLE transactions ADD COLUMN offline_id TEXT"),
      );
    repairs.push(
      binding.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS transactions_offline_id_unique ON transactions(offline_id) WHERE offline_id IS NOT NULL",
      ),
      binding.prepare("UPDATE app_meta SET value='21' WHERE key='schema_version'"),
    );
    await binding.batch(repairs);
    return initializeDb(binding);
  }
  if (version?.value === "19") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE sync_tombstones ADD COLUMN owner_id TEXT"),
      binding.prepare("UPDATE sync_tombstones SET owner_id=(SELECT owner_id FROM ledgers WHERE ledgers.id=sync_tombstones.ledger_id) WHERE owner_id IS NULL"),
      binding.prepare("CREATE INDEX sync_tombstones_owner_idx ON sync_tombstones(owner_id,deleted_at)"),
      binding.prepare("CREATE TRIGGER sync_tombstones_assign_owner AFTER INSERT ON sync_tombstones WHEN NEW.owner_id IS NULL BEGIN UPDATE sync_tombstones SET owner_id=(SELECT owner_id FROM ledgers WHERE id=NEW.ledger_id) WHERE entity_type=NEW.entity_type AND entity_uuid=NEW.entity_uuid; END"),
      binding.prepare("UPDATE app_meta SET value='20' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "18") {
    await runMigrationBatch(binding, [
      binding.prepare("ALTER TABLE ledgers ADD COLUMN owner_id TEXT"),
      binding.prepare("ALTER TABLE ledgers ADD COLUMN uuid TEXT"),
      binding.prepare("ALTER TABLE ledgers ADD COLUMN updated_at TEXT"),
      binding.prepare("UPDATE ledgers SET uuid=lower(hex(randomblob(16))),updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE uuid IS NULL"),
      binding.prepare("CREATE UNIQUE INDEX ledgers_uuid_unique ON ledgers(uuid)"),
      binding.prepare("ALTER TABLE accounts ADD COLUMN uuid TEXT"),
      binding.prepare("ALTER TABLE accounts ADD COLUMN updated_at TEXT"),
      binding.prepare("UPDATE accounts SET uuid=lower(hex(randomblob(16))),updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE uuid IS NULL"),
      binding.prepare("CREATE UNIQUE INDEX accounts_uuid_unique ON accounts(uuid)"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN original_amount INTEGER"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN original_currency TEXT"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN exchange_rate_micros INTEGER NOT NULL DEFAULT 1000000"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN original_timezone TEXT NOT NULL DEFAULT 'legacy/unknown'"),
      binding.prepare("ALTER TABLE transactions ADD COLUMN occurrence_key TEXT"),
      binding.prepare("UPDATE transactions SET original_amount=amount,original_currency=currency WHERE original_amount IS NULL OR original_currency IS NULL"),
      binding.prepare("CREATE UNIQUE INDEX transactions_occurrence_unique ON transactions(occurrence_key) WHERE occurrence_key IS NOT NULL"),
      binding.prepare("ALTER TABLE installments ADD COLUMN uuid TEXT"),
      binding.prepare("ALTER TABLE installments ADD COLUMN payment_account_id INTEGER"),
      binding.prepare("ALTER TABLE installments ADD COLUMN updated_at TEXT"),
      binding.prepare("UPDATE installments SET uuid=lower(hex(randomblob(16))),updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE uuid IS NULL"),
      binding.prepare("UPDATE installments SET payment_account_id=(SELECT a.id FROM accounts a WHERE a.ledger_id=installments.ledger_id AND a.type='资产' AND a.currency=installments.currency ORDER BY a.id LIMIT 1) WHERE payment_account_id IS NULL AND (SELECT type FROM accounts WHERE id=installments.account_id)='负债'"),
      binding.prepare("CREATE UNIQUE INDEX installments_uuid_unique ON installments(uuid)"),
      binding.prepare("ALTER TABLE subscriptions ADD COLUMN uuid TEXT"),
      binding.prepare("ALTER TABLE subscriptions ADD COLUMN updated_at TEXT"),
      binding.prepare("UPDATE subscriptions SET uuid=lower(hex(randomblob(16))),updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE uuid IS NULL"),
      binding.prepare("CREATE UNIQUE INDEX subscriptions_uuid_unique ON subscriptions(uuid)"),
      binding.prepare("ALTER TABLE savings_goals ADD COLUMN uuid TEXT"),
      binding.prepare("ALTER TABLE savings_goals ADD COLUMN updated_at TEXT"),
      binding.prepare("UPDATE savings_goals SET uuid=lower(hex(randomblob(16))),updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE uuid IS NULL"),
      binding.prepare("CREATE UNIQUE INDEX savings_goals_uuid_unique ON savings_goals(uuid)"),
      binding.prepare(ACCOUNT_TRANSFERS_TABLE_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_OCCURRENCE_INDEX_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_LEDGER_INDEX_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_VALIDATE_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_APPLY_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_VALIDATE_UPDATE_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_APPLY_UPDATE_TRIGGER_SQL),
      binding.prepare(ACCOUNT_TRANSFERS_REVERSE_DELETE_TRIGGER_SQL),
      binding.prepare(SCHEDULED_OCCURRENCES_TABLE_SQL),
      binding.prepare("CREATE TABLE sync_tombstones(entity_type TEXT NOT NULL,entity_uuid TEXT NOT NULL,ledger_id INTEGER NOT NULL,deleted_at TEXT NOT NULL,PRIMARY KEY(entity_type,entity_uuid))"),
      binding.prepare("CREATE TABLE api_rate_limits(owner_id TEXT NOT NULL,scope TEXT NOT NULL,window_start INTEGER NOT NULL,count INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(owner_id,scope,window_start))"),
      binding.prepare("CREATE TABLE user_preferences(owner_id TEXT PRIMARY KEY,theme TEXT NOT NULL DEFAULT 'cream',lock_enabled INTEGER NOT NULL DEFAULT 0,pin_hash TEXT,pin_salt TEXT,pin_iterations INTEGER NOT NULL DEFAULT 120000,settings_json TEXT NOT NULL DEFAULT '{}',updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
      binding.prepare("CREATE TRIGGER ledgers_touch_updated AFTER UPDATE ON ledgers WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE ledgers SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("CREATE TRIGGER accounts_touch_updated AFTER UPDATE ON accounts WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE accounts SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("CREATE TRIGGER installments_touch_updated AFTER UPDATE ON installments WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE installments SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("CREATE TRIGGER subscriptions_touch_updated AFTER UPDATE ON subscriptions WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE subscriptions SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("CREATE TRIGGER savings_goals_touch_updated AFTER UPDATE ON savings_goals WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE savings_goals SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END"),
      binding.prepare("INSERT OR IGNORE INTO app_meta(key,value) VALUES('installation_id',lower(hex(randomblob(16))))"),
      binding.prepare("UPDATE app_meta SET value='19' WHERE key='schema_version'"),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "17") {
    const oldTableExists = await tableExists(binding, "subscriptions_v17");
    const currentTableExists = await tableExists(binding, "subscriptions");
    if (currentTableExists && !oldTableExists && !(await tableHasColumn(binding, "subscriptions", "category_dynamic"))) {
      await binding.prepare("ALTER TABLE subscriptions RENAME TO subscriptions_v17").run();
    }
    await binding
      .prepare(
        "CREATE TABLE IF NOT EXISTS subscriptions(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,amount INTEGER NOT NULL,account_id INTEGER NOT NULL REFERENCES accounts(id),cycle TEXT NOT NULL CHECK(cycle IN ('每月','每季','每年')),category TEXT NOT NULL DEFAULT '娱乐',next_charge_date TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,ledger_id INTEGER NOT NULL DEFAULT 1,category_dynamic TEXT,is_paused INTEGER NOT NULL DEFAULT 0)",
      )
      .run();
    if (await tableExists(binding, "subscriptions_v17")) {
      await binding
        .prepare(
          "INSERT OR IGNORE INTO subscriptions(id,name,amount,account_id,cycle,category,next_charge_date,created_at,ledger_id,category_dynamic) SELECT id,name,amount,account_id,cycle,category,next_charge_date,created_at,ledger_id,category_dynamic FROM subscriptions_v17",
        )
        .run();
      await binding.prepare("DROP TABLE IF EXISTS subscriptions_v17").run();
    }
    await binding
      .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
      .bind("18")
      .run();
    return initializeDb(binding);
  }
  if (version?.value === "16") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE income_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,name TEXT NOT NULL,icon TEXT NOT NULL DEFAULT '💰',color TEXT NOT NULL DEFAULT '#78a98c',builtin_key TEXT,is_system INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,sort_order INTEGER NOT NULL DEFAULT 0,parent_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX income_categories_name_unique ON income_categories(ledger_id,name)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX income_categories_builtin_unique ON income_categories(ledger_id,builtin_key) WHERE builtin_key IS NOT NULL",
      ),
      binding.prepare(
        "INSERT INTO income_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'薪资发放','💼','#4f9b78','薪资发放',1,10 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO income_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'理财收益','📈','#78b899','理财收益',1,20 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO income_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'兼职外快','🧧','#d19a5d','兼职外快',1,30 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO income_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'其它收入','🎁','#8f91b8','其它收入',1,40 FROM ledgers",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN income_category_dynamic TEXT",
      ),
      binding.prepare(
        "UPDATE transactions SET income_category_dynamic=income_category WHERE income_category_dynamic IS NULL",
      ),
      binding.prepare(
        "CREATE TRIGGER transactions_income_category_dynamic_insert AFTER INSERT ON transactions WHEN NEW.income_category_dynamic IS NULL AND NEW.income_category IS NOT NULL BEGIN UPDATE transactions SET income_category_dynamic=COALESCE((SELECT name FROM income_categories WHERE ledger_id=NEW.ledger_id AND builtin_key=NEW.income_category),NEW.income_category) WHERE id=NEW.id; END",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='17' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "15") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE expense_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,name TEXT NOT NULL,icon TEXT NOT NULL DEFAULT '📦',color TEXT NOT NULL DEFAULT '#8f91b8',builtin_key TEXT,is_system INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,sort_order INTEGER NOT NULL DEFAULT 0,parent_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX expense_categories_name_unique ON expense_categories(ledger_id,name)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX expense_categories_builtin_unique ON expense_categories(ledger_id,builtin_key) WHERE builtin_key IS NOT NULL",
      ),
      binding.prepare(
        "INSERT INTO expense_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'餐饮','🍔','#e98565','餐饮',1,10 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO expense_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'交通','🚇','#84a28d','交通',1,20 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO expense_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'购物','🛍️','#c98fa7','购物',1,30 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO expense_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'咖啡','☕','#ae8566','咖啡',1,40 FROM ledgers",
      ),
      binding.prepare(
        "INSERT INTO expense_categories(ledger_id,name,icon,color,builtin_key,is_system,sort_order) SELECT id,'娱乐','🎮','#858cbd','娱乐',1,50 FROM ledgers",
      ),
      binding.prepare("ALTER TABLE transactions ADD COLUMN category_dynamic TEXT"),
      binding.prepare(
        "UPDATE transactions SET category_dynamic=category WHERE category_dynamic IS NULL",
      ),
      binding.prepare("ALTER TABLE subscriptions ADD COLUMN category_dynamic TEXT"),
      binding.prepare(
        "UPDATE subscriptions SET category_dynamic=category WHERE category_dynamic IS NULL",
      ),
      binding.prepare(
        "CREATE TRIGGER transactions_category_dynamic_insert AFTER INSERT ON transactions WHEN NEW.category_dynamic IS NULL AND NEW.category IS NOT NULL BEGIN UPDATE transactions SET category_dynamic=COALESCE((SELECT name FROM expense_categories WHERE ledger_id=NEW.ledger_id AND builtin_key=NEW.category),NEW.category) WHERE id=NEW.id; END",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='16' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "14") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE digital_assets(id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,name TEXT NOT NULL,asset_type TEXT NOT NULL,purchase_price INTEGER NOT NULL,purchase_date TEXT NOT NULL,lifespan_months INTEGER NOT NULL,residual_rate_bps INTEGER NOT NULL DEFAULT 0,heat_level TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE INDEX digital_assets_ledger_idx ON digital_assets(ledger_id,id)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='15' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "13") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE economic_settings(ledger_id INTEGER PRIMARY KEY,inflation_bps INTEGER NOT NULL DEFAULT 250,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "INSERT INTO economic_settings(ledger_id) SELECT id FROM ledgers",
      ),
      binding.prepare("ALTER TABLE transactions ADD COLUMN crdt_id TEXT"),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN updated_at TEXT",
      ),
      binding.prepare(
        "UPDATE transactions SET crdt_id='neo-local:'||id,updated_at=COALESCE(created_at,CURRENT_TIMESTAMP) WHERE crdt_id IS NULL OR updated_at IS NULL",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX transactions_crdt_id_unique ON transactions(crdt_id) WHERE crdt_id IS NOT NULL",
      ),
      binding.prepare(
        "CREATE TABLE crdt_tombstones(crdt_id TEXT PRIMARY KEY,ledger_id INTEGER NOT NULL,deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE TABLE peer_signals(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL,from_node TEXT NOT NULL,to_node TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE INDEX peer_signals_route_idx ON peer_signals(room,to_node,id)",
      ),
      binding.prepare(
        "CREATE TRIGGER transactions_crdt_insert AFTER INSERT ON transactions WHEN NEW.crdt_id IS NULL BEGIN UPDATE transactions SET crdt_id='neo-'||lower(hex(randomblob(8)))||':'||NEW.id,updated_at=CURRENT_TIMESTAMP WHERE id=NEW.id; END",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='14' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "12") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE fire_settings(ledger_id INTEGER PRIMARY KEY,monthly_expense INTEGER NOT NULL DEFAULT 1200000,annual_return_bps INTEGER NOT NULL DEFAULT 500,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "INSERT INTO fire_settings(ledger_id) SELECT id FROM ledgers",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='13' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }
  if (version?.value === "11") {
    await binding.batch([
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN asset_class TEXT NOT NULL DEFAULT '现金流'",
      ),
      binding.prepare(
        "UPDATE accounts SET asset_class=CASE WHEN is_investment=1 THEN '风险进攻' WHEN name LIKE '%银行%' OR name LIKE '%存款%' THEN '固收防守' ELSE '现金流' END WHERE type='资产'",
      ),
      binding.prepare(
        "CREATE TABLE pending_transactions(id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,raw_text TEXT NOT NULL,title TEXT NOT NULL,amount INTEGER NOT NULL,type TEXT NOT NULL,account_id INTEGER NOT NULL REFERENCES accounts(id),currency TEXT NOT NULL DEFAULT 'CNY',occurred_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT '待确认',balance_applied INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE TABLE system_notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,title TEXT NOT NULL,message TEXT NOT NULL,read INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare("ALTER TABLE transactions ADD COLUMN offline_id TEXT"),
      binding.prepare(
        "CREATE UNIQUE INDEX transactions_offline_id_unique ON transactions(offline_id) WHERE offline_id IS NOT NULL",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='12' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "10") {
    await binding.batch([
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN is_side_hustle INTEGER NOT NULL DEFAULT 0",
      ),
      binding.prepare(
        "CREATE TABLE side_hustle_deductions (id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,transaction_id INTEGER NOT NULL REFERENCES transactions(id),amount INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '副业经营成本',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX side_hustle_deduction_transaction_unique ON side_hustle_deductions(transaction_id)",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='11' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "9") {
    await binding.batch([
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN installment_id INTEGER",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN installment_number INTEGER",
      ),
      binding.prepare(
        "CREATE TABLE installments (id INTEGER PRIMARY KEY AUTOINCREMENT,ledger_id INTEGER NOT NULL DEFAULT 1,name TEXT NOT NULL,total_amount INTEGER NOT NULL,periods INTEGER NOT NULL,paid_periods INTEGER NOT NULL DEFAULT 0,fee_amount INTEGER NOT NULL DEFAULT 0,account_id INTEGER NOT NULL REFERENCES accounts(id),start_month TEXT NOT NULL,charge_day INTEGER NOT NULL DEFAULT 1,currency TEXT NOT NULL DEFAULT 'CNY',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "CREATE UNIQUE INDEX installments_transaction_unique ON transactions(installment_id,installment_number) WHERE installment_id IS NOT NULL",
      ),
      binding.prepare(
        "CREATE TABLE achievements (ledger_id INTEGER NOT NULL DEFAULT 1,code TEXT NOT NULL,unlocked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(ledger_id,code))",
      ),
      binding.prepare(
        "UPDATE app_meta SET value='10' WHERE key='schema_version'",
      ),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "8") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, ledger_id INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '👤', is_me INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "INSERT INTO members (ledger_id,name,icon,is_me) SELECT id,'我','🧑',1 FROM ledgers",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN paid_by_member_id INTEGER",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN split_with_member_id INTEGER",
      ),
      binding.prepare("ALTER TABLE transactions ADD COLUMN split_mode TEXT"),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN my_share_percent INTEGER NOT NULL DEFAULT 100",
      ),
      binding
        .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
        .bind("9"),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "7") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE app_preferences (id INTEGER PRIMARY KEY, theme TEXT NOT NULL DEFAULT 'cream', lock_enabled INTEGER NOT NULL DEFAULT 0, pin_hash TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "INSERT INTO app_preferences (id,theme,lock_enabled) VALUES (1,'cream',0)",
      ),
      binding
        .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
        .bind("8"),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "6") {
    await binding.batch([
      binding.prepare(
        "CREATE TABLE ledgers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '🏠', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding.prepare(
        "INSERT INTO ledgers (id,name,icon) VALUES (1,'日常生活账本','🏠')",
      ),
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN ledger_id INTEGER NOT NULL DEFAULT 1",
      ),
      binding.prepare(
        "ALTER TABLE transactions ADD COLUMN ledger_id INTEGER NOT NULL DEFAULT 1",
      ),
      binding.prepare(
        "ALTER TABLE subscriptions ADD COLUMN ledger_id INTEGER NOT NULL DEFAULT 1",
      ),
      binding.prepare(
        "ALTER TABLE category_budgets RENAME TO category_budgets_v6",
      ),
      binding.prepare(
        "CREATE TABLE category_budgets (ledger_id INTEGER NOT NULL DEFAULT 1, category TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(ledger_id,category))",
      ),
      binding.prepare(
        "INSERT INTO category_budgets (ledger_id,category,amount,updated_at) SELECT 1,category,amount,updated_at FROM category_budgets_v6",
      ),
      binding.prepare("DROP TABLE category_budgets_v6"),
      binding.prepare(
        "CREATE TABLE savings_goals (id INTEGER PRIMARY KEY AUTOINCREMENT, ledger_id INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL, target_amount INTEGER NOT NULL, saved_amount INTEGER NOT NULL DEFAULT 0, deadline TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '🌟', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
      ),
      binding
        .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
        .bind("7"),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "5") {
    await binding.batch([
      binding.prepare(
        `CREATE TABLE category_budgets (category TEXT PRIMARY KEY, amount INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      ),
      binding.prepare(
        `CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, amount INTEGER NOT NULL, account_id INTEGER NOT NULL REFERENCES accounts(id), cycle TEXT NOT NULL CHECK(cycle IN ('每月','每季','每年')), category TEXT NOT NULL DEFAULT '娱乐', next_charge_date TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, is_paused INTEGER NOT NULL DEFAULT 0)`,
      ),
      binding.prepare(
        "INSERT INTO category_budgets (category,amount) VALUES ('餐饮',0),('交通',0),('购物',0),('咖啡',30000),('娱乐',50000)",
      ),
      binding
        .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
        .bind("6"),
    ]);
    return initializeDb(binding);
  }

  if (version?.value === "4") {
    await binding.batch([
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN is_investment INTEGER NOT NULL DEFAULT 0",
      ),
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN initial_balance INTEGER NOT NULL DEFAULT 0",
      ),
      binding.prepare(
        "ALTER TABLE accounts ADD COLUMN cumulative_income INTEGER NOT NULL DEFAULT 0",
      ),
      binding.prepare(`CREATE TABLE transactions_v5 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, amount INTEGER NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('支出','收入')),
        mood TEXT CHECK (mood IN ('悦己','刚需','冲动')),
        category TEXT CHECK (category IN ('餐饮','交通','购物','咖啡','娱乐')),
        income_category TEXT CHECK (income_category IN ('薪资发放','理财收益','兼职外快','其它收入')),
        account_id INTEGER NOT NULL REFERENCES accounts(id),
        occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`),
      binding.prepare(`INSERT INTO transactions_v5 (id,title,amount,type,mood,category,income_category,account_id,occurred_at,created_at)
        SELECT id,title,amount,type,
          CASE WHEN type='支出' THEN mood ELSE NULL END,
          CASE WHEN type='支出' THEN category ELSE NULL END,
          CASE WHEN type='收入' THEN '其它收入' ELSE NULL END,
          account_id,occurred_at,created_at FROM transactions`),
      binding.prepare("DROP TABLE transactions"),
      binding.prepare("ALTER TABLE transactions_v5 RENAME TO transactions"),
      binding.prepare(`INSERT INTO accounts (name,type,current_balance,icon,is_investment,initial_balance,cumulative_income)
        VALUES ('招商银行理财卡/基金账户','资产',3000000,'📈',1,3000000,0)`),
      binding
        .prepare("UPDATE app_meta SET value=? WHERE key='schema_version'")
        .bind("5"),
    ]);
    return initializeDb(binding);
  }

  await binding.batch([
    binding.prepare("DROP TABLE IF EXISTS subscriptions"),
    binding.prepare("DROP TABLE IF EXISTS category_budgets"),
    binding.prepare("DROP TABLE IF EXISTS transactions"),
    binding.prepare("DROP TABLE IF EXISTS expenses"),
    binding.prepare("DROP TABLE IF EXISTS accounts"),
    binding.prepare("DROP TABLE IF EXISTS budget_settings"),
    binding.prepare(`CREATE TABLE accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('资产','负债')),
      current_balance INTEGER NOT NULL DEFAULT 0, bill_day INTEGER, repayment_day INTEGER, icon TEXT NOT NULL DEFAULT '💳',
      is_investment INTEGER NOT NULL DEFAULT 0, initial_balance INTEGER NOT NULL DEFAULT 0,
      cumulative_income INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`),
    binding.prepare(`CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, amount INTEGER NOT NULL, type TEXT NOT NULL CHECK(type IN ('支出','收入')),
      mood TEXT CHECK(mood IN ('悦己','刚需','冲动')), category TEXT CHECK(category IN ('餐饮','交通','购物','咖啡','娱乐')),
      income_category TEXT CHECK(income_category IN ('薪资发放','理财收益','兼职外快','其它收入')),
      account_id INTEGER NOT NULL REFERENCES accounts(id), occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`),
    binding.prepare(
      "CREATE TABLE budget_settings (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE TABLE category_budgets (category TEXT PRIMARY KEY, amount INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, amount INTEGER NOT NULL, account_id INTEGER NOT NULL REFERENCES accounts(id), cycle TEXT NOT NULL CHECK(cycle IN ('每月','每季','每年')), category TEXT NOT NULL DEFAULT '娱乐', next_charge_date TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, is_paused INTEGER NOT NULL DEFAULT 0)",
    ),
    binding.prepare(
      "INSERT INTO budget_settings VALUES (1,500000,CURRENT_TIMESTAMP)",
    ),
    binding.prepare(
      "INSERT INTO category_budgets (category,amount) VALUES ('餐饮',0),('交通',0),('购物',0),('咖啡',30000),('娱乐',50000)",
    ),
    // Fresh installations start blank. A single zero-balance account gives
    // first-run users a valid target without presenting invented wealth.
    binding.prepare(
      "INSERT INTO accounts (name,type,current_balance,icon,initial_balance) VALUES ('现金账户','资产',0,'💰',0)",
    ),
    binding
      .prepare("INSERT OR REPLACE INTO app_meta VALUES ('schema_version',?)")
      .bind("6"),
  ]);
  return initializeDb(binding);
}


export async function ensureDb() {
  const binding = getDbBinding();
  if (ensuredDbBindings.has(binding)) return;
  let pending = ensureDbInFlight.get(binding);
  if (!pending) {
    pending = initializeDb(binding);
    ensureDbInFlight.set(binding, pending);
  }
  try {
    await pending;
  } finally {
    if (ensureDbInFlight.get(binding) === pending) ensureDbInFlight.delete(binding);
  }
}

export async function processDueSubscriptions(ledgerId?: number) {
  await ensureDb();
  const binding = getDbBinding();
  const timezone = "Asia/Shanghai";
  const today = dateKeyInZone(new Date(), timezone);
  const due = await binding
    .prepare(
      "SELECT * FROM subscriptions WHERE is_paused=0 AND next_charge_date <= ? AND (? IS NULL OR ledger_id=?) ORDER BY next_charge_date",
    )
    .bind(today, ledgerId ?? null, ledgerId ?? null)
    .all<{
      id: number;
      name: string;
      amount: number;
      account_id: number;
      cycle: string;
      category: string;
      category_dynamic: string | null;
      next_charge_date: string;
    }>();
  for (const item of due.results) {
    let chargeDate = item.next_charge_date;
    while (chargeDate <= today) {
      const occurrenceKey = `subscription:${item.id}:${chargeDate}`;
      const claimed = await binding
        .prepare("INSERT INTO scheduled_occurrences(occurrence_key,ledger_id,source_type,source_id) VALUES(?,(SELECT ledger_id FROM subscriptions WHERE id=?),'subscription',?) ON CONFLICT(occurrence_key) DO UPDATE SET status='处理中',created_at=CURRENT_TIMESTAMP,completed_at=NULL WHERE scheduled_occurrences.status='失败'")
        .bind(occurrenceKey, item.id, item.id)
        .run();
      const nextDate = nextRecurringDate(chargeDate, item.cycle);
      if (Number(claimed.meta.changes || 0) > 0) {
        try {
          await binding.batch([
            binding
              .prepare("INSERT INTO transactions (ledger_id,title,amount,type,mood,category,category_dynamic,account_id,occurred_at,currency,original_amount,original_currency,exchange_rate_micros,original_timezone,occurrence_key) VALUES ((SELECT ledger_id FROM subscriptions WHERE id=?),?,?,'支出','刚需',?,?,?,?,(SELECT currency FROM accounts WHERE id=?),?,(SELECT currency FROM accounts WHERE id=?),1000000,?,?)")
              .bind(item.id, `自动续费 · ${item.name}`, item.amount, item.category, item.category_dynamic ?? item.category, item.account_id, localDateTimeToUtc(`${chargeDate} 00:00:00`, timezone), item.account_id, item.amount, item.account_id, timezone, occurrenceKey),
            binding.prepare("UPDATE accounts SET current_balance=current_balance-? WHERE id=?").bind(item.amount, item.account_id),
            binding.prepare("UPDATE subscriptions SET next_charge_date=? WHERE id=? AND next_charge_date=?").bind(nextDate, item.id, chargeDate),
            binding.prepare("UPDATE scheduled_occurrences SET status='完成',completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE occurrence_key=?").bind(occurrenceKey),
          ]);
        } catch (error) {
          const message = error instanceof Error ? error.message : "自动续费执行失败";
          await binding.batch([
            binding.prepare("UPDATE scheduled_occurrences SET status='失败' WHERE occurrence_key=? AND status='处理中'").bind(occurrenceKey),
            binding.prepare("INSERT INTO system_notifications(ledger_id,title,message) SELECT ledger_id,'自动续费未扣款',? FROM subscriptions WHERE id=? AND NOT EXISTS(SELECT 1 FROM system_notifications WHERE ledger_id=subscriptions.ledger_id AND title='自动续费未扣款' AND message=? AND read=0)").bind(`${item.name}：${message}`, item.id, `${item.name}：${message}`),
          ]);
        }
      }
      chargeDate = nextDate;
    }
  }
}

export async function processDueRecurringTasks(ledgerId?: number) {
  await ensureDb();
  const binding = getDbBinding();
  const timezone = "Asia/Shanghai";
  const today = dateKeyInZone(new Date(), timezone);
  const due = await binding
    .prepare("SELECT * FROM recurring_tasks WHERE is_paused=0 AND next_run_date<=? AND (? IS NULL OR ledger_id=?) ORDER BY next_run_date,id LIMIT 500")
    .bind(today, ledgerId ?? null, ledgerId ?? null)
    .all<{
      id: number;
      ledger_id: number;
      name: string;
      amount: number;
      type: "支出" | "收入";
      account_id: number;
      cycle: string;
      category: string;
      category_dynamic: string;
      next_run_date: string;
    }>();
  for (const item of due.results) {
    let runDate = item.next_run_date;
    let guard = 0;
    while (runDate <= today && guard++ < 10_000) {
      const occurrenceKey = `recurring-task:${item.id}:${runDate}`;
      const claimed = await binding.prepare(
        "INSERT INTO scheduled_occurrences(occurrence_key,ledger_id,source_type,source_id) VALUES(?,?,'recurring-task',?) ON CONFLICT(occurrence_key) DO UPDATE SET status='处理中',created_at=CURRENT_TIMESTAMP,completed_at=NULL WHERE scheduled_occurrences.status='失败'",
      ).bind(occurrenceKey, item.ledger_id, item.id).run();
      const nextDate = nextRecurringTaskDate(runDate, item.cycle);
      if (Number(claimed.meta.changes || 0) > 0) {
        const account = await binding.prepare(
          "SELECT currency FROM accounts WHERE id=? AND ledger_id=? AND is_active=1 AND type='资产'",
        ).bind(item.account_id, item.ledger_id).first<{ currency: string }>();
        if (!account) {
          const message = `${item.name}（${runDate}）：关联账户已停用或不存在`;
          await binding.batch([
            binding.prepare("UPDATE scheduled_occurrences SET status='失败' WHERE occurrence_key=?").bind(occurrenceKey),
            binding.prepare("INSERT INTO system_notifications(ledger_id,title,message) SELECT ?, '周期记账未完成', ? WHERE NOT EXISTS(SELECT 1 FROM system_notifications WHERE ledger_id=? AND title='周期记账未完成' AND message=?)").bind(item.ledger_id, message, item.ledger_id, message),
          ]);
          break;
        }
        const delta = item.type === "收入" ? item.amount : -item.amount;
        try {
          await binding.batch([
            binding.prepare("INSERT INTO transactions(ledger_id,title,amount,type,mood,category,category_dynamic,income_category,income_category_dynamic,account_id,currency,original_amount,original_currency,exchange_rate_micros,original_timezone,occurrence_key,occurred_at) VALUES(?,?,?,?,'刚需',?,?,?,?,?,?,?,?,1000000,?,?,?)")
              .bind(item.ledger_id, `周期记账 · ${item.name}`, item.amount, item.type, item.type === "支出" ? item.category : null, item.type === "支出" ? item.category_dynamic : null, item.type === "收入" ? item.category : null, item.type === "收入" ? item.category_dynamic : null, item.account_id, account.currency, item.amount, account.currency, timezone, occurrenceKey, localDateTimeToUtc(`${runDate} 00:00:00`, timezone)),
            binding.prepare("UPDATE accounts SET current_balance=current_balance+? WHERE id=? AND ledger_id=?").bind(delta, item.account_id, item.ledger_id),
            binding.prepare("UPDATE recurring_tasks SET next_run_date=? WHERE id=? AND next_run_date=?").bind(nextDate, item.id, runDate),
            binding.prepare("UPDATE scheduled_occurrences SET status='完成',completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE occurrence_key=?").bind(occurrenceKey),
          ]);
        } catch (error) {
          const message = error instanceof Error ? error.message : "周期记账未完成";
          await binding.batch([
            binding.prepare("UPDATE scheduled_occurrences SET status='失败' WHERE occurrence_key=? AND status='处理中'").bind(occurrenceKey),
            binding.prepare("INSERT INTO system_notifications(ledger_id,title,message) SELECT ?, '周期记账未完成', ? WHERE NOT EXISTS(SELECT 1 FROM system_notifications WHERE ledger_id=? AND title='周期记账未完成' AND message=? AND read=0)").bind(item.ledger_id, `${item.name}（${runDate}）：${message}`, item.ledger_id, `${item.name}（${runDate}）：${message}`),
          ]);
          break;
        }
      }
      runDate = nextDate;
    }
  }
  const horizon = new Date(`${today}T12:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + 30);
  const upcoming = await binding.prepare(
    "SELECT id,ledger_id,name,next_run_date,reminder_days FROM recurring_tasks WHERE is_paused=0 AND reminder_days>0 AND next_run_date>? AND next_run_date<=? AND (? IS NULL OR ledger_id=?) ORDER BY next_run_date,id LIMIT 500",
  ).bind(today, horizon.toISOString().slice(0, 10), ledgerId ?? null, ledgerId ?? null).all<{
    id: number;
    ledger_id: number;
    name: string;
    next_run_date: string;
    reminder_days: number;
  }>();
  for (const item of upcoming.results) {
    const reminderThreshold = new Date(`${today}T12:00:00Z`);
    reminderThreshold.setUTCDate(reminderThreshold.getUTCDate() + item.reminder_days);
    if (item.next_run_date > reminderThreshold.toISOString().slice(0, 10)) continue;
    const key = `recurring-task-reminder:${item.id}:${item.next_run_date}`;
    const message = `${item.name} 将于 ${item.next_run_date} 自动记账`;
    await binding.batch([
      binding.prepare("INSERT OR IGNORE INTO scheduled_occurrences(occurrence_key,ledger_id,source_type,source_id,status,completed_at) VALUES(?,?,'recurring-task-reminder',?,'完成',strftime('%Y-%m-%dT%H:%M:%fZ','now'))").bind(key, item.ledger_id, item.id),
      binding.prepare("INSERT INTO system_notifications(ledger_id,title,message) SELECT ?, '周期记账提醒', ? WHERE changes()>0").bind(item.ledger_id, message),
    ]);
  }
}

export async function processDueInstallments(ledgerId?: number) {
  await ensureDb();
  const db = getDbBinding(),
    timezone = "Asia/Shanghai",
    today = dateKeyInZone(new Date(), timezone),
    [todayYear, todayMonth, todayDay] = today.split("-").map(Number);
  const rows = await db
    .prepare(
      "SELECT i.*,a.type account_type,a.currency account_currency,pa.currency payment_currency FROM installments i JOIN accounts a ON a.id=i.account_id LEFT JOIN accounts pa ON pa.id=i.payment_account_id WHERE i.paid_periods<i.periods AND (? IS NULL OR i.ledger_id=?) ORDER BY i.id",
    )
    .bind(ledgerId ?? null, ledgerId ?? null)
    .all<{
      id: number;
      ledger_id: number;
      name: string;
      total_amount: number;
      periods: number;
      paid_periods: number;
      fee_amount: number;
      account_id: number;
      start_month: string;
      charge_day: number;
      currency: string;
      account_type: string;
      account_currency: string;
      payment_account_id: number | null;
      payment_currency: string | null;
    }>();
  for (const item of rows.results) {
    const [year, month] = item.start_month.split("-").map(Number);
    const elapsed =
      (todayYear - year) * 12 + (todayMonth - month);
    const duePeriods = Math.min(
      item.periods,
      Math.max(0, elapsed + (todayDay >= item.charge_day ? 1 : 0)),
    );
    for (
      let installmentNumber = item.paid_periods + 1;
      installmentNumber <= duePeriods;
      installmentNumber++
    ) {
      const grand = item.total_amount + item.fee_amount,
        base = Math.floor(grand / item.periods),
        amount =
          installmentNumber === item.periods
            ? grand - base * (item.periods - 1)
            : base;
      const paymentAccountId = item.account_type === "负债" ? item.payment_account_id : item.account_id;
      if (!paymentAccountId || (item.account_type === "负债" && item.payment_currency !== item.account_currency))
        continue;
      const occurrenceKey = `installment:${item.id}:${installmentNumber}`;
      const claimed = await db
        .prepare("INSERT INTO scheduled_occurrences(occurrence_key,ledger_id,source_type,source_id) VALUES(?,?,'installment',?) ON CONFLICT(occurrence_key) DO UPDATE SET status='处理中',created_at=CURRENT_TIMESTAMP,completed_at=NULL WHERE scheduled_occurrences.status='失败'")
        .bind(occurrenceKey, item.ledger_id, item.id)
        .run();
      if (Number(claimed.meta.changes || 0) === 0) continue;
      try {
        await db.batch([
          db.prepare("INSERT INTO account_transfers(uuid,ledger_id,kind,from_account_id,to_account_id,amount,currency,target_type,target_id,occurrence_key,occurred_at,original_timezone,note) VALUES(lower(hex(randomblob(16))),?,?,?,?,?,?,?,?,?,?,?,?)")
            .bind(item.ledger_id, "分期还款", paymentAccountId, item.account_type === "负债" ? item.account_id : null, amount, item.currency, "installment", item.id, occurrenceKey, new Date().toISOString(), timezone, `${item.name} 第${installmentNumber}期`),
          db.prepare("INSERT INTO transactions (ledger_id,title,amount,type,mood,category,category_dynamic,account_id,currency,original_amount,original_currency,exchange_rate_micros,original_timezone,installment_id,installment_number,occurrence_key,occurred_at) VALUES (?,?,?,'支出','刚需','购物','购物',?,?,?,?,1000000,?,?,?,?,?)")
            .bind(item.ledger_id, `分期还款 · ${item.name} · ${item.periods}分之${installmentNumber}期`, amount, paymentAccountId, item.currency, amount, item.currency, timezone, item.id, installmentNumber, occurrenceKey, new Date().toISOString()),
          db.prepare("UPDATE installments SET paid_periods=? WHERE id=? AND paid_periods<?").bind(installmentNumber, item.id, installmentNumber),
          db.prepare("UPDATE scheduled_occurrences SET status='完成',completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE occurrence_key=?").bind(occurrenceKey),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : "自动还款执行失败";
        await db.batch([
          db.prepare("UPDATE scheduled_occurrences SET status='失败' WHERE occurrence_key=? AND status='处理中'").bind(occurrenceKey),
          db.prepare("INSERT INTO system_notifications(ledger_id,title,message) SELECT ?,'分期自动还款未完成',? WHERE NOT EXISTS(SELECT 1 FROM system_notifications WHERE ledger_id=? AND title='分期自动还款未完成' AND message=? AND read=0)").bind(item.ledger_id, `${item.name} 第${installmentNumber}期：${message}`, item.ledger_id, `${item.name} 第${installmentNumber}期：${message}`),
        ]);
      }
    }
  }
}

export async function evaluateAchievements(ledgerId: number) {
  await ensureDb();
  const db = getDbBinding(),
    now = new Date(),
    codes: string[] = [];
  const coffee = await db
    .prepare(
      "SELECT COUNT(*) count FROM transactions WHERE ledger_id=? AND type='支出' AND category='咖啡' AND date(occurred_at)>=date('now','-6 days')",
    )
    .bind(ledgerId)
    .first<{ count: number }>();
  const history = await db
    .prepare(
      "SELECT COUNT(*) count FROM transactions WHERE ledger_id=? AND date(occurred_at)<=date('now','-6 days')",
    )
    .bind(ledgerId)
    .first<{ count: number }>();
  if ((history?.count ?? 0) > 0 && (coffee?.count ?? 0) === 0)
    codes.push("coffee_knight");
  if (now.getUTCDate() > 15) {
    const impulse = await db
      .prepare(
        "SELECT COUNT(*) count FROM transactions WHERE ledger_id=? AND type='支出' AND mood='冲动' AND strftime('%Y-%m',occurred_at)=strftime('%Y-%m','now')",
      )
      .bind(ledgerId)
      .first<{ count: number }>();
    const monthRows = await db
      .prepare(
        "SELECT COUNT(*) count FROM transactions WHERE ledger_id=? AND strftime('%Y-%m',occurred_at)=strftime('%Y-%m','now')",
      )
      .bind(ledgerId)
      .first<{ count: number }>();
    if ((monthRows?.count ?? 0) > 0 && (impulse?.count ?? 0) === 0)
      codes.push("temptation_fighter");
  }
  const streak = await db
    .prepare(
      "SELECT COUNT(DISTINCT date(occurred_at)) count FROM transactions WHERE ledger_id=? AND date(occurred_at)>=date('now','-29 days')",
    )
    .bind(ledgerId)
    .first<{ count: number }>();
  if ((streak?.count ?? 0) >= 30) codes.push("full_revive");

  const [
    lifetime,
    month,
    recent,
    accountStats,
    budgetRow,
    digitalStats,
    goalStats,
  ] = await Promise.all([
    db
      .prepare(
        "SELECT COUNT(*) total,SUM(CASE WHEN type='收入' THEN 1 ELSE 0 END) incomeCount,COUNT(DISTINCT CASE WHEN type='收入' THEN COALESCE(income_category_dynamic,income_category) END) incomeSources,COUNT(DISTINCT CASE WHEN type='支出' THEN COALESCE(category_dynamic,category) END) expenseCategories,SUM(CASE WHEN type='收入' AND is_side_hustle=1 THEN 1 ELSE 0 END) sideHustleIncome,SUM(CASE WHEN CAST(strftime('%H',occurred_at,'+8 hours') AS INTEGER) BETWEEN 5 AND 7 THEN 1 ELSE 0 END) dawnEntries,SUM(CASE WHEN CAST(strftime('%H',occurred_at,'+8 hours') AS INTEGER) BETWEEN 0 AND 4 THEN 1 ELSE 0 END) midnightEntries FROM transactions WHERE ledger_id=?",
      )
      .bind(ledgerId)
      .first<{
        total: number;
        incomeCount: number;
        incomeSources: number;
        expenseCategories: number;
        sideHustleIncome: number;
        dawnEntries: number;
        midnightEntries: number;
      }>(),
    db
      .prepare(
        "SELECT COUNT(*) monthCount,SUM(CASE WHEN type='收入' THEN amount ELSE 0 END) monthIncome,SUM(CASE WHEN type='支出' THEN amount ELSE 0 END) monthExpense FROM transactions WHERE ledger_id=? AND strftime('%Y-%m',occurred_at)=strftime('%Y-%m','now')",
      )
      .bind(ledgerId)
      .first<{
        monthCount: number;
        monthIncome: number;
        monthExpense: number;
      }>(),
    db
      .prepare(
        "SELECT COUNT(*) recentCount,SUM(CASE WHEN type='支出' AND mood='冲动' THEN 1 ELSE 0 END) recentImpulse,SUM(CASE WHEN type='支出' THEN amount ELSE 0 END) recentExpense FROM transactions WHERE ledger_id=? AND date(occurred_at)>=date('now','-6 days')",
      )
      .bind(ledgerId)
      .first<{
        recentCount: number;
        recentImpulse: number;
        recentExpense: number;
      }>(),
    db
      .prepare(
        "SELECT COUNT(*) accountCount,SUM(CASE WHEN type='负债' THEN 1 ELSE 0 END) liabilityCount,SUM(CASE WHEN type='负债' AND current_balance<=0 THEN 1 ELSE 0 END) clearedLiabilities,SUM(CASE WHEN is_investment=1 THEN 1 ELSE 0 END) investmentCount FROM accounts WHERE ledger_id=?",
      )
      .bind(ledgerId)
      .first<{
        accountCount: number;
        liabilityCount: number;
        clearedLiabilities: number;
        investmentCount: number;
      }>(),
    db
      .prepare("SELECT amount FROM budget_settings WHERE id=?")
      .bind(ledgerId)
      .first<{ amount: number }>(),
    db
      .prepare("SELECT COUNT(*) count FROM digital_assets WHERE ledger_id=?")
      .bind(ledgerId)
      .first<{ count: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) count,SUM(CASE WHEN saved_amount>=target_amount THEN 1 ELSE 0 END) completed FROM savings_goals WHERE ledger_id=?",
      )
      .bind(ledgerId)
      .first<{ count: number; completed: number }>(),
  ]);
  const total = Number(lifetime?.total ?? 0),
    incomeCount = Number(lifetime?.incomeCount ?? 0),
    incomeSources = Number(lifetime?.incomeSources ?? 0),
    monthIncome = Number(month?.monthIncome ?? 0),
    monthExpense = Number(month?.monthExpense ?? 0),
    budget = Number(budgetRow?.amount ?? 0);
  if (total >= 1) codes.push("first_spark");
  if (total >= 50) codes.push("ledger_regular");
  if (total >= 100) codes.push("century_club");
  if (total >= 365) codes.push("ledger_legend");
  if (incomeCount >= 1) codes.push("income_scout");
  if (incomeSources >= 3) codes.push("income_diversifier");
  if (Number(lifetime?.expenseCategories ?? 0) >= 5)
    codes.push("category_explorer");
  if (Number(lifetime?.sideHustleIncome ?? 0) >= 1)
    codes.push("side_hustle_starter");
  if (Number(lifetime?.dawnEntries ?? 0) >= 1)
    codes.push("dawn_bookkeeper");
  if (Number(lifetime?.midnightEntries ?? 0) >= 1)
    codes.push("midnight_witness");
  if ((streak?.count ?? 0) >= 7) codes.push("seven_day_scribe");
  if (monthIncome > monthExpense && monthIncome > 0)
    codes.push("positive_month");
  if (monthIncome > 0 && (monthIncome - monthExpense) / monthIncome >= 0.2)
    codes.push("savings_pilot");
  if (monthIncome > 0 && (monthIncome - monthExpense) / monthIncome >= 0.5)
    codes.push("super_saver");
  if (
    Number(month?.monthCount ?? 0) > 0 &&
    monthExpense > 0 &&
    budget > 0 &&
    monthExpense <= budget
  )
    codes.push("budget_guardian");
  if (Number(accountStats?.accountCount ?? 0) >= 3)
    codes.push("account_architect");
  if (Number(accountStats?.investmentCount ?? 0) >= 1)
    codes.push("investor_awakened");
  if (Number(digitalStats?.count ?? 0) >= 3) codes.push("digital_curator");
  if (Number(goalStats?.count ?? 0) >= 1) codes.push("dream_planter");
  if (Number(goalStats?.completed ?? 0) >= 1) codes.push("wish_fulfilled");
  if (
    Number(recent?.recentCount ?? 0) > 0 &&
    Number(recent?.recentImpulse ?? 0) === 0
  )
    codes.push("mindful_week");
  if (
    Number(recent?.recentCount ?? 0) > 0 &&
    Number(recent?.recentExpense ?? 0) <= 10000
  )
    codes.push("frugal_week");
  if (
    Number(accountStats?.liabilityCount ?? 0) > 0 &&
    Number(accountStats?.clearedLiabilities ?? 0) > 0
  )
    codes.push("debt_tamer");
  if (
    Number(accountStats?.liabilityCount ?? 0) > 0 &&
    Number(accountStats?.clearedLiabilities ?? 0) ===
      Number(accountStats?.liabilityCount ?? 0)
  )
    codes.push("debt_free_hidden");
  for (const code of codes)
    await db
      .prepare(
        "INSERT OR IGNORE INTO achievements(ledger_id,code) VALUES (?,?)",
      )
      .bind(ledgerId, code)
      .run();
  return db
    .prepare(
      "SELECT ledger_id AS ledgerId,code,unlocked_at AS unlockedAt FROM achievements WHERE ledger_id=? ORDER BY unlocked_at",
    )
    .bind(ledgerId)
    .all<{ ledgerId: number; code: string; unlockedAt: string }>();
}
