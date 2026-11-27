import { createReadStream, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, amountToCents, formatAmount } from './database.js';
import { hashPassword, verifyPassword } from './security.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const projectRoot = fileURLToPath(new URL('.', import.meta.url));
const staticRoot = resolve(projectRoot, 'dist');
const sessionLifetime = 8 * 60 * 60 * 1000;
const privacyPolicyVersion = '2026-11-20-v1';
const receiptDirectory = resolve(process.env.PERSISTENT_DATA_DIR || resolve(projectRoot, 'data'), 'receipts');
const receiptTypes = {
  'application/pdf': { extension: '.pdf', signature: (buffer) => buffer.subarray(0, 5).toString() === '%PDF-' },
  'image/jpeg': { extension: '.jpg', signature: (buffer) => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
  'image/png': { extension: '.png', signature: (buffer) => buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { extension: '.webp', signature: (buffer) => buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP' },
};
const sessions = new Map();
let ocrWorkerPromise;
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  response.end(JSON.stringify(payload));
}

function cookieValue(request, name) {
  const cookies = request.headers.cookie || '';
  for (const cookie of cookies.split(';')) {
    const separator = cookie.indexOf('=');
    if (separator > 0 && cookie.slice(0, separator).trim() === name) {
      return cookie.slice(separator + 1).trim();
    }
  }
  return '';
}

function setSessionCookie(response, id) {
  const secure = process.env.RENDER === 'true' || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  response.setHeader('Set-Cookie', `control_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetime / 1000}${secure}`);
}

function sessionFor(request, response, create = false) {
  const id = cookieValue(request, 'control_session');
  let session = sessions.get(id);
  if (session && session.expiresAt <= Date.now()) {
    sessions.delete(id);
    session = undefined;
  }
  if (!session && create) {
    const nextId = randomBytes(32).toString('hex');
    session = { csrf: randomBytes(32).toString('hex'), expiresAt: Date.now() + sessionLifetime };
    sessions.set(nextId, session);
    setSessionCookie(response, nextId);
  } else if (session) {
    session.expiresAt = Date.now() + sessionLifetime;
  }
  return session;
}

function csrfMatches(request, session) {
  const supplied = request.headers['x-csrf-token'];
  if (!session || typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(session.csrf);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4_500_000) throw Object.assign(new Error('La solicitud es demasiado grande. El comprobante no puede superar 3 MB.'), { status: 413 });
  }
  try {
    const data = JSON.parse(body);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw Object.assign(new Error('El cuerpo de la solicitud no es valido.'), { status: 400 });
  }
}

function parseReceipt(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || typeof value.name !== 'string'
      || typeof value.type !== 'string' || typeof value.content !== 'string') {
    throw Object.assign(new Error('El archivo del comprobante no es valido.'), { status: 422 });
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.content)) {
    throw Object.assign(new Error('El archivo del comprobante no es valido.'), { status: 422 });
  }
  const buffer = Buffer.from(value.content, 'base64');
  const type = receiptTypes[value.type];
  if (!buffer.length || buffer.length > 3 * 1024 * 1024 || !type || !type.signature(buffer)) {
    throw Object.assign(new Error('Adjunta un PDF, JPG, PNG o WEBP valido de hasta 3 MB.'), { status: 422 });
  }
  const originalName = value.name.replace(/[\\/\\\\]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').slice(-180)
    || `comprobante${type.extension}`;
  const ocrText = typeof value.ocr_text === 'string' ? value.ocr_text.slice(0, 6000) : '';
  return { buffer, mimeType: value.type, extension: type.extension, originalName, ocrText };
}

