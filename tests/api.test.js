import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../database.js';
import { hashPassword } from '../security.js';
import { createApplication } from '../server.js';

test('familia reporta un abono y administrador lo aprueba con saldo actualizado', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'control-pagos-'));
  const db = openDatabase(join(folder, 'test.sqlite'));
  const serverApp = createApplication(db, { serveStatic: false });
  serverApp.server.listen(0, '127.0.0.1');
  await once(serverApp.server, 'listening');
  t.after(() => {
    serverApp.server.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const adminId = db.prepare(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
  ).run('Administradora', 'admin@example.com', hashPassword('ContrasenaSegura2026!'), 'admin').lastInsertRowid;
  const parentId = db.prepare(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
  ).run('Familia', 'familia@example.com', hashPassword('ContrasenaSegura2026!'), 'parent').lastInsertRowid;
  const studentId = db.prepare(
    'INSERT INTO students (parent_id, name, student_code, total_due_cents) VALUES (?, ?, ?, ?)'
  ).run(parentId, 'Estudiante', 'EST-01', 100_000).lastInsertRowid;
  const obligationId = db.prepare(
    'INSERT INTO payment_obligations (student_id, concept, total_due_cents) VALUES (?, ?, ?)'
  ).run(studentId, 'Derecho de grado', 100_000).lastInsertRowid;
  const otherParentId = db.prepare(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
  ).run('Otra familia', 'otra@example.com', hashPassword('ContrasenaSegura2026!'), 'parent').lastInsertRowid;
  const otherStudentId = db.prepare('INSERT INTO students (parent_id, name, student_code, total_due_cents) VALUES (?, ?, ?, ?)')
    .run(otherParentId, 'Pepito', 'EST-02', 300_000).lastInsertRowid;
  db.prepare('INSERT INTO payment_obligations (student_id, concept, total_due_cents) VALUES (?, ?, ?)')
    .run(otherStudentId, 'Mensualidad', 300_000);
  const base = `http://127.0.0.1:${serverApp.server.address().port}`;

  async function createSession() {
    const csrfResponse = await fetch(`${base}/api?action=csrf`);
    const csrf = (await csrfResponse.json()).csrf;
    const cookie = csrfResponse.headers.get('set-cookie').split(';')[0];
    return { csrf, cookie };
  }

  async function login(session, email, password = 'ContrasenaSegura2026!', acceptPrivacy = true) {
    const response = await fetch(`${base}/api?action=login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf, Cookie: session.cookie },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    session.cookie = response.headers.get('set-cookie').split(';')[0];
    if (acceptPrivacy) {
      const consent = await fetch(`${base}/api?action=accept-privacy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf, Cookie: session.cookie },
        body: JSON.stringify({ accept: true, policy_version: '2026-11-20-v1' }),
      });
      assert.equal(consent.status, 200);
    }
  }

  const family = await createSession();
  await login(family, 'familia@example.com', undefined, false);
  const consentGate = await (await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: family.cookie } })).json();
  assert.equal(consentGate.privacy_accepted, false);
  assert.equal(consentGate.obligations, undefined);
  const blockedPayment = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': family.csrf, Cookie: family.cookie },
    body: JSON.stringify({ obligation_id: obligationId, amount: '250.50', source: 'self' }),
  });
  assert.equal(blockedPayment.status, 403);
  const consent = await fetch(`${base}/api?action=accept-privacy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': family.csrf, Cookie: family.cookie },
    body: JSON.stringify({ accept: true, policy_version: '2026-11-20-v1' }),
  });
  assert.equal(consent.status, 200);
  const submission = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': family.csrf, Cookie: family.cookie },
    body: JSON.stringify({ obligation_id: obligationId, amount: '250.50', source: 'third_party', reference: 'TRX-1' }),
  });
  assert.equal(submission.status, 201);

  const familyDashboard = await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: family.cookie } });
  const familyData = await familyDashboard.json();
  assert.equal(familyData.obligations[0].pending, 250.5);
  assert.equal(familyData.obligations[0].paid, 0);

  const overspend = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': family.csrf, Cookie: family.cookie },
    body: JSON.stringify({ obligation_id: obligationId, amount: '750.00', source: 'self' }),
  });
  assert.equal(overspend.status, 422);

  const otherFamily = await createSession();
  await login(otherFamily, 'otra@example.com');
  const otherDashboard = await (await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: otherFamily.cookie } })).json();
  assert.deepEqual(otherDashboard.obligations.map(({ student_name }) => student_name), ['Pepito']);
  assert.equal(otherDashboard.payments.length, 0);
  const foreignObligation = await fetch(`${base}/api?action=submit-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': otherFamily.csrf, Cookie: otherFamily.cookie },
    body: JSON.stringify({ obligation_id: obligationId, amount: '100.00', source: 'self' }),
  });
  assert.equal(foreignObligation.status, 404);

  const admin = await createSession();
  await login(admin, 'admin@example.com', undefined, false);
  const familyCreation = await fetch(`${base}/api?action=create-family`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': admin.csrf, Cookie: admin.cookie },
    body: JSON.stringify({ parent_name: 'Nueva Familia', email: 'nueva@example.com', password: 'ClaveNueva2026!', student_name: 'Juanito', student_code: 'EST-03', concept: 'Mensualidad', total_due: '4000000', early_discount_percent: '10', early_discount_deadline: '2099-12-31' }),
  });
  assert.equal(familyCreation.status, 201);
  const newFamily = await createSession();
  await login(newFamily, 'nueva@example.com', 'ClaveNueva2026!');
  const newFamilyDashboard = await (await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: newFamily.cookie } })).json();
  assert.equal(newFamilyDashboard.obligations.length, 1);
  assert.equal(newFamilyDashboard.obligations[0].student_name, 'Juanito');
  assert.equal(newFamilyDashboard.obligations[0].total_due, 4_000_000);
  assert.equal(newFamilyDashboard.obligations[0].early_discount_percent, 10);
  assert.equal(newFamilyDashboard.obligations[0].early_discount_amount, 400_000);
  assert.equal(newFamilyDashboard.obligations[0].discounted_total_due, 3_600_000);
  const adminDashboard = await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: admin.cookie } });
  const report = (await adminDashboard.json()).payments[0];
  assert.equal(report.source, 'third_party');
  assert.equal(report.parent_name, 'Familia');

  const parentCannotReview = await fetch(`${base}/api?action=review-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': family.csrf, Cookie: family.cookie },
    body: JSON.stringify({ payment_id: report.id, status: 'approved' }),
  });
  assert.equal(parentCannotReview.status, 403);

  const review = await fetch(`${base}/api?action=review-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': admin.csrf, Cookie: admin.cookie },
    body: JSON.stringify({ payment_id: report.id, status: 'approved', reviewer_note: 'Verificado' }),
  });
  assert.equal(review.status, 200);
  const updated = await (await fetch(`${base}/api?action=dashboard`, { headers: { Cookie: family.cookie } })).json();
  assert.equal(updated.obligations[0].paid, 250.5);
  assert.equal(updated.obligations[0].pending, 0);
  assert.equal(updated.obligations[0].total_due - updated.obligations[0].paid, 749.5);
});
