import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const dataDirectory = resolve(process.env.PERSISTENT_DATA_DIR || resolve(projectRoot, 'data'));

export function openDatabase(path = process.env.PAYMENTS_DB_PATH || resolve(dataDirectory, 'control-pagos.sqlite')) {
  const databasePath = resolve(path);
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });

  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  const schema = readFileSync(resolve(projectRoot, 'database', 'schema.sql'), 'utf8');
  db.exec(schema);
  const obligationColumns = new Set(db.prepare('PRAGMA table_info(payment_obligations)').all().map((column) => column.name));
  if (!obligationColumns.has('early_discount_percent')) db.exec('ALTER TABLE payment_obligations ADD COLUMN early_discount_percent INTEGER NOT NULL DEFAULT 0');
  if (!obligationColumns.has('early_discount_deadline')) db.exec('ALTER TABLE payment_obligations ADD COLUMN early_discount_deadline TEXT');
  const studentColumns = new Set(db.prepare('PRAGMA table_info(students)').all().map((column) => column.name));
  if (!studentColumns.has('concept')) {
    db.exec("ALTER TABLE students ADD COLUMN concept TEXT NOT NULL DEFAULT 'Obligacion academica'");
  }
  const receiptColumns = new Set(db.prepare('PRAGMA table_info(payment_receipts)').all().map((column) => column.name));
  if (!receiptColumns.has('ocr_text')) db.exec('ALTER TABLE payment_receipts ADD COLUMN ocr_text TEXT');
  if (!receiptColumns.has('detected_amount_cents')) db.exec('ALTER TABLE payment_receipts ADD COLUMN detected_amount_cents INTEGER');
  const paymentColumns = new Set(db.prepare('PRAGMA table_info(payments)').all().map((column) => column.name));
  if (!paymentColumns.has('obligation_id')) db.exec('ALTER TABLE payments ADD COLUMN obligation_id INTEGER REFERENCES payment_obligations(id)');
  db.exec(`
    INSERT INTO payment_obligations (student_id, concept, total_due_cents)
    SELECT s.id, s.concept, s.total_due_cents FROM students s
    WHERE NOT EXISTS (SELECT 1 FROM payment_obligations o WHERE o.student_id = s.id)
  `);
  db.exec(`
    UPDATE payments SET obligation_id = (
      SELECT o.id FROM payment_obligations o WHERE o.student_id = payments.student_id ORDER BY o.id LIMIT 1
    ) WHERE obligation_id IS NULL
  `);
  return db;
}

export function amountToCents(value) {
  const match = /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function formatAmount(cents) {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}