function centsFromCopText(value) {
  let amount = value.replace(/\s/g, '').replace(/^(?:COP)?\$?/i, '').replace(/[^\d.,]/g, '');
  if (!amount) return null;
  const lastDot = amount.lastIndexOf('.');
  const lastComma = amount.lastIndexOf(',');
  const lastSeparator = Math.max(lastDot, lastComma);
  if (lastSeparator >= 0) {
    const trailingDigits = amount.length - lastSeparator - 1;
    if (lastDot >= 0 && lastComma >= 0) {
      const decimalSeparator = lastDot > lastComma ? '.' : ',';
      const thousandsSeparator = decimalSeparator === '.' ? ',' : '.';
      amount = amount.split(thousandsSeparator).join('');
      if (decimalSeparator === ',') amount = amount.replace(',', '.');
    } else if (trailingDigits === 3) {
      amount = amount.replace(/[.,]/g, '');
    } else if (trailingDigits === 1 || trailingDigits === 2) {
      amount = amount.slice(0, lastSeparator).replace(/[.,]/g, '') + '.' + amount.slice(lastSeparator + 1);
    } else {
      amount = amount.replace(/[.,]/g, '');
    }
  }
  return amountToCents(amount);
}

function findDetectedAmount(text) {
  const lines = text.split(/\r?\n/).filter((line) => /valor|monto|total|pagad|transfer|consign|importe|recibid|amount/i.test(line));
  const amountPattern = /(?<!\d)(?:\d{1,3}(?:[., ]\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d)/g;
  const candidates = [];
  for (const line of lines) {
    for (const match of line.matchAll(amountPattern)) {
      const cents = centsFromCopText(match[0]);
      if (cents !== null && cents > 0) candidates.push(cents);
    }
  }
  return candidates.length ? Math.max(...candidates) : null;
}

async function recognizeReceipt(receipt) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(receipt.mimeType)) return null;
  try {
    if (!ocrWorkerPromise) {
      ocrWorkerPromise = import('tesseract.js').then(({ createWorker }) => createWorker('spa'));
    }
    const worker = await ocrWorkerPromise;
    const { data: { text = '' } } = await worker.recognize(receipt.buffer);
    const ocrText = text.trim().slice(0, 6000);
    return { text: ocrText, amountCents: findDetectedAmount(ocrText) };
  } catch (error) {
    ocrWorkerPromise = undefined;
    console.error('No se pudo leer el comprobante con OCR:', error.message);
    return null;
  }
}

function centsAsAmount(cents) {
  return Number(formatAmount(Number(cents)));
}

function currentBogotaDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function discountSettings(db) {
  const row = db.prepare("SELECT setting_value FROM system_settings WHERE setting_key = 'sibling_discount_percent'").get();
  return { sibling_discount_percent: Number(row?.setting_value || 0) };
}

function hasPrivacyConsent(db, userId) {
  return Boolean(db.prepare('SELECT 1 FROM privacy_consents WHERE user_id = ? AND policy_version = ?')
    .get(userId, privacyPolicyVersion));
}

function priceObligation(row, siblingDiscountPercent, today = currentBogotaDate()) {
  const base = Number(row.total_due_cents);
  const siblingRate = Number(row.sibling_count) >= 2 ? siblingDiscountPercent : 0;
  const siblingDiscount = Math.round(base * siblingRate / 100);
  const afterSibling = base - siblingDiscount;
  const earlyRate = Number(row.early_discount_percent || 0);
  const earlyDiscount = Math.round(afterSibling * earlyRate / 100);
  const earlyTotal = afterSibling - earlyDiscount;
  const earlyCommitted = Number(row.early_committed_cents || 0);
  const earlyDiscountActive = earlyRate > 0 && row.early_discount_deadline
    && (today <= row.early_discount_deadline || earlyCommitted >= earlyTotal);
  const effectiveTotal = earlyDiscountActive ? earlyTotal : afterSibling;
  const paid = Number(row.paid_cents || 0);
  const pending = Number(row.pending_cents || 0);
  return {
    ...row,
    total_due: centsAsAmount(base),
    sibling_count: Number(row.sibling_count),
    sibling_discount_percent: siblingRate,
    sibling_discount_amount: centsAsAmount(siblingDiscount),
    early_discount_percent: earlyRate,
    early_discount_deadline: row.early_discount_deadline || null,
    early_discount_amount: earlyDiscountActive ? centsAsAmount(earlyDiscount) : 0,
    early_discount_applied: Boolean(earlyDiscountActive && earlyRate > 0),
    early_discount_available: Boolean(earlyRate > 0 && row.early_discount_deadline && today <= row.early_discount_deadline),
    discounted_total_due: centsAsAmount(effectiveTotal),
    effective_total_cents: effectiveTotal,
    paid: centsAsAmount(paid),
    pending: centsAsAmount(pending),
    amount_due: centsAsAmount(Math.max(0, effectiveTotal - paid - pending)),
  };
}

