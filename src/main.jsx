import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import './theme.css';
import './payments.css';

const labels = { pending: 'Pendiente', approved: 'Aprobado', rejected: 'Rechazado' };
const privacyPolicyVersion = '2026-11-20-v1';
const currency = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const receiptMaxBytes = 3 * 1024 * 1024;

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

let tesseractScriptPromise;
let tesseractWorkerPromise;
async function readImageText(file) {
  if (!file.type.startsWith('image/')) return '';
  try {
    if (!window.Tesseract) {
      tesseractScriptPromise ||= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@7/dist/tesseract.min.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('No se pudo cargar el lector OCR.'));
        document.head.appendChild(script);
      });
      await tesseractScriptPromise;
    }
    tesseractWorkerPromise ||= window.Tesseract.createWorker('spa');
    const worker = await tesseractWorkerPromise;
    const result = await worker.recognize(file);
    return String(result.data.text || '').slice(0, 6000);
  } catch {
    return '';
  }
}

function App() {
  const csrf = useRef('');
  const [initialized, setInitialized] = useState(false);
  const [user, setUser] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [loginError, setLoginError] = useState('');
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  async function api(action, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.method === 'POST' ? { 'X-CSRF-Token': csrf.current } : {}) };
    const response = await fetch(`api?action=${encodeURIComponent(action)}`, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (action === 'accept-privacy' && response.status === 404) {
        throw new Error('El servidor de la API está desactualizado. Reinicia npm run dev o actualiza el paquete de XAMPP para continuar.');
      }
      throw new Error(data.error || 'No se pudo completar la solicitud.');
    }
    return data;
  }

  async function refresh() {
    const data = await api('dashboard');
    setUser(data.user);
    setDashboard(data);
  }

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const { csrf: token } = await api('csrf');
        if (!active) return;
        csrf.current = token;
        const response = await fetch('api?action=dashboard');
        if (response.ok) {
          const data = await response.json();
          if (active) { setUser(data.user); setDashboard(data); }
        } else if (response.status !== 401) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || 'No se pudo cargar la cuenta.');
        }
      } catch (error) {
        if (active) setLoginError(error.message);
      } finally {
        if (active) setInitialized(true);
      }
    }
    initialize();
    return () => { active = false; };
  }, []);

  async function login(event) {
    event.preventDefault();
    setBusy(true);
    setLoginError('');
    const form = new FormData(event.currentTarget);
    try {
      await api('login', { method: 'POST', body: JSON.stringify({ email: form.get('email'), password: form.get('password'), role: form.get('role') }) });
      await refresh();
    } catch (error) { setLoginError(error.message); }
    finally { setBusy(false); }
  }

  async function logout() {
    try {
      const result = await api('logout', { method: 'POST', body: '{}' });
      csrf.current = result.csrf;
      setUser(null); setDashboard(null); setNotice(null);
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
  }

  async function acceptPrivacy() {
    setBusy(true);
    try {
      const result = await api('accept-privacy', { method: 'POST', body: JSON.stringify({ accept: true, policy_version: privacyPolicyVersion }) });
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function submitPayment(event) {
    event.preventDefault(); setBusy(true); setNotice(null);
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const file = form.get('receipt');
      const payload = {
        obligation_id: form.get('obligation_id'),
        amount: form.get('amount'),
        source: form.get('source'),
        reference: form.get('reference'),
      };
      if (file instanceof File && file.size > 0) {
        if (file.size > receiptMaxBytes) throw new Error('El comprobante no puede superar 3 MB.');
        const [content, ocrText] = await Promise.all([fileToBase64(file), readImageText(file)]);
        payload.receipt = { name: file.name, type: file.type, content, ocr_text: ocrText };
      }
      const result = await api('submit-payment', { method: 'POST', body: JSON.stringify(payload) });
      formElement.reset();
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function review(payment, status) {
    const reviewer_note = window.prompt(`Nota para ${status === 'approved' ? 'aprobar' : 'rechazar'} (opcional):`);
    if (reviewer_note === null) return;
    setBusy(true);
    try {
      const result = await api('review-payment', { method: 'POST', body: JSON.stringify({ payment_id: payment.id, status, reviewer_note }) });
      setNotice({ type: 'success', text: result.message }); await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function updateObligation(event, obligationId) {
    event.preventDefault();
    setBusy(true);
    const form = new FormData(event.currentTarget);
    try {
      const result = await api('update-obligation', {
        method: 'POST',
        body: JSON.stringify({ obligation_id: obligationId, concept: form.get('concept'), total_due: form.get('total_due'), early_discount_percent: form.get('early_discount_percent'), early_discount_deadline: form.get('early_discount_deadline') }),
      });
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function createObligation(event) {
    event.preventDefault();
    setBusy(true);
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const result = await api('create-obligation', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(form)),
      });
      formElement.reset();
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function updateSiblingDiscount(event) {
    event.preventDefault();
    setBusy(true);
    const form = new FormData(event.currentTarget);
    try {
      const result = await api('update-discount-settings', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) });
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  async function createFamily(event) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    if (form.get('password') !== form.get('password_confirm')) {
      setNotice({ type: 'error', text: 'Las contraseñas no coinciden.' });
      return;
    }
    setBusy(true);
    try {
      const payload = Object.fromEntries(form);
      delete payload.password_confirm;
      const result = await api('create-family', { method: 'POST', body: JSON.stringify(payload) });
      formElement.reset();
      setNotice({ type: 'success', text: result.message });
      await refresh();
    } catch (error) { setNotice({ type: 'error', text: error.message }); }
    finally { setBusy(false); }
  }

  const isAdmin = user?.role === 'admin';
  return <>
    <header className={`topbar${user ? '' : ' topbar-login'}`}><a className="brand" href="./">Control<span>Pagos</span></a><div className="top-meta"><span className="live-dot" /> Portal institucional</div></header>
    <main className={`page${user ? '' : ' login-page'}`}>
      {!user ? <section className="login-layout">
        <div className="login-intro">
          <div className="school-brand"><img className="school-logo" src="/logo-colegio.jpg" alt="Escudo del Colegio Integral del Norte" /><div><strong>COLEGIO INTEGRAL DEL NORTE</strong><span>Educación con calidad humana</span></div></div>
          <h1>Sistema de Control<br />de Pagos</h1>
          <p>Consulta las obligaciones de tus estudiantes, envía comprobantes y sigue el estado de cada pago desde un solo lugar.</p>
          <div className="login-features"><span>✓ Estado de cuenta</span><span>▣ Comprobantes de pago</span><span>⌂ Beneficios y descuentos</span></div>
          <p className="login-security">Acceso exclusivo para padres, acudientes y personal autorizado.</p>
        </div>
        <section className="login-card"><p className="eyebrow">PORTAL INSTITUCIONAL</p><h2>Bienvenido</h2><p className="muted">Ingresa tus credenciales para acceder al sistema.</p>
          <form onSubmit={login}><label htmlFor="email">Usuario</label><div className="login-input-wrap"><span aria-hidden="true">♙</span><input id="email" name="email" type="email" autoComplete="username" placeholder="nombre@correo.com" required /></div><label htmlFor="password">Contraseña</label><div className="login-input-wrap"><span aria-hidden="true">▣</span><input id="password" name="password" type="password" autoComplete="current-password" placeholder="Tu contraseña" required /></div><label htmlFor="role">Rol</label><div className="login-input-wrap"><span aria-hidden="true">♙</span><select id="role" name="role" defaultValue="parent" required><option value="parent">Padre o acudiente</option><option value="admin">Administrador</option></select></div><button disabled={busy || !initialized}>{!initialized ? 'Preparando acceso…' : busy ? 'Ingresando…' : 'Iniciar sesión'} <span>→</span></button></form>
          {loginError && <p className="notice error" role="alert">{loginError}</p>}<p className="fine-print">¿Primera vez? Solicita a la institución la creación de tu cuenta. Si ya tienes acceso, revisa que el correo y la contraseña sean los registrados.</p><p className="privacy-link"><a href="privacy.html" target="_blank" rel="noreferrer">Aviso y política de privacidad</a></p>
          <p className="login-copyright"><strong>CIN</strong> · 2026 · Acceso restringido al personal autorizado y a las familias.</p>
        </section>
      </section> : <>
        <section className="welcome-row"><div><p className="eyebrow">{isAdmin ? 'CENTRO DE CONTROL' : 'PORTAL DE FAMILIAS'}</p><h1>{isAdmin ? 'Revisión de pagos' : `Hola, ${user.name.split(' ')[0]}`}</h1><p className="muted">{isAdmin ? 'Gestiona y revisa los reportes recibidos.' : 'Aquí puedes consultar el estado de cuenta de tus estudiantes.'}</p></div><button className="button-secondary" onClick={logout}>Cerrar sesión <span>↗</span></button></section>
        {notice && <p className={`notice banner ${notice.type}`} role="status">{notice.text}</p>}
        {!dashboard ? <div className="loading">Cargando tu información…</div> : user.role === 'parent' && !dashboard.privacy_accepted ? <PrivacyConsent role={user.role} busy={busy} onAccept={acceptPrivacy} /> : isAdmin ? <><GuidancePanel admin /><FamilyManager onCreate={createFamily} busy={busy} /><SiblingDiscountSetting percent={dashboard.discount_settings?.sibling_discount_percent || 0} onSave={updateSiblingDiscount} busy={busy} /><BudgetManager students={dashboard.students || []} obligations={dashboard.obligations || []} onCreate={createObligation} onSave={updateObligation} busy={busy} /><section className="panel"><div className="section-title"><div><p className="eyebrow">ADMINISTRACIÓN</p><h2>Reportes recibidos</h2><p className="muted">La lectura automática es una sugerencia: revisa el comprobante y confirma el pago manualmente.</p></div><span className="count">{dashboard.payments.length} reportes</span></div><PaymentTable payments={dashboard.payments} admin onReview={review} busy={busy} /></section></> : <>
          <div className="section-title"><div><p className="eyebrow">ESTADO DE CUENTA</p><h2>Mis obligaciones</h2></div><span className="muted">Valores en pesos colombianos</span></div>
          <GuidancePanel admin={false} />
          <ObligationCards obligations={dashboard.obligations || []} siblingDiscountPercent={dashboard.discount_settings?.sibling_discount_percent || 0} />
          <div className="content-grid"><section className="panel"><p className="eyebrow">NUEVO REPORTE</p><h2>Reportar un pago</h2><p className="muted">El pago se aplicará al saldo cuando sea verificado.</p>{dashboard.obligations.length ? <form className="payment-form" onSubmit={submitPayment}><div className="field"><label htmlFor="obligation_id">Estudiante / concepto</label><select id="obligation_id" name="obligation_id" required>{dashboard.obligations.map((obligation) => <option key={obligation.id} value={obligation.id}>{obligation.student_name} — {obligation.concept}</option>)}</select></div><div className="form-row"><div className="field"><label htmlFor="amount">Monto (COP)</label><input id="amount" name="amount" type="number" min="0.01" step="0.01" placeholder="0" required /></div><div className="field"><label htmlFor="reference">Referencia <span className="optional">Opcional</span></label><input id="reference" name="reference" maxLength="150" placeholder="N.º de transacción" /></div></div><div className="field"><label htmlFor="receipt">Comprobante <span className="optional">Opcional · PDF o imagen, máximo 3 MB</span></label><input id="receipt" name="receipt" type="file" accept="application/pdf,image/jpeg,image/png,image/webp" /></div><fieldset><legend>¿Quién realizó el pago?</legend><label className="radio"><input type="radio" name="source" value="self" defaultChecked /> Yo realicé el pago</label><label className="radio"><input type="radio" name="source" value="third_party" /> Lo envió un tercero</label></fieldset><button disabled={busy}>{busy ? 'Enviando…' : 'Enviar para revisión'} <span>→</span></button></form> : <p className="empty">Aún no tienes obligaciones de pago configuradas. Contacta a la institución.</p>}</section>
            <section className="panel history-panel"><div className="section-title"><div><p className="eyebrow">ACTIVIDAD</p><h2>Últimos reportes</h2></div></div><PaymentTable payments={dashboard.payments} /></section></div>
        </>}
      </>}
    </main>
    <footer className={user ? '' : 'login-footer-hidden'}><span>ControlPagos</span><span>La confirmación del pago corresponde al personal autorizado.</span></footer>
  </>;
}

function PrivacyConsent({ role, busy, onAccept }) {
  const [confirmed, setConfirmed] = useState(false);
  function submit(event) { event.preventDefault(); onAccept(); }
  const isParent = role === 'parent';
  return <section className="panel privacy-consent" aria-labelledby="privacy-consent-title">
    <p className="eyebrow">UN PASO PARA PROTEGER TU CUENTA</p><h2 id="privacy-consent-title">Revisa cómo se usan tus datos</h2>
    <p>Este portal usa el nombre y correo de la familia, el nombre del estudiante, sus obligaciones, los reportes de pago y los comprobantes para mostrar el saldo y ayudar a la institución a revisar los pagos. Solo el personal autorizado debe acceder a esa información. La lectura automática del comprobante es una sugerencia y no confirma pagos.</p>
    <p>Lee el <a href="privacy.html" target="_blank" rel="noreferrer">aviso y la política de privacidad</a>. Allí encontrarás los canales de la institución para consultar, corregir o actualizar la información y presentar solicitudes.</p>
    <form onSubmit={submit}>
      <label className="consent-check"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} required />
        <span>{isParent ? 'Confirmo que soy padre, madre o acudiente autorizado del estudiante. He leído la política y autorizo el uso de mis datos y de los datos del estudiante que represento para gestionar la cuenta, consultar obligaciones y revisar reportes de pago. Cuando corresponda, explicaré al estudiante cómo se usa su información teniendo en cuenta su edad y madurez.' : 'He leído el aviso y la política de privacidad para usar la plataforma como personal autorizado.'}</span>
      </label>
      <button type="submit" disabled={busy || !confirmed}>{busy ? 'Guardando…' : 'Aceptar y abrir mi cuenta'}</button>
    </form>
  </section>;
}

function GuidancePanel({ admin }) {
  return <section className="panel guidance-panel">
    <p className="eyebrow">GUÍA RÁPIDA</p>
    <h2>{admin ? 'Cómo administrar los pagos' : 'Cómo revisar y reportar un pago'}</h2>
    {admin ? <ol>
      <li><strong>Registra a la familia.</strong> Usa un correo único, entrega la contraseña inicial en privado y vincula al estudiante con su tarifa. Registra datos del menor solo cuando la institución tenga autorización o una base legal para hacerlo. Al ingresar, el acudiente debe leer y aceptar la política; verás el estado en la tabla.</li>
      <li><strong>Configura los beneficios.</strong> Define el porcentaje por hermanos y, en cada obligación, el porcentaje de pronto pago y su fecha límite.</li>
      <li><strong>Revisa cada reporte.</strong> Abre el comprobante, compara monto y referencia. La lectura automática orienta, pero no verifica la transferencia. Aprueba o rechaza y deja una nota clara.</li>
    </ol> : <ol>
      <li><strong>Revisa la obligación y el saldo.</strong> Cada estudiante y concepto tiene su propio presupuesto. Los descuentos elegibles aparecen separados.</li>
      <li><strong>Envía tu reporte.</strong> Selecciona el concepto, escribe el valor transferido y adjunta un comprobante legible. Oculta movimientos ajenos al pago.</li>
      <li><strong>Espera la revisión.</strong> “En revisión” significa que la institución todavía debe confirmar el reporte. Si lo rechaza, consulta la nota y vuelve a reportarlo si hace falta.</li>
    </ol>}
    {admin && <p className="notice legal-warning">Antes de usar datos reales, completa la razón social, NIT, correo, dirección, proveedores y plazos de conservación en <a href="privacy.html" target="_blank" rel="noreferrer">la política de privacidad</a>. La institución debe tener la autorización o base legal aplicable para los datos del estudiante.</p>}
    <details><summary>¿Qué hace la lectura automática del comprobante?</summary><p>Intenta sugerir el monto visible en una imagen. Puede equivocarse y no consulta al banco, no demuestra que una transferencia exista y nunca aprueba un pago por sí sola.</p></details>
  </section>;
}

function ObligationCards({ obligations, siblingDiscountPercent }) {
  if (!obligations.length) return <div className="empty-state">Aún no hay obligaciones configuradas para esta cuenta. Contacta a la institución.</div>;
  return <div className="student-grid">{obligations.map((obligation) => <article className="student-card" key={obligation.id}>
    <div className="student-head"><span className="avatar">{obligation.student_name.charAt(0)}</span><span className="student-code">{obligation.student_code}</span></div>
    <h3>{obligation.student_name}</h3><p className="fee-concept">{obligation.concept}</p>
    <p className="balance-label">Presupuesto total: {currency.format(Number(obligation.total_due))}</p>
    {Number(obligation.sibling_discount_amount) > 0 && <div className="discount-line"><span>Descuento por hermanos ({obligation.sibling_discount_percent}%)</span><strong>−{currency.format(Number(obligation.sibling_discount_amount))}</strong></div>}
    {Number(obligation.early_discount_percent) > 0 && <div className="discount-line"><span>Pronto pago ({obligation.early_discount_percent}%) · hasta {obligation.early_discount_deadline}</span><strong>{obligation.early_discount_applied ? `−${currency.format(Number(obligation.early_discount_amount))}` : obligation.early_discount_available ? 'Disponible' : 'Plazo vencido'}</strong></div>}
    <div className="discount-total"><span>Total con descuentos aplicables</span><strong>{currency.format(Number(obligation.discounted_total_due))}</strong></div>
    {obligation.sibling_count < 2 && Number(siblingDiscountPercent) > 0 && <p className="discount-hint">El descuento de {siblingDiscountPercent}% por hermanos se activa al registrar 2 o más estudiantes en esta cuenta.</p>}
    <p className="balance-label">Saldo por cubrir</p>
    <p className="balance">{currency.format(Number(obligation.amount_due))}</p>
    <div className="pending-line"><span>Pagado y aprobado</span><strong>{currency.format(Number(obligation.paid))}</strong></div>
    <div className="pending-line"><span>En revisión</span><strong>{currency.format(Number(obligation.pending))}</strong></div>
  </article>)}</div>;
}

function SiblingDiscountSetting({ percent, onSave, busy }) {
  return <section className="panel discount-settings-panel">
    <div className="section-title"><div><p className="eyebrow">BENEFICIO PARA FAMILIAS</p><h2>Descuento por hermanos</h2></div></div>
    <p className="muted">Se aplica automáticamente a las obligaciones de una familia cuando tiene dos o más estudiantes registrados.</p>
    <form className="sibling-discount-form" onSubmit={onSave}>
      <div className="field"><label htmlFor="sibling_discount_percent">Porcentaje de descuento</label><input id="sibling_discount_percent" name="sibling_discount_percent" type="number" min="0" max="100" step="1" defaultValue={percent} required /></div>
      <button disabled={busy}>{busy ? 'Guardando…' : 'Guardar descuento'}</button>
    </form>
  </section>;
}

function FamilyManager({ onCreate, busy }) {
  return <section className="panel family-panel">
    <div className="section-title"><div><p className="eyebrow">NUEVA FAMILIA</p><h2>Registrar padre y estudiante</h2></div></div>
    <p className="muted">Crea el acceso individual de la familia y asigna el primer concepto, tarifa y beneficio de pronto pago.</p>
    <p className="notice legal-warning">Antes de registrar a un estudiante, confirma que la institución cuenta con autorización o base legal para tratar sus datos. Entrega la contraseña inicial en privado.</p>
    <form className="family-form" onSubmit={onCreate}>
      <div className="field"><label htmlFor="parent_name">Nombre del padre o acudiente</label><input id="parent_name" name="parent_name" maxLength="150" autoComplete="name" required /></div>
      <div className="field"><label htmlFor="parent_email">Correo para iniciar sesión</label><input id="parent_email" name="email" type="email" maxLength="254" autoComplete="email" required /></div>
      <div className="field"><label htmlFor="parent_password">Contraseña inicial</label><input id="parent_password" name="password" type="password" minLength="12" maxLength="200" autoComplete="new-password" required /><small>Mínimo 12 caracteres. Entrégala en privado.</small></div>
      <div className="field"><label htmlFor="parent_password_confirm">Confirmar contraseña</label><input id="parent_password_confirm" name="password_confirm" type="password" minLength="12" maxLength="200" autoComplete="new-password" required /></div>
      <div className="field"><label htmlFor="family_student">Nombre del estudiante</label><input id="family_student" name="student_name" maxLength="150" required /></div>
      <div className="field"><label htmlFor="family_code">Código del estudiante</label><input id="family_code" name="student_code" maxLength="50" required /></div>
      <div className="field"><label htmlFor="family_concept">Concepto inicial</label><input id="family_concept" name="concept" maxLength="120" placeholder="Mensualidad, derecho de grado…" required /></div>
      <div className="field"><label htmlFor="family_amount">Tarifa total (COP)</label><input id="family_amount" name="total_due" type="number" min="0" step="0.01" placeholder="4000000" required /></div>
      <div className="field"><label htmlFor="family_early_discount_percent">Descuento por pronto pago (%)</label><input id="family_early_discount_percent" name="early_discount_percent" type="number" min="0" max="100" step="1" defaultValue="0" /></div>
      <div className="field"><label htmlFor="family_early_discount_deadline">Fecha límite para ese descuento</label><input id="family_early_discount_deadline" name="early_discount_deadline" type="date" /></div>
      <button disabled={busy}>{busy ? 'Guardando…' : 'Registrar familia'}</button>
    </form>
  </section>;
}

function BudgetManager({ students, obligations, onCreate, onSave, busy }) {
  return <section className="panel budget-panel">
    <div className="section-title"><div><p className="eyebrow">CONFIGURACIÓN DE CUENTAS</p><h2>Obligaciones y presupuestos</h2></div><span className="count">{obligations.length} obligaciones</span></div>
    <p className="muted">Crea conceptos por estudiante. Configura el porcentaje y la fecha del descuento por pronto pago; se ofrece a todas las familias para esa obligación.</p>
    {students.length > 0 && <form className="obligation-create" onSubmit={onCreate}>
      <div className="field"><label htmlFor="obligation-student">Estudiante</label>
        <select id="obligation-student" name="student_id" required>{students.map((student) => <option key={student.id} value={student.id}>{student.name} · {student.parent_name}</option>)}</select></div>
      <div className="field"><label htmlFor="obligation-concept">Concepto o periodo</label>
        <input id="obligation-concept" name="concept" maxLength="120" placeholder="Mensualidad noviembre o Derecho de grado" required /></div>
      <div className="field"><label htmlFor="obligation-amount">Presupuesto total (COP)</label>
        <input id="obligation-amount" name="total_due" type="number" min="0" step="0.01" placeholder="4000000" required /></div>
      <div className="field"><label htmlFor="obligation-early-percent">Pronto pago (%)</label>
        <input id="obligation-early-percent" name="early_discount_percent" type="number" min="0" max="100" step="1" defaultValue="0" /></div>
      <div className="field"><label htmlFor="obligation-deadline">Fecha límite del descuento</label>
        <input id="obligation-deadline" name="early_discount_deadline" type="date" /></div>
      <button disabled={busy}>Crear obligación</button>
    </form>}
    {obligations.length ? <div className="table-wrap"><table><thead><tr><th>Estudiante</th><th>Familia y privacidad</th><th>Presupuesto y descuentos</th><th>Total aplicable</th></tr></thead><tbody>{obligations.map((obligation) => <tr key={obligation.id}><td>{obligation.student_name}</td><td>{obligation.parent_name}<small>{obligation.parent_privacy_accepted ? 'Aceptación registrada' : 'Debe aceptar el aviso al ingresar'}</small></td><td><form className="budget-form" onSubmit={(event) => onSave(event, obligation.id)}><input aria-label={`Concepto para ${obligation.student_name}`} name="concept" maxLength="120" defaultValue={obligation.concept} required /><input aria-label={`Presupuesto para ${obligation.student_name}`} name="total_due" type="number" min="0" step="0.01" defaultValue={Number(obligation.total_due).toFixed(2)} required /><input aria-label={`Porcentaje de descuento pronto pago para ${obligation.student_name}`} name="early_discount_percent" type="number" min="0" max="100" step="1" defaultValue={obligation.early_discount_percent || 0} /><input aria-label={`Fecha límite de descuento para ${obligation.student_name}`} name="early_discount_deadline" type="date" defaultValue={obligation.early_discount_deadline || ''} /><button disabled={busy}>Guardar</button></form><small>Pronto pago {obligation.early_discount_percent}% · {obligation.early_discount_deadline || 'sin fecha límite'}</small></td><td className="amount">{currency.format(Number(obligation.discounted_total_due))}</td></tr>)}</tbody></table></div> : <div className="empty-state">Crea una obligación para que el concepto y el saldo aparezcan en la cuenta de la familia.</div>}
  </section>;
}

function PaymentTable({ payments = [], admin = false, onReview, busy = false }) {
  if (!payments.length) return <div className="empty-state">Todavía no hay reportes para mostrar.</div>;
  return <div className="table-wrap"><table><thead><tr>{admin && <th>Padre o tutor</th>}<th>Estudiante</th><th>Monto</th><th>Origen</th><th>Estado</th><th>Fecha</th><th>Comprobante</th>{admin && <th>Acción</th>}</tr></thead><tbody>{payments.map((payment) => <tr key={payment.id}>{admin && <td>{payment.parent_name}</td>}<td>{payment.student_name}{payment.concept && <small>{payment.concept}</small>}</td><td className="amount">{currency.format(Number(payment.amount))}{admin && payment.has_receipt && <small>{payment.detected_amount == null ? "OCR no detectó el monto" : "OCR sugiere: " + currency.format(Number(payment.detected_amount))}</small>}</td><td>{payment.source === 'third_party' ? 'Tercero' : 'Directo'}{payment.reference && <small>Ref. {payment.reference}</small>}</td><td><span className={`status status-${payment.status}`}>{labels[payment.status] || payment.status}</span>{payment.reviewer_note && <small>{payment.reviewer_note}</small>}</td><td>{new Date(`${payment.created_at.replace(' ', 'T')}`).toLocaleDateString('es-CO')}</td><td>{payment.has_receipt ? <a className="receipt-link" href={`api?action=receipt&id=${payment.id}`}>Descargar</a> : '—'}</td>{admin && <td>{payment.status === 'pending' ? <div className="actions"><button disabled={busy} onClick={() => onReview(payment, 'approved')}>Aprobar</button><button className="reject" disabled={busy} onClick={() => onReview(payment, 'rejected')}>Rechazar</button></div> : '—'}</td>}</tr>)}</tbody></table></div>;
}

createRoot(document.getElementById('root')).render(<App />);
