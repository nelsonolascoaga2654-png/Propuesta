import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../database.js';
import { hashPassword } from '../security.js';
import { createApplication } from '../server.js';

test('descuentos por hermanos y pronto pago ajustan el saldo y limitan los abonos', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'control-pagos-descuentos-'));
  const db = openDatabase(join(folder, 'discounts.sqlite'));
  const app = createApplication(db, { serveStatic: false });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => {
    app.server.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const adminId = db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)')
    .run('Admin', 'admin-discounts@example.com', hashPassword('ClaveDePrueba2026!'), 'admin').lastInsertRowid;
  const parentId = db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)')
    .run('Familia Dos', 'familia-dos@example.com', hashPassword('ClaveDePrueba2026!'), 'parent').lastInsertRowid;
  const student1 = db.prepare('INSERT INTO students (parent_id,name,student_code) VALUES (?,?,?)')
    .run(parentId, 'Ana', 'DESC-01').lastInsertRowid;
  db.prepare('INSERT INTO students (parent_id,name,student_code) VALUES (?,?,?)').run(parentId, 'Luis', 'DESC-02');
  const earlyObligation = db.prepare(`INSERT INTO payment_obligations
    (student_id,concept,total_due_cents,early_discount_percent,early_discount_deadline) VALUES (?,?,?,?,?)`)
    .run(student1, 'Mensualidad', 1_000_000, 10, '2099-12-31').lastInsertRowid;
  const expiredObligation = db.prepare(`INSERT INTO payment_obligations
    (student_id,concept,total_due_cents,early_discount_percent,early_discount_deadline) VALUES (?,?,?,?,?)`)
    .run(student1, 'Derecho de grado', 1_000_000, 10, '2020-01-01').lastInsertRowid;
  const base = `http://127.0.0.1:${app.server.address().port}`;

  async function session(email, acceptPrivacy = true) {
    const csrfResponse = await fetch(`${base}/api?action=csrf`);
    const csrf = (await csrfResponse.json()).csrf;
    const cookie = csrfResponse.headers.get('set-cookie').split(';')[0];
    const login = await fetch(`${base}/api?action=login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
      body: JSON.stringify({ email, password: 'ClaveDePrueba2026!' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    if (acceptPrivacy) {
      const consent = await fetch(`${base}/api?action=accept-privacy`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
        body: JSON.stringify({ accept: true, policy_version: '2026-11-20-v1' }),
      });
      assert.equal(consent.status, 200);
    }
    return { csrf, cookie };
  }

  const admin = await session('admin-discounts@example.com', false);
  const setting = await fetch(`${base}/api?action=update-discount-settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': admin.csrf, Cookie: admin.cookie },
    body: JSON.stringify({ sibling_discount_percent: '10' }),
  });
  assert.equal(setting.status, 200);

  const parent = await session('familia-dos@example.com');
  const dashboard = await (await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: parent.cookie } })).json();
  const early = dashboard.obligations.find(({ id }) => id === earlyObligation);
  const expired = dashboard.obligations.find(({ id }) => id === expiredObligation);
  assert.equal(early.sibling_discount_amount, 1_000);
  assert.equal(early.early_discount_amount, 900);
  assert.equal(early.discounted_total_due, 8_100);
  assert.equal(early.amount_due, 8_100);
  assert.equal(expired.sibling_discount_amount, 1_000);
  assert.equal(expired.early_discount_amount, 0);
  assert.equal(expired.discounted_total_due, 9_000);

  const payment = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': parent.csrf, Cookie: parent.cookie },
    body: JSON.stringify({ obligation_id: earlyObligation, amount: '8100', source: 'self' }),
  });
  assert.equal(payment.status, 201);
  const excess = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': parent.csrf, Cookie: parent.cookie },
    body: JSON.stringify({ obligation_id: earlyObligation, amount: '0.01', source: 'self' }),
  });
  assert.equal(excess.status, 422);
  void adminId;
});