function discountPercent(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 100 ? number : null;
}

function validDateOrNull(value) {
  if (value === '' || value == null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value ? value : undefined;
}

function dashboardFor(db, user) {
  const settings = discountSettings(db);
  if (user.role === 'admin') {
    const payments = db.prepare(`
      SELECT p.id, p.student_id, s.name AS student_name, u.name AS parent_name, o.concept,
             p.amount_cents, p.source, p.reference, p.status, p.reviewer_note, p.created_at,
             r.payment_id IS NOT NULL AS has_receipt,
             r.detected_amount_cents, r.ocr_text
      FROM payments p
      JOIN students s ON s.id = p.student_id
      JOIN users u ON u.id = p.submitted_by
      LEFT JOIN payment_obligations o ON o.id = p.obligation_id
      LEFT JOIN payment_receipts r ON r.payment_id = p.id
      ORDER BY p.created_at DESC LIMIT 200
    `).all().map(({ amount_cents, detected_amount_cents, ...payment }) => ({
      ...payment,
      amount: centsAsAmount(amount_cents),
      detected_amount: detected_amount_cents == null ? null : centsAsAmount(detected_amount_cents),
    }));
    const students = db.prepare(`
      SELECT s.id, s.name, s.student_code, u.name AS parent_name
      FROM students s JOIN users u ON u.id = s.parent_id
      ORDER BY u.name, s.name
    `).all();
    const obligations = db.prepare(`
      SELECT o.id, o.student_id, o.concept, o.total_due_cents, o.early_discount_percent, o.early_discount_deadline,
             s.name AS student_name, s.student_code, u.name AS parent_name,
             EXISTS (SELECT 1 FROM privacy_consents consent WHERE consent.user_id = u.id AND consent.policy_version = '2026-11-20-v1') AS parent_privacy_accepted,
             (SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id = s.parent_id) AS sibling_count,
             COALESCE(SUM(CASE WHEN p.status = 'approved' THEN p.amount_cents ELSE 0 END), 0) AS paid_cents,
             COALESCE(SUM(CASE WHEN p.status = 'pending' THEN p.amount_cents ELSE 0 END), 0) AS pending_cents,
             COALESCE(SUM(CASE WHEN p.status IN ('approved','pending') AND o.early_discount_deadline IS NOT NULL
               AND date(p.created_at, '-5 hours') <= o.early_discount_deadline THEN p.amount_cents ELSE 0 END), 0) AS early_committed_cents
      FROM payment_obligations o JOIN students s ON s.id = o.student_id
      JOIN users u ON u.id = s.parent_id LEFT JOIN payments p ON p.obligation_id = o.id
      GROUP BY o.id ORDER BY u.name, s.name, o.created_at DESC
    `).all().map((row) => priceObligation(row, settings.sibling_discount_percent));
    return { user, payments, students, obligations, discount_settings: settings, privacy_accepted: user.role === 'admin' || hasPrivacyConsent(db, user.id) };
  }

  const students = db.prepare(`
    SELECT s.id, s.name, s.student_code
    FROM students s WHERE s.parent_id = ? ORDER BY s.name
  `).all(user.id);
  const obligations = db.prepare(`
    SELECT o.id, o.student_id, s.name AS student_name, s.student_code, o.concept,
      o.total_due_cents, o.early_discount_percent, o.early_discount_deadline,
      (SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id = s.parent_id) AS sibling_count,
      COALESCE(SUM(CASE WHEN p.status = 'approved' THEN p.amount_cents ELSE 0 END), 0) AS paid_cents,
      COALESCE(SUM(CASE WHEN p.status = 'pending' THEN p.amount_cents ELSE 0 END), 0) AS pending_cents,
      COALESCE(SUM(CASE WHEN p.status IN ('approved','pending') AND o.early_discount_deadline IS NOT NULL
        AND date(p.created_at, '-5 hours') <= o.early_discount_deadline THEN p.amount_cents ELSE 0 END), 0) AS early_committed_cents
    FROM payment_obligations o JOIN students s ON s.id = o.student_id
    LEFT JOIN payments p ON p.obligation_id = o.id
    WHERE s.parent_id = ? GROUP BY o.id ORDER BY s.name, o.created_at DESC
  `).all(user.id).map((row) => priceObligation(row, settings.sibling_discount_percent));
  const payments = db.prepare(`
    SELECT p.id, p.student_id, s.name AS student_name, o.concept, p.amount_cents,
           p.source, p.reference, p.status, p.reviewer_note, p.created_at,
           r.payment_id IS NOT NULL AS has_receipt
    FROM payments p JOIN students s ON s.id = p.student_id
    LEFT JOIN payment_obligations o ON o.id = p.obligation_id
    LEFT JOIN payment_receipts r ON r.payment_id = p.id
    WHERE p.submitted_by = ? ORDER BY p.created_at DESC LIMIT 100
  `).all(user.id).map(({ amount_cents, ...payment }) => ({ ...payment, amount: centsAsAmount(amount_cents) }));
  return { user, students, obligations, payments, discount_settings: settings, privacy_accepted: hasPrivacyConsent(db, user.id) };
}

function staticFile(request, response) {
  if (!existsSync(resolve(staticRoot, 'index.html'))) {
    sendJson(response, 503, { error: 'La interfaz no esta compilada. Ejecute npm run build.' });
    return;
  }
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  let relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).slice(1);
  let filePath = resolve(staticRoot, relativePath);
  if (!filePath.startsWith(staticRoot + sep) && filePath !== resolve(staticRoot, 'index.html')) {
    sendJson(response, 400, { error: 'Ruta no valida.' });
    return;
  }
  if (!existsSync(filePath)) filePath = resolve(staticRoot, 'index.html');
  response.writeHead(200, {
    'Cache-Control': 'no-cache',
    'Content-Type': mimeTypes[extname(filePath)] || 'application/octet-stream',
  });
  if (request.method === 'HEAD') response.end();
  else createReadStream(filePath).pipe(response);
}

