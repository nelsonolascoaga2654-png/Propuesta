CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  email TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(email) <= 254),
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('parent', 'admin')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  concept TEXT NOT NULL DEFAULT 'Obligacion academica' CHECK (length(concept) BETWEEN 1 AND 120),
  student_code TEXT NOT NULL UNIQUE CHECK (length(student_code) <= 50),
  total_due_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_due_cents >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payment_obligations (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  concept TEXT NOT NULL CHECK (length(concept) BETWEEN 1 AND 120),
  total_due_cents INTEGER NOT NULL CHECK (total_due_cents >= 0),
  early_discount_percent INTEGER NOT NULL DEFAULT 0 CHECK (early_discount_percent BETWEEN 0 AND 100),
  early_discount_deadline TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL
);

INSERT OR IGNORE INTO system_settings (setting_key, setting_value)
VALUES ('sibling_discount_percent', '0');

CREATE TABLE IF NOT EXISTS privacy_consents (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  policy_version TEXT NOT NULL,
  accepted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, policy_version)
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  obligation_id INTEGER REFERENCES payment_obligations(id),
  submitted_by INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  source TEXT NOT NULL CHECK (source IN ('self', 'third_party')),
  reference TEXT CHECK (reference IS NULL OR length(reference) <= 150),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewer_id INTEGER REFERENCES users(id),
  reviewer_note TEXT CHECK (reviewer_note IS NULL OR length(reviewer_note) <= 500),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS payment_receipts (
  payment_id INTEGER PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  stored_name TEXT NOT NULL UNIQUE,
  ocr_text TEXT,
  detected_amount_cents INTEGER
);

CREATE INDEX IF NOT EXISTS idx_students_parent_id ON students(parent_id);
CREATE INDEX IF NOT EXISTS idx_obligations_student ON payment_obligations(student_id);
CREATE INDEX IF NOT EXISTS idx_payments_student_status ON payments(student_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_status_created ON payments(status, created_at);
