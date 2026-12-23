import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_ACCOUNTS } from './accounts.ts'

/** 検索と照合のために、全角・半角、大文字・小文字、空白の違いをならす。 */
export const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

// 適用済みの番号を PRAGMA user_version に記録する。リリース後の変更は末尾に足す。
const MIGRATIONS = [
  `
  CREATE TABLE accounts (
    name TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
    statement_line TEXT NOT NULL,
    sort INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE evidences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256 TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    date TEXT,
    amount INTEGER,
    counterparty TEXT,
    note TEXT,
    dismissed_reason TEXT,
    registered_by TEXT NOT NULL CHECK (registered_by IN ('human', 'agent')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    description TEXT NOT NULL,
    counterparty TEXT,
    void_reason TEXT,
    created_by TEXT NOT NULL CHECK (created_by IN ('human', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX transactions_date ON transactions (date);

  CREATE TABLE legs (
    transaction_id INTEGER NOT NULL REFERENCES transactions (id),
    side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
    position INTEGER NOT NULL,
    account TEXT NOT NULL REFERENCES accounts (name),
    amount INTEGER NOT NULL CHECK (amount > 0),
    PRIMARY KEY (transaction_id, side, position)
  ) STRICT;
  CREATE INDEX legs_account ON legs (account);

  CREATE TABLE evidence_links (
    transaction_id INTEGER NOT NULL REFERENCES transactions (id),
    evidence_id INTEGER NOT NULL REFERENCES evidences (id),
    PRIMARY KEY (transaction_id, evidence_id)
  ) STRICT;
  CREATE INDEX evidence_links_evidence ON evidence_links (evidence_id);

  CREATE TABLE sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id),
    kind TEXT NOT NULL,
    external_id TEXT,
    date TEXT,
    amount INTEGER,
    description TEXT,
    occurrence INTEGER NOT NULL,
    detail TEXT,
    id_key TEXT,
    row_key TEXT
  ) STRICT;
  CREATE INDEX sources_transaction ON sources (transaction_id);
  CREATE UNIQUE INDEX sources_id_key ON sources (id_key) WHERE id_key IS NOT NULL;
  CREATE UNIQUE INDEX sources_row_key ON sources (row_key) WHERE id_key IS NULL;
  CREATE INDEX sources_row_key_all ON sources (row_key);

  CREATE TABLE year_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    locked_through_year INTEGER
  ) STRICT;
  INSERT INTO year_lock VALUES (1, NULL);

  CREATE TABLE history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('human', 'agent')),
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL,
    before TEXT,
    after TEXT
  ) STRICT;
  CREATE INDEX history_entity ON history (entity, entity_id);

  CREATE TRIGGER history_no_update BEFORE UPDATE ON history
    BEGIN SELECT RAISE(ABORT, '変更履歴は書き換えられません'); END;
  CREATE TRIGGER history_no_delete BEFORE DELETE ON history
    BEGIN SELECT RAISE(ABORT, '変更履歴は削除できません'); END;
  CREATE TRIGGER evidences_file_immutable
    BEFORE UPDATE OF id, sha256, filename, mime_type, size, registered_by, created_at ON evidences
    BEGIN SELECT RAISE(ABORT, '証憑の元ファイルは変更できません'); END;
  CREATE TRIGGER evidences_no_delete BEFORE DELETE ON evidences
    BEGIN SELECT RAISE(ABORT, '証憑は削除できません'); END;
  CREATE TRIGGER transactions_no_delete BEFORE DELETE ON transactions
    BEGIN SELECT RAISE(ABORT, '取引は削除できません'); END;
  `,
  'ALTER TABLE transactions ADD COLUMN note TEXT',
]

/** DB を開き、未適用のスキーマ変更と初期の勘定科目を反映する。 */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true })
  const db = new DatabaseSync(join(dataDir, 'db.sqlite3'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON')
  db.function('norm', { deterministic: true }, (s) => (s === null ? null : norm(String(s))))

  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  MIGRATIONS.slice(user_version).forEach((sql, i) => {
    db.exec(`BEGIN; ${sql}; PRAGMA user_version = ${user_version + i + 1}; COMMIT`)
  })
  const insert = db.prepare('INSERT OR IGNORE INTO accounts (name, type, statement_line, sort) VALUES (?, ?, ?, ?)')
  DEFAULT_ACCOUNTS.forEach((a, i) => insert.run(a.name, a.type, a.statement_line, i))
  return db
}