export function createApplication(db = openDatabase(), { serveStatic = true } = {}) {
  const server = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname === '/health' && request.method === 'GET') return sendJson(response, 200, { ok: true });
      if (url.pathname !== '/api') {
        if (serveStatic && ['GET', 'HEAD'].includes(request.method)) return staticFile(request, response);
        return sendJson(response, 404, { error: 'Ruta no encontrada.' });
      }

      const action = url.searchParams.get('action') || '';
      let session = sessionFor(request, response, action === 'csrf');

      if (action === 'csrf' && request.method === 'GET') {
        if (!session) {
          session = sessionFor(request, response, true);
        }
        return sendJson(response, 200, { csrf: session.csrf });
      }
      if (!['POST', 'GET'].includes(request.method)) {
        response.setHeader('Allow', 'GET, POST');
        return sendJson(response, 405, { error: 'Metodo no permitido.' });
      }
      if (request.method === 'POST' && !csrfMatches(request, session)) {
        return sendJson(response, 403, { error: 'La sesion ha expirado. Recargue la pagina e intentelo nuevamente.' });
      }
      if (request.method === 'GET' && !['dashboard', 'receipt'].includes(action)) {
        return sendJson(response, 404, { error: 'Accion no encontrada.' });
      }
      const data = request.method === 'POST' ? await readJson(request) : {};

      if (action === 'login' && request.method === 'POST') {
        const email = String(data.email || '').trim().toLowerCase();
        const password = String(data.password || '');
        const requestedRole = String(data.role || '');
        if (!email || !password) return sendJson(response, 422, { error: 'Escriba su correo y contrasena.' });
        if (requestedRole && !['parent', 'admin'].includes(requestedRole)) {
          return sendJson(response, 422, { error: 'Seleccione un perfil valido.' });
        }
        const account = db.prepare(
          'SELECT id, name, email, password_hash, role FROM users WHERE email = ? LIMIT 1'
        ).get(email);
        if (!account || (requestedRole && account.role !== requestedRole) || !verifyPassword(password, account.password_hash)) {
          return sendJson(response, 401, { error: 'Usuario, contrasena o perfil incorrectos.' });
        }
        const oldId = cookieValue(request, 'control_session');
        if (oldId) sessions.delete(oldId);
        const nextId = randomBytes(32).toString('hex');
        session = { csrf: session?.csrf || randomBytes(32).toString('hex'), user: {
          id: account.id, name: account.name, email: account.email, role: account.role,
        }, expiresAt: Date.now() + sessionLifetime };
        sessions.set(nextId, session);
        setSessionCookie(response, nextId);
        return sendJson(response, 200, { user: session.user });
      }

      if (action === 'logout' && request.method === 'POST') {
        const oldId = cookieValue(request, 'control_session');
        if (oldId) sessions.delete(oldId);
        const nextId = randomBytes(32).toString('hex');
        session = { csrf: randomBytes(32).toString('hex'), expiresAt: Date.now() + sessionLifetime };
        sessions.set(nextId, session);
        setSessionCookie(response, nextId);
        return sendJson(response, 200, { ok: true, csrf: session.csrf });
      }

      if (!session?.user) return sendJson(response, 401, { error: 'Inicie sesion para continuar.' });

      if (action === 'accept-privacy' && request.method === 'POST') {
        if (data.accept !== true || data.policy_version !== privacyPolicyVersion) {
          return sendJson(response, 422, { error: 'Confirma la autorización de tratamiento para continuar.' });
        }
        db.prepare('INSERT OR IGNORE INTO privacy_consents (user_id, policy_version) VALUES (?, ?)')
          .run(session.user.id, privacyPolicyVersion);
        return sendJson(response, 200, { ok: true, message: 'La autorización quedó registrada.' });
      }

      if (session.user.role === 'parent' && !hasPrivacyConsent(db, session.user.id) && action !== 'dashboard') {
        return sendJson(response, 403, { error: 'Lee y acepta el aviso de privacidad para continuar.' });
      }

      if (action === 'dashboard' && request.method === 'GET') {
        if (session.user.role === 'parent' && !hasPrivacyConsent(db, session.user.id)) {
          return sendJson(response, 200, { user: session.user, privacy_accepted: false });
        }
        return sendJson(response, 200, dashboardFor(db, session.user));
      }

      if (action === 'update-discount-settings' && request.method === 'POST') {
        if (session.user.role !== 'admin') return sendJson(response, 403, { error: 'Solo el administrador puede cambiar los descuentos.' });
        const percent = discountPercent(data.sibling_discount_percent);
        if (percent === null) return sendJson(response, 422, { error: 'El descuento por hermanos debe ser un porcentaje entero entre 0 y 100.' });
        db.prepare("UPDATE system_settings SET setting_value = ? WHERE setting_key = 'sibling_discount_percent'")
          .run(String(percent));
        return sendJson(response, 200, { ok: true, message: 'El descuento por hermanos fue actualizado.' });
      }

      if (action === 'create-family' && request.method === 'POST') {
        if (session.user.role !== 'admin') return sendJson(response, 403, { error: 'Solo el administrador puede registrar familias.' });
        const parentName = String(data.parent_name || '').trim();
        const email = String(data.email || '').trim().toLowerCase();
        const password = String(data.password || '');
        const studentName = String(data.student_name || '').trim();
        const studentCode = String(data.student_code || '').trim();
        const concept = String(data.concept || '').trim();
        const totalDueCents = amountToCents(data.total_due);
        const earlyPercent = discountPercent(data.early_discount_percent ?? 0);
        const earlyDeadline = validDateOrNull(data.early_discount_deadline);
        if (!parentName || parentName.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
            || password.length < 12 || password.length > 200 || !studentName || studentName.length > 150
            || !studentCode || studentCode.length > 50 || !concept || concept.length > 120
            || totalDueCents === null || earlyPercent === null || earlyDeadline === undefined
            || (earlyPercent > 0 && !earlyDeadline) || (earlyPercent === 0 && earlyDeadline)) {
          return sendJson(response, 422, { error: 'Revisa los datos, el porcentaje y la fecha límite del descuento.' });
        }
        try {
          db.exec('BEGIN IMMEDIATE');
          const parentId = db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)')
            .run(parentName, email, hashPassword(password), 'parent').lastInsertRowid;
          const studentId = db.prepare('INSERT INTO students (parent_id,name,student_code) VALUES (?,?,?)')
            .run(parentId, studentName, studentCode).lastInsertRowid;
          db.prepare(`INSERT INTO payment_obligations
            (student_id,concept,total_due_cents,early_discount_percent,early_discount_deadline) VALUES (?,?,?,?,?)`)
            .run(studentId, concept, totalDueCents, earlyPercent, earlyDeadline);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          if (String(error.message).includes('UNIQUE constraint failed: users.email')) return sendJson(response, 409, { error: 'Ya existe una cuenta con ese correo.' });
          if (String(error.message).includes('UNIQUE constraint failed: students.student_code')) return sendJson(response, 409, { error: 'Ese código de estudiante ya está registrado.' });
          throw error;
        }
        return sendJson(response, 201, { ok: true, message: 'La cuenta del padre, el estudiante y su tarifa inicial fueron registrados.' });
      }

      if (action === 'create-obligation' && request.method === 'POST') {
        if (session.user.role !== 'admin') {
          return sendJson(response, 403, { error: 'Solo el administrador puede crear obligaciones.' });
        }
        const studentId = Number(data.student_id);
        const totalDueCents = amountToCents(data.total_due);
        const concept = String(data.concept || '').trim();
        const earlyPercent = discountPercent(data.early_discount_percent ?? 0);
        const earlyDeadline = validDateOrNull(data.early_discount_deadline);
        if (!Number.isSafeInteger(studentId) || studentId <= 0 || totalDueCents === null
            || !concept || concept.length > 120 || earlyPercent === null || earlyDeadline === undefined
            || (earlyPercent > 0 && !earlyDeadline) || (earlyPercent === 0 && earlyDeadline)) {
          return sendJson(response, 422, { error: 'Revisa concepto, presupuesto y descuento de pronto pago.' });
        }
        const student = db.prepare('SELECT id FROM students WHERE id = ?').get(studentId);
        if (!student) return sendJson(response, 404, { error: 'No se encontro el estudiante.' });
        db.prepare(`INSERT INTO payment_obligations
          (student_id, concept, total_due_cents, early_discount_percent, early_discount_deadline) VALUES (?, ?, ?, ?, ?)`)
          .run(studentId, concept, totalDueCents, earlyPercent, earlyDeadline);
        return sendJson(response, 201, { ok: true, message: 'La obligación fue creada.' });
      }

      if (action === 'update-obligation' && request.method === 'POST') {
        if (session.user.role !== 'admin') {
          return sendJson(response, 403, { error: 'Solo el administrador puede cambiar obligaciones.' });
        }
        const obligationId = Number(data.obligation_id);
        const totalDueCents = amountToCents(data.total_due);
        const concept = String(data.concept || '').trim();
        const earlyPercent = discountPercent(data.early_discount_percent ?? 0);
        const earlyDeadline = validDateOrNull(data.early_discount_deadline);
        if (!Number.isSafeInteger(obligationId) || obligationId <= 0 || totalDueCents === null
            || !concept || concept.length > 120 || earlyPercent === null || earlyDeadline === undefined
            || (earlyPercent > 0 && !earlyDeadline) || (earlyPercent === 0 && earlyDeadline)) {
          return sendJson(response, 422, { error: 'Revisa concepto, presupuesto y descuento de pronto pago.' });
        }
        const result = db.prepare(`UPDATE payment_obligations
          SET concept = ?, total_due_cents = ?, early_discount_percent = ?, early_discount_deadline = ? WHERE id = ?`)
          .run(concept, totalDueCents, earlyPercent, earlyDeadline, obligationId);
        if (result.changes !== 1) return sendJson(response, 404, { error: 'No se encontro la obligación.' });
        return sendJson(response, 200, { ok: true, message: 'La obligación fue actualizada.' });
      }

      if (action === 'receipt' && request.method === 'GET') {
        const paymentId = Number(url.searchParams.get('id'));
        if (!Number.isSafeInteger(paymentId) || paymentId <= 0) return sendJson(response, 404, { error: 'No se encontro el comprobante.' });
        const receipt = db.prepare(`
          SELECT r.original_name, r.mime_type, r.stored_name
          FROM payment_receipts r JOIN payments p ON p.id = r.payment_id
          WHERE r.payment_id = ? AND (? = 'admin' OR p.submitted_by = ?)
        `).get(paymentId, session.user.role, session.user.id);
        if (!receipt) return sendJson(response, 404, { error: 'No se encontro el comprobante.' });
        const filePath = resolve(receiptDirectory, receipt.stored_name);
        if (!filePath.startsWith(receiptDirectory + sep) || !existsSync(filePath)) {
          return sendJson(response, 404, { error: 'El archivo del comprobante no esta disponible.' });
        }
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': receipt.mime_type,
          'Content-Disposition': `attachment; filename="comprobante${extname(receipt.stored_name)}"; filename*=UTF-8''${encodeURIComponent(receipt.original_name)}`,
          'X-Content-Type-Options': 'nosniff',
        });
        createReadStream(filePath).pipe(response);
        return;
      }

      if (action === 'submit-payment' && request.method === 'POST') {
        if (session.user.role !== 'parent') {
          return sendJson(response, 403, { error: 'Solo las cuentas de padres pueden reportar pagos.' });
        }
        const obligationId = Number(data.obligation_id);
        const amountCents = amountToCents(data.amount);
        const source = data.source;
        const reference = String(data.reference || '').trim();
        let receipt;
        try { receipt = parseReceipt(data.receipt); }
        catch (error) { return sendJson(response, error.status || 422, { error: error.message }); }
        if (!Number.isSafeInteger(obligationId) || obligationId <= 0 || amountCents === null
            || !['self', 'third_party'].includes(source)) {
          return sendJson(response, 422, { error: 'Revise el estudiante, el monto y el origen del pago.' });
        }
        if (amountCents <= 0) return sendJson(response, 422, { error: 'El monto debe ser mayor que cero.' });
        if (reference.length > 150) return sendJson(response, 422, { error: 'La referencia no puede superar 150 caracteres.' });
        const ocr = receipt ? (receipt.ocrText ? {
          text: receipt.ocrText,
          amountCents: findDetectedAmount(receipt.ocrText),
        } : await recognizeReceipt(receipt)) : null;

        db.exec('BEGIN IMMEDIATE');
        let savedReceiptPath;
        try {
          const obligation = db.prepare(`
            SELECT o.id, o.student_id, o.total_due_cents, o.early_discount_percent, o.early_discount_deadline,
              (SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id = s.parent_id) AS sibling_count
            FROM payment_obligations o JOIN students s ON s.id = o.student_id
            WHERE o.id = ? AND s.parent_id = ?
          `).get(obligationId, session.user.id);
          if (!obligation) {
            db.exec('ROLLBACK');
            return sendJson(response, 404, { error: 'No se encontro el estudiante en su cuenta.' });
          }
          const totals = db.prepare(`
            SELECT
              COALESCE(SUM(CASE WHEN status IN ('approved','pending') THEN amount_cents ELSE 0 END),0) AS committed_cents,
              COALESCE(SUM(CASE WHEN status = 'approved' THEN amount_cents ELSE 0 END),0) AS paid_cents,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_cents ELSE 0 END),0) AS pending_cents,
              COALESCE(SUM(CASE WHEN status IN ('approved','pending') AND ? IS NOT NULL
                AND date(created_at, '-5 hours') <= ? THEN amount_cents ELSE 0 END),0) AS early_committed_cents
            FROM payments WHERE obligation_id = ?
          `).get(obligation.early_discount_deadline, obligation.early_discount_deadline, obligationId);
          const pricing = priceObligation({ ...obligation, ...totals }, discountSettings(db).sibling_discount_percent);
          if (amountCents > Math.max(0, pricing.effective_total_cents - totals.committed_cents)) {
            db.exec('ROLLBACK');
            return sendJson(response, 422, { error: 'El monto supera el saldo disponible después de los descuentos aplicables.' });
          }
          const insertedPayment = db.prepare(`
            INSERT INTO payments (student_id, obligation_id, submitted_by, amount_cents, source, reference)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(obligation.student_id, obligationId, session.user.id, amountCents, source, reference || null);
          if (receipt) {
            mkdirSync(receiptDirectory, { recursive: true });
            const storedName = `${randomBytes(24).toString('hex')}${receipt.extension}`;
            savedReceiptPath = resolve(receiptDirectory, storedName);
            writeFileSync(savedReceiptPath, receipt.buffer, { flag: 'wx' });
            db.prepare(`
              INSERT INTO payment_receipts
                (payment_id, original_name, mime_type, size_bytes, stored_name, ocr_text, detected_amount_cents)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(insertedPayment.lastInsertRowid, receipt.originalName, receipt.mimeType,
              receipt.buffer.length, storedName, ocr?.text || null, ocr?.amountCents ?? null);
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          if (savedReceiptPath && existsSync(savedReceiptPath)) unlinkSync(savedReceiptPath);
          throw error;
        }
        return sendJson(response, 201, { ok: true, message: 'El pago se envio para revision.' });
      }

      if (action === 'review-payment' && request.method === 'POST') {
        if (session.user.role !== 'admin') {
          return sendJson(response, 403, { error: 'Solo el administrador puede revisar pagos.' });
        }
        const paymentId = Number(data.payment_id);
        const status = data.status;
        const note = String(data.reviewer_note || '').trim();
        if (!Number.isSafeInteger(paymentId) || paymentId <= 0 || !['approved', 'rejected'].includes(status)
            || note.length > 500) {
          return sendJson(response, 422, { error: 'Revise el resultado y la nota de la revision.' });
        }
        const result = db.prepare(`
          UPDATE payments SET status = ?, reviewer_id = ?, reviewer_note = ?, reviewed_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'pending'
        `).run(status, session.user.id, note || null, paymentId);
        if (result.changes !== 1) {
          return sendJson(response, 409, { error: 'El reporte no existe o ya fue revisado.' });
        }
        return sendJson(response, 200, { ok: true, message: 'La revision se guardo.' });
      }

      return sendJson(response, 404, { error: 'Accion no encontrada.' });
    } catch (error) {
      if (error.status) return sendJson(response, error.status, { error: error.message });
      console.error('Error al procesar solicitud:', error);
      return sendJson(response, 500, { error: 'Ocurrio un error interno. Revise la terminal para mas informacion.' });
    }
  });

  return { server, db };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const apiOnly = process.argv.includes('--api-only');
  const port = Number(process.env.PORT || (apiOnly ? 8001 : 8000));
  const { server, db: database } = createApplication();
  const initialAdminEmail = String(process.env.INITIAL_ADMIN_EMAIL || '').trim().toLowerCase();
  const initialAdminPassword = String(process.env.INITIAL_ADMIN_PASSWORD || '');
  const initialAdminName = String(process.env.INITIAL_ADMIN_NAME || 'Administrador').trim();
  const adminCount = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
  if (adminCount === 0 && initialAdminEmail && initialAdminPassword.length >= 12
      && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(initialAdminEmail)) {
    database.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)')
      .run(initialAdminName.slice(0, 150) || 'Administrador', initialAdminEmail, hashPassword(initialAdminPassword), 'admin');
    console.log(`Se creo el administrador inicial: ${initialAdminEmail}`);
  }
  const host = process.env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`ControlPagos disponible en http://${host}:${port}`);
    if (!apiOnly && !existsSync(resolve(staticRoot, 'index.html'))) {
      console.log('La interfaz aun no esta compilada. Ejecute npm run build.');
    }
  });
}
