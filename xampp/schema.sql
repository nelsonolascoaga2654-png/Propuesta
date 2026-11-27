CREATE DATABASE IF NOT EXISTS control_pagos
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE control_pagos;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('parent','admin') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS students (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  parent_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(150) NOT NULL,
  student_code VARCHAR(50) NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_x_students_parent FOREIGN KEY (parent_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payment_obligations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  student_id BIGINT UNSIGNED NOT NULL,
  concept VARCHAR(120) NOT NULL,
  total_due_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  early_discount_percent TINYINT UNSIGNED NOT NULL DEFAULT 0,
  early_discount_deadline DATE NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_x_obligations_student (student_id),
  CONSTRAINT fk_x_obligation_student FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key VARCHAR(80) NOT NULL PRIMARY KEY,
  setting_value VARCHAR(80) NOT NULL
) ENGINE=InnoDB;

INSERT IGNORE INTO system_settings (setting_key,setting_value) VALUES ('sibling_discount_percent','0');

CREATE TABLE IF NOT EXISTS privacy_consents (
  user_id BIGINT UNSIGNED NOT NULL,
  policy_version VARCHAR(40) NOT NULL,
  accepted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id,policy_version),
  CONSTRAINT fk_x_privacy_consent_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  student_id BIGINT UNSIGNED NOT NULL,
  obligation_id BIGINT UNSIGNED NOT NULL,
  submitted_by BIGINT UNSIGNED NOT NULL,
  amount_cents BIGINT UNSIGNED NOT NULL,
  source ENUM('self','third_party') NOT NULL,
  reference VARCHAR(150) NULL,
  status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  reviewer_id BIGINT UNSIGNED NULL,
  reviewer_note VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TIMESTAMP NULL,
  KEY idx_x_payments_obligation (obligation_id,status),
  CONSTRAINT fk_x_payment_student FOREIGN KEY (student_id) REFERENCES students(id),
  CONSTRAINT fk_x_payment_obligation FOREIGN KEY (obligation_id) REFERENCES payment_obligations(id),
  CONSTRAINT fk_x_payment_submitter FOREIGN KEY (submitted_by) REFERENCES users(id),
  CONSTRAINT fk_x_payment_reviewer FOREIGN KEY (reviewer_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payment_receipts (
  payment_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  original_name VARCHAR(180) NOT NULL,
  mime_type VARCHAR(80) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  stored_name VARCHAR(64) NOT NULL UNIQUE,
  detected_amount_cents BIGINT UNSIGNED NULL,
  CONSTRAINT fk_x_receipt_payment FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
) ENGINE=InnoDB;
