<?php
declare(strict_types=1);

$config = require __DIR__ . '/config.php';
const PRIVACY_POLICY_VERSION = '2026-11-20-v1';
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
$https = isset($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off';
session_set_cookie_params(['httponly' => true, 'secure' => $https, 'samesite' => 'Strict']);
session_start();

function respond(array $data, int $status = 200): never
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

function database(): PDO
{
    global $config;
    static $pdo = null;
    if ($pdo instanceof PDO) return $pdo;
    try {
        $pdo = new PDO(
            "mysql:host={$config['host']};port={$config['port']};dbname={$config['database']};charset=utf8mb4",
            $config['user'], $config['password'],
            [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]
        );
        $pdo->exec("SET time_zone = '+00:00'");
        $columns = $pdo->query('SHOW COLUMNS FROM payment_obligations')->fetchAll();
        $columnNames = array_column($columns, 'Field');
        if (!in_array('early_discount_percent', $columnNames, true)) $pdo->exec('ALTER TABLE payment_obligations ADD COLUMN early_discount_percent TINYINT UNSIGNED NOT NULL DEFAULT 0');
        if (!in_array('early_discount_deadline', $columnNames, true)) $pdo->exec('ALTER TABLE payment_obligations ADD COLUMN early_discount_deadline DATE NULL');
        $pdo->exec('CREATE TABLE IF NOT EXISTS system_settings (setting_key VARCHAR(80) PRIMARY KEY, setting_value VARCHAR(80) NOT NULL) ENGINE=InnoDB');
        $pdo->exec("INSERT IGNORE INTO system_settings (setting_key,setting_value) VALUES ('sibling_discount_percent','0')");
        $pdo->exec('CREATE TABLE IF NOT EXISTS privacy_consents (user_id BIGINT UNSIGNED NOT NULL, policy_version VARCHAR(40) NOT NULL, accepted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id,policy_version), CONSTRAINT fk_x_privacy_consent_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB');
        return $pdo;
    } catch (PDOException $error) {
        error_log($error->getMessage());
        respond(['error' => 'No se pudo conectar con MySQL. Revisa XAMPP y xampp/config.php.'], 500);
    }
}

function siblingDiscountPercent(PDO $db): int
{
    $value = $db->query("SELECT setting_value FROM system_settings WHERE setting_key='sibling_discount_percent'")->fetchColumn();
    return max(0, min(100, (int)$value));
}

function hasPrivacyConsent(PDO $db, int $userId): bool
{
    $query = $db->prepare('SELECT 1 FROM privacy_consents WHERE user_id=? AND policy_version=?');
    $query->execute([$userId, PRIVACY_POLICY_VERSION]);
    return (bool)$query->fetchColumn();
}

function bogotaDate(): string
{
    return (new DateTimeImmutable('now', new DateTimeZone('America/Bogota')))->format('Y-m-d');
}

function priceObligation(array $row, int $siblingRate, ?string $today = null): array
{
    $base = (int)$row['total_due_cents'];
    $siblingRate = (int)$row['sibling_count'] >= 2 ? $siblingRate : 0;
    $siblingDiscount = (int)round($base * $siblingRate / 100);
    $afterSibling = $base - $siblingDiscount;
    $earlyRate = (int)($row['early_discount_percent'] ?? 0);
    $earlyDiscount = (int)round($afterSibling * $earlyRate / 100);
    $earlyTotal = $afterSibling - $earlyDiscount;
    $earlyCommitted = (int)($row['early_committed_cents'] ?? 0);
    $today ??= bogotaDate();
    $deadline = $row['early_discount_deadline'] ?? null;
    $earlyActive = $earlyRate > 0 && $deadline !== null
        && ($today <= $deadline || $earlyCommitted >= $earlyTotal);
    $effectiveTotal = $earlyActive ? $earlyTotal : $afterSibling;
    $paid = (int)($row['paid_cents'] ?? 0);
    $pending = (int)($row['pending_cents'] ?? 0);
    return [
        ...$row,
        'total_due' => amount($base),
        'sibling_count' => (int)$row['sibling_count'],
        'sibling_discount_percent' => $siblingRate,
        'sibling_discount_amount' => amount($siblingDiscount),
        'early_discount_percent' => $earlyRate,
        'early_discount_deadline' => $deadline,
        'early_discount_amount' => $earlyActive ? amount($earlyDiscount) : 0,
        'early_discount_applied' => $earlyActive && $earlyRate > 0,
        'early_discount_available' => $earlyRate > 0 && $deadline !== null && $today <= $deadline,
        'discounted_total_due' => amount($effectiveTotal),
        'effective_total_cents' => $effectiveTotal,
        'paid' => amount($paid),
        'pending' => amount($pending),
        'amount_due' => amount(max(0, $effectiveTotal - $paid - $pending)),
    ];
}

function validDiscountPercent(mixed $value): ?int
{
    if (!is_scalar($value) || !preg_match('/\A(?:0|[1-9]\d?)\z/', (string)$value)) return null;
    $percent = (int)$value;
    return $percent <= 100 ? $percent : null;
}

function validDeadline(mixed $value): string|null|false
{
    if ($value === null || $value === '') return null;
    if (!is_string($value) || !preg_match('/\A\d{4}-\d{2}-\d{2}\z/', $value)) return false;
    $date = DateTimeImmutable::createFromFormat('!Y-m-d', $value, new DateTimeZone('UTC'));
    return $date && $date->format('Y-m-d') === $value ? $value : false;
}

function input(): array
{
    $raw = file_get_contents('php://input');
    if (strlen($raw) > 4_500_000) respond(['error' => 'El comprobante supera el limite de 3 MB.'], 413);
    $data = json_decode($raw, true);
    if (!is_array($data)) respond(['error' => 'El cuerpo de la solicitud no es valido.'], 400);
    return $data;
}

function requireCsrf(): void
{
    $token = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if (!isset($_SESSION['csrf']) || !is_string($token) || !hash_equals($_SESSION['csrf'], $token)) {
        respond(['error' => 'La sesion ha expirado. Recarga la pagina e intentalo de nuevo.'], 403);
    }
}

function requireUser(): array
{
    if (!isset($_SESSION['user']) || !is_array($_SESSION['user'])) respond(['error' => 'Inicia sesion para continuar.'], 401);
    return $_SESSION['user'];
}

function cents(mixed $value): ?int
{
    if (!preg_match('/\A(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?\z/D', trim((string)$value))) return null;
    [$whole, $fraction] = array_pad(explode('.', (string)$value, 2), 2, '');
    return ((int)$whole * 100) + (int)str_pad($fraction, 2, '0');
}

function detectedCents(string $text): ?int
{
    $lines = preg_split('/\r?\n/', $text) ?: [];
    $values = [];
    foreach ($lines as $line) {
        if (!preg_match('/valor|monto|total|pagad|transfer|consign|importe|recibid|amount/i', $line)) continue;
        preg_match_all('/(?<!\d)(?:\d{1,3}(?:[., ]\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d)/', $line, $matches);
        foreach ($matches[0] ?? [] as $token) {
            $number = preg_replace('/\s+/', '', $token);
            $dot = strrpos($number, '.'); $comma = strrpos($number, ',');
            $last = max($dot === false ? -1 : $dot, $comma === false ? -1 : $comma);
            if ($last >= 0) {
                $tail = strlen($number) - $last - 1;
                if ($dot !== false && $comma !== false) {
                    $decimal = $dot > $comma ? '.' : ',';
                    $thousands = $decimal === '.' ? ',' : '.';
                    $number = str_replace($thousands, '', $number);
                    if ($decimal === ',') $number = str_replace(',', '.', $number);
                } elseif ($tail === 3) $number = str_replace([',', '.'], '', $number);
                elseif ($tail === 1 || $tail === 2) $number = str_replace([',', '.'], '', substr($number, 0, $last)) . '.' . substr($number, $last + 1);
                else $number = str_replace([',', '.'], '', $number);
            }
            $value = cents($number);
            if ($value !== null && $value > 0) $values[] = $value;
        }
    }
    return $values ? max($values) : null;
}

function amount(int|string $value): float
{
    return round(((int)$value) / 100, 2);
}

function csrf(): string
{
    if (!isset($_SESSION['csrf'])) $_SESSION['csrf'] = bin2hex(random_bytes(32));
    return $_SESSION['csrf'];
}

function dashboard(PDO $db, array $user): array
{
    $settings = ['sibling_discount_percent' => siblingDiscountPercent($db)];
    if ($user['role'] === 'admin') {
        $students = $db->query('SELECT s.id,s.name,s.student_code,u.name AS parent_name FROM students s JOIN users u ON u.id=s.parent_id ORDER BY u.name,s.name')->fetchAll();
        $obligations = $db->query("SELECT o.id,o.student_id,o.concept,o.total_due_cents,o.early_discount_percent,o.early_discount_deadline,
          s.name AS student_name,s.student_code,u.name AS parent_name,
          EXISTS (SELECT 1 FROM privacy_consents consent WHERE consent.user_id=u.id AND consent.policy_version='2026-11-20-v1') AS parent_privacy_accepted,
          (SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id=s.parent_id) AS sibling_count,
          COALESCE(SUM(CASE WHEN p.status='approved' THEN p.amount_cents ELSE 0 END),0) AS paid_cents,
          COALESCE(SUM(CASE WHEN p.status='pending' THEN p.amount_cents ELSE 0 END),0) AS pending_cents,
          COALESCE(SUM(CASE WHEN p.status IN ('approved','pending') AND o.early_discount_deadline IS NOT NULL
            AND DATE(DATE_SUB(p.created_at, INTERVAL 5 HOUR))<=o.early_discount_deadline THEN p.amount_cents ELSE 0 END),0) AS early_committed_cents
          FROM payment_obligations o JOIN students s ON s.id=o.student_id JOIN users u ON u.id=s.parent_id
          LEFT JOIN payments p ON p.obligation_id=o.id GROUP BY o.id ORDER BY u.name,s.name,o.created_at DESC")->fetchAll();
        foreach ($obligations as &$item) $item = priceObligation($item, $settings['sibling_discount_percent']);
        unset($item);
        $payments = $db->query('SELECT p.id,p.student_id,s.name AS student_name,o.concept,u.name AS parent_name,p.amount_cents,p.source,p.reference,p.status,p.reviewer_note,p.created_at,(r.payment_id IS NOT NULL) AS has_receipt,r.detected_amount_cents FROM payments p JOIN students s ON s.id=p.student_id JOIN users u ON u.id=p.submitted_by LEFT JOIN payment_obligations o ON o.id=p.obligation_id LEFT JOIN payment_receipts r ON r.payment_id=p.id ORDER BY p.created_at DESC LIMIT 200')->fetchAll();
        foreach ($payments as &$item) { $item['amount'] = amount($item['amount_cents']); unset($item['amount_cents']); $item['has_receipt'] = (bool)$item['has_receipt']; $item['detected_amount'] = $item['detected_amount_cents'] === null ? null : amount($item['detected_amount_cents']); unset($item['detected_amount_cents']); }
        unset($item);
        return ['user' => $user, 'students' => $students, 'obligations' => $obligations, 'payments' => $payments, 'discount_settings' => $settings, 'privacy_accepted' => true];
    }

    $studentQuery = $db->prepare('SELECT id,name,student_code FROM students WHERE parent_id=? ORDER BY name');
    $studentQuery->execute([$user['id']]);
    $students = $studentQuery->fetchAll();
    $obligationQuery = $db->prepare("SELECT o.id,o.student_id,s.name AS student_name,s.student_code,o.concept,o.total_due_cents,o.early_discount_percent,o.early_discount_deadline,
      (SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id=s.parent_id) AS sibling_count,
      COALESCE(SUM(CASE WHEN p.status='approved' THEN p.amount_cents ELSE 0 END),0) AS paid_cents,
      COALESCE(SUM(CASE WHEN p.status='pending' THEN p.amount_cents ELSE 0 END),0) AS pending_cents,
      COALESCE(SUM(CASE WHEN p.status IN ('approved','pending') AND o.early_discount_deadline IS NOT NULL
        AND DATE(DATE_SUB(p.created_at, INTERVAL 5 HOUR))<=o.early_discount_deadline THEN p.amount_cents ELSE 0 END),0) AS early_committed_cents
      FROM payment_obligations o JOIN students s ON s.id=o.student_id LEFT JOIN payments p ON p.obligation_id=o.id
      WHERE s.parent_id=? GROUP BY o.id ORDER BY s.name,o.created_at DESC");
    $obligationQuery->execute([$user['id']]);
    $obligations = $obligationQuery->fetchAll();
    foreach ($obligations as &$item) $item = priceObligation($item, $settings['sibling_discount_percent']);
    unset($item);
    $paymentQuery = $db->prepare('SELECT p.id,p.student_id,s.name AS student_name,o.concept,p.amount_cents,p.source,p.reference,p.status,p.reviewer_note,p.created_at,(r.payment_id IS NOT NULL) AS has_receipt FROM payments p JOIN students s ON s.id=p.student_id LEFT JOIN payment_obligations o ON o.id=p.obligation_id LEFT JOIN payment_receipts r ON r.payment_id=p.id WHERE p.submitted_by=? ORDER BY p.created_at DESC LIMIT 100');
    $paymentQuery->execute([$user['id']]);
    $payments = $paymentQuery->fetchAll();
    foreach ($payments as &$item) { $item['amount'] = amount($item['amount_cents']); unset($item['amount_cents']); $item['has_receipt'] = (bool)$item['has_receipt']; }
    unset($item);
    return ['user' => $user, 'students' => $students, 'obligations' => $obligations, 'payments' => $payments, 'discount_settings' => $settings, 'privacy_accepted' => hasPrivacyConsent($db, (int)$user['id'])];
}

function receiptData(mixed $file): ?array
{
    if ($file === null) return null;
    if (!is_array($file) || !isset($file['name'], $file['type'], $file['content'])) respond(['error' => 'El comprobante no es valido.'], 422);
    $types = [
        'application/pdf' => ['.pdf', static fn($b) => substr($b, 0, 5) === '%PDF-'],
        'image/jpeg' => ['.jpg', static fn($b) => substr($b, 0, 3) === "\xFF\xD8\xFF"],
        'image/png' => ['.png', static fn($b) => substr($b, 0, 8) === "\x89PNG\r\n\x1A\n"],
        'image/webp' => ['.webp', static fn($b) => substr($b, 0, 4) === 'RIFF' && substr($b, 8, 4) === 'WEBP'],
    ];
    $type = $types[$file['type']] ?? null;
    $content = $file['content'];
    if (!$type || !is_string($content) || !preg_match('/\A(?:[A-Za-z0-9+\/]{4})*(?:[A-Za-z0-9+\/]{2}==|[A-Za-z0-9+\/]{3}=)?\z/', $content)) respond(['error' => 'Adjunta un PDF, JPG, PNG o WEBP valido.'], 422);
    $bytes = base64_decode($content, true);
    if ($bytes === false || strlen($bytes) < 1 || strlen($bytes) > 3 * 1024 * 1024 || !$type[1]($bytes)) respond(['error' => 'El comprobante no es valido o supera 3 MB.'], 422);
    $name = str_replace(['\\', '/'], '_', (string)$file['name']);
    $name = preg_replace('/[\x00-\x1F\x7F]/u', '', $name) ?: 'comprobante' . $type[0];
    $name = substr($name, -180);
    $ocrText = isset($file['ocr_text']) && is_string($file['ocr_text']) ? substr($file['ocr_text'], 0, 6000) : '';
    return ['bytes' => $bytes, 'type' => $file['type'], 'extension' => $type[0], 'name' => $name, 'detected_amount_cents' => detectedCents($ocrText)];
}

$action = $_GET['action'] ?? '';
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($action === 'csrf' && $method === 'GET') respond(['csrf' => csrf()]);
if (!in_array($method, ['GET', 'POST'], true)) { header('Allow: GET, POST'); respond(['error' => 'Metodo no permitido.'], 405); }
if ($method === 'POST') { requireCsrf(); $data = input(); } else { $data = []; }
$db = database();

try {
    if ($action === 'login' && $method === 'POST') {
        $email = strtolower(trim((string)($data['email'] ?? '')));
        $password = (string)($data['password'] ?? '');
        $requestedRole = (string)($data['role'] ?? '');
        if ($requestedRole !== '' && !in_array($requestedRole, ['parent', 'admin'], true)) respond(['error' => 'Selecciona un perfil válido.'], 422);
        $query = $db->prepare('SELECT id,name,email,password_hash,role FROM users WHERE email=? LIMIT 1');
        $query->execute([$email]);
        $account = $query->fetch();
        if (!$account || ($requestedRole !== '' && $account['role'] !== $requestedRole) || !password_verify($password, $account['password_hash'])) respond(['error' => 'Usuario, contraseña o perfil incorrectos.'], 401);
        session_regenerate_id(true);
        $_SESSION['user'] = ['id' => (int)$account['id'], 'name' => $account['name'], 'email' => $account['email'], 'role' => $account['role']];
        respond(['user' => $_SESSION['user']]);
    }
    if ($action === 'logout' && $method === 'POST') {
        unset($_SESSION['user']); session_regenerate_id(true); $_SESSION['csrf'] = bin2hex(random_bytes(32));
        respond(['ok' => true, 'csrf' => $_SESSION['csrf']]);
    }
    $user = requireUser();
    if ($action === 'accept-privacy' && $method === 'POST') {
        if (($data['accept'] ?? false) !== true || ($data['policy_version'] ?? '') !== PRIVACY_POLICY_VERSION) respond(['error' => 'Confirma la autorización de tratamiento para continuar.'], 422);
        $query = $db->prepare('INSERT IGNORE INTO privacy_consents (user_id,policy_version) VALUES (?,?)');
        $query->execute([$user['id'], PRIVACY_POLICY_VERSION]);
        respond(['ok' => true, 'message' => 'La autorización quedó registrada.']);
    }
    if ($user['role'] === 'parent' && !hasPrivacyConsent($db, (int)$user['id']) && $action !== 'dashboard') respond(['error' => 'Lee y acepta el aviso de privacidad para continuar.'], 403);
    if ($action === 'dashboard' && $method === 'GET') {
        if ($user['role'] === 'parent' && !hasPrivacyConsent($db, (int)$user['id'])) respond(['user' => $user, 'privacy_accepted' => false]);
        respond(dashboard($db, $user));
    }
    if ($action === 'update-discount-settings' && $method === 'POST') {
        if ($user['role'] !== 'admin') respond(['error' => 'Solo el administrador puede cambiar los descuentos.'], 403);
        $percent = validDiscountPercent($data['sibling_discount_percent'] ?? null);
        if ($percent === null) respond(['error' => 'El descuento por hermanos debe ser un porcentaje entero entre 0 y 100.'], 422);
        $query = $db->prepare("UPDATE system_settings SET setting_value=? WHERE setting_key='sibling_discount_percent'");
        $query->execute([(string)$percent]);
        respond(['ok' => true, 'message' => 'El descuento por hermanos fue actualizado.']);
    }
    if ($action === 'create-family' && $method === 'POST') {
        if ($user['role'] !== 'admin') respond(['error' => 'Solo el administrador puede registrar familias.'], 403);
        $parentName = trim((string)($data['parent_name'] ?? ''));
        $email = strtolower(trim((string)($data['email'] ?? '')));
        $password = (string)($data['password'] ?? '');
        $studentName = trim((string)($data['student_name'] ?? ''));
        $studentCode = trim((string)($data['student_code'] ?? ''));
        $concept = trim((string)($data['concept'] ?? ''));
        $totalDueCents = cents($data['total_due'] ?? '');
        $earlyPercent = validDiscountPercent($data['early_discount_percent'] ?? 0);
        $earlyDeadline = validDeadline($data['early_discount_deadline'] ?? null);
        if ($parentName === '' || strlen($parentName) > 150 || !filter_var($email, FILTER_VALIDATE_EMAIL) || strlen($email) > 254
            || strlen($password) < 12 || strlen($password) > 200 || $studentName === '' || strlen($studentName) > 150
            || $studentCode === '' || strlen($studentCode) > 50 || $concept === '' || strlen($concept) > 120
            || $totalDueCents === null || $earlyPercent === null || $earlyDeadline === false
            || ($earlyPercent > 0 && !$earlyDeadline) || ($earlyPercent === 0 && $earlyDeadline)) respond(['error' => 'Revisa datos, porcentaje y fecha límite del descuento.'], 422);
        try {
            $db->beginTransaction();
            $query = $db->prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)');
            $query->execute([$parentName, $email, password_hash($password, PASSWORD_DEFAULT), 'parent']);
            $parentId = (int)$db->lastInsertId();
            $query = $db->prepare('INSERT INTO students (parent_id,name,student_code) VALUES (?,?,?)');
            $query->execute([$parentId, $studentName, $studentCode]);
            $studentId = (int)$db->lastInsertId();
            $query = $db->prepare('INSERT INTO payment_obligations (student_id,concept,total_due_cents,early_discount_percent,early_discount_deadline) VALUES (?,?,?,?,?)');
            $query->execute([$studentId, $concept, $totalDueCents, $earlyPercent, $earlyDeadline]);
            $db->commit();
        } catch (PDOException $error) {
            if ($db->inTransaction()) $db->rollBack();
            if ($error->getCode() === '23000') {
                $query = $db->prepare('SELECT id FROM users WHERE email=?');
                $query->execute([$email]);
                respond(['error' => $query->fetchColumn() ? 'Ya existe una cuenta con ese correo.' : 'Ese código de estudiante ya está registrado.'], 409);
            }
            throw $error;
        } catch (Throwable $error) {
            if ($db->inTransaction()) $db->rollBack();
            throw $error;
        }
        respond(['ok' => true, 'message' => 'La cuenta del padre, el estudiante y su tarifa inicial fueron registrados.'], 201);
    }
    if ($action === 'receipt' && $method === 'GET') {
        $id = filter_var($_GET['id'] ?? null, FILTER_VALIDATE_INT);
        $query = $db->prepare("SELECT r.* FROM payment_receipts r JOIN payments p ON p.id=r.payment_id WHERE r.payment_id=? AND (?='admin' OR p.submitted_by=?)");
        $query->execute([$id ?: 0, $user['role'], $user['id']]);
        $receipt = $query->fetch();
        if (!$receipt) respond(['error' => 'No se encontro el comprobante.'], 404);
        $path = $config['storage'] . DIRECTORY_SEPARATOR . $receipt['stored_name'];
        if (!is_file($path)) respond(['error' => 'El archivo no esta disponible.'], 404);
        header('Content-Type: ' . $receipt['mime_type']);
        header('X-Content-Type-Options: nosniff');
        header('Content-Disposition: attachment; filename="comprobante' . pathinfo($receipt['stored_name'], PATHINFO_EXTENSION) . '"; filename*=UTF-8\'\'' . rawurlencode($receipt['original_name']));
        readfile($path); exit;
    }
    if ($action === 'create-obligation' && $method === 'POST') {
        if ($user['role'] !== 'admin') respond(['error' => 'Solo el administrador puede crear obligaciones.'], 403);
        $studentId = filter_var($data['student_id'] ?? null, FILTER_VALIDATE_INT);
        $concept = trim((string)($data['concept'] ?? ''));
        $value = cents($data['total_due'] ?? '');
        $earlyPercent = validDiscountPercent($data['early_discount_percent'] ?? 0);
        $deadline = validDeadline($data['early_discount_deadline'] ?? null);
        if (!$studentId || !$concept || strlen($concept) > 120 || $value === null || $earlyPercent === null || $deadline === false
            || ($earlyPercent > 0 && !$deadline) || ($earlyPercent === 0 && $deadline)) respond(['error' => 'Revisa concepto, presupuesto y descuento de pronto pago.'], 422);
        $query = $db->prepare('INSERT INTO payment_obligations (student_id,concept,total_due_cents,early_discount_percent,early_discount_deadline) VALUES (?,?,?,?,?)');
        $query->execute([$studentId, $concept, $value, $earlyPercent, $deadline]);
        respond(['ok' => true, 'message' => 'La obligacion fue creada.'], 201);
    }
    if ($action === 'update-obligation' && $method === 'POST') {
        if ($user['role'] !== 'admin') respond(['error' => 'Solo el administrador puede cambiar obligaciones.'], 403);
        $id = filter_var($data['obligation_id'] ?? null, FILTER_VALIDATE_INT);
        $concept = trim((string)($data['concept'] ?? ''));
        $value = cents($data['total_due'] ?? '');
        $earlyPercent = validDiscountPercent($data['early_discount_percent'] ?? 0);
        $deadline = validDeadline($data['early_discount_deadline'] ?? null);
        if (!$id || !$concept || strlen($concept) > 120 || $value === null || $earlyPercent === null || $deadline === false
            || ($earlyPercent > 0 && !$deadline) || ($earlyPercent === 0 && $deadline)) respond(['error' => 'Revisa concepto, presupuesto y descuento de pronto pago.'], 422);
        $query = $db->prepare('UPDATE payment_obligations SET concept=?,total_due_cents=?,early_discount_percent=?,early_discount_deadline=? WHERE id=?');
        $query->execute([$concept, $value, $earlyPercent, $deadline, $id]);
        respond(['ok' => true, 'message' => 'La obligacion fue actualizada.']);
    }
    if ($action === 'submit-payment' && $method === 'POST') {
        if ($user['role'] !== 'parent') respond(['error' => 'Solo las cuentas de padres pueden reportar pagos.'], 403);
        $obligationId = filter_var($data['obligation_id'] ?? null, FILTER_VALIDATE_INT);
        $value = cents($data['amount'] ?? '');
        $source = $data['source'] ?? '';
        $reference = trim((string)($data['reference'] ?? ''));
        $receipt = receiptData($data['receipt'] ?? null);
        if (!$obligationId || $value === null || $value <= 0 || !in_array($source, ['self', 'third_party'], true) || strlen($reference) > 150) respond(['error' => 'Revisa el concepto, monto y origen del pago.'], 422);
        $db->beginTransaction();
        try {
            $query = $db->prepare('SELECT o.id,o.student_id,o.total_due_cents,o.early_discount_percent,o.early_discount_deadline,(SELECT COUNT(*) FROM students siblings WHERE siblings.parent_id=s.parent_id) AS sibling_count FROM payment_obligations o JOIN students s ON s.id=o.student_id WHERE o.id=? AND s.parent_id=? FOR UPDATE');
            $query->execute([$obligationId, $user['id']]);
            $obligation = $query->fetch();
            if (!$obligation) { $db->rollBack(); respond(['error' => 'No se encontro esa obligacion en tu cuenta.'], 404); }
            $query = $db->prepare("SELECT
              COALESCE(SUM(CASE WHEN status IN ('approved','pending') THEN amount_cents ELSE 0 END),0) AS committed_cents,
              COALESCE(SUM(CASE WHEN status='approved' THEN amount_cents ELSE 0 END),0) AS paid_cents,
              COALESCE(SUM(CASE WHEN status='pending' THEN amount_cents ELSE 0 END),0) AS pending_cents,
              COALESCE(SUM(CASE WHEN status IN ('approved','pending') AND ? IS NOT NULL
                AND DATE(DATE_SUB(created_at, INTERVAL 5 HOUR))<=? THEN amount_cents ELSE 0 END),0) AS early_committed_cents
              FROM payments WHERE obligation_id=?");
            $query->execute([$obligation['early_discount_deadline'], $obligation['early_discount_deadline'], $obligationId]);
            $totals = $query->fetch();
            $pricing = priceObligation(array_merge($obligation, $totals), siblingDiscountPercent($db));
            if ($value > max(0, (int)$pricing['effective_total_cents'] - (int)$totals['committed_cents'])) { $db->rollBack(); respond(['error' => 'El monto supera el saldo disponible despues de los descuentos aplicables.'], 422); }
            $query = $db->prepare('INSERT INTO payments (student_id,obligation_id,submitted_by,amount_cents,source,reference) VALUES (?,?,?,?,?,?)');
            $query->execute([$obligation['student_id'], $obligationId, $user['id'], $value, $source, $reference ?: null]);
            $paymentId = (int)$db->lastInsertId();
            if ($receipt) {
                if (!is_dir($config['storage']) && !mkdir($config['storage'], 0700, true) && !is_dir($config['storage'])) throw new RuntimeException('No se pudo crear el almacenamiento de comprobantes.');
                $storedName = bin2hex(random_bytes(24)) . $receipt['extension'];
                if (file_put_contents($config['storage'] . DIRECTORY_SEPARATOR . $storedName, $receipt['bytes'], LOCK_EX) === false) throw new RuntimeException('No se pudo guardar el comprobante.');
                $query = $db->prepare('INSERT INTO payment_receipts (payment_id,original_name,mime_type,size_bytes,stored_name,detected_amount_cents) VALUES (?,?,?,?,?,?)');
                $query->execute([$paymentId, $receipt['name'], $receipt['type'], strlen($receipt['bytes']), $storedName, $receipt['detected_amount_cents']]);
            }
            $db->commit();
        } catch (Throwable $error) {
            if ($db->inTransaction()) $db->rollBack();
            error_log($error->getMessage());
            respond(['error' => 'No se pudo guardar el reporte. Revisa el registro de Apache.'], 500);
        }
        respond(['ok' => true, 'message' => 'El pago se envio para revision.'], 201);
    }
    if ($action === 'review-payment' && $method === 'POST') {
        if ($user['role'] !== 'admin') respond(['error' => 'Solo el administrador puede revisar pagos.'], 403);
        $id = filter_var($data['payment_id'] ?? null, FILTER_VALIDATE_INT);
        $status = $data['status'] ?? '';
        $note = trim((string)($data['reviewer_note'] ?? ''));
        if (!$id || !in_array($status, ['approved', 'rejected'], true) || strlen($note) > 500) respond(['error' => 'Revisa la decision y la nota.'], 422);
        $query = $db->prepare("UPDATE payments SET status=?,reviewer_id=?,reviewer_note=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'");
        $query->execute([$status, $user['id'], $note ?: null, $id]);
        if ($query->rowCount() !== 1) respond(['error' => 'El reporte no existe o ya fue revisado.'], 409);
        respond(['ok' => true, 'message' => 'La revision se guardo.']);
    }
    respond(['error' => 'Accion no encontrada.'], 404);
} catch (Throwable $error) {
    error_log($error->getMessage());
    respond(['error' => 'Ocurrio un error interno. Revisa el registro de Apache.'], 500);
}
