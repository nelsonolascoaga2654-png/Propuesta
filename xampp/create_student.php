<?php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { fwrite(STDERR, "Solo se ejecuta desde la terminal.\n"); exit(1); }
$config = require __DIR__ . '/config.php';
function askStudent(string $label): string { fwrite(STDOUT, $label); return trim((string)fgets(STDIN)); }
$email = strtolower(askStudent('Correo de la cuenta del padre/tutor: '));
$name = askStudent('Nombre del estudiante: ');
$code = askStudent('Codigo del estudiante: ');
$concept = askStudent('Concepto inicial (ej. Mensualidad noviembre): ');
$budget = askStudent('Presupuesto total en COP: ');
if (!filter_var($email, FILTER_VALIDATE_EMAIL) || $name === '' || strlen($name) > 150 || $code === '' || strlen($code) > 50 || $concept === '' || strlen($concept) > 120 || !preg_match('/\A(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?\z/', $budget)) {
    fwrite(STDERR, "Revisa los datos ingresados.\n"); exit(1);
}
[$whole, $fraction] = array_pad(explode('.', $budget, 2), 2, '');
$cents = ((int)$whole * 100) + (int)str_pad($fraction, 2, '0');
try {
    $db = new PDO("mysql:host={$config['host']};port={$config['port']};dbname={$config['database']};charset=utf8mb4", $config['user'], $config['password'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $parentQuery = $db->prepare("SELECT id FROM users WHERE email=? AND role='parent'");
    $parentQuery->execute([$email]);
    $parentId = $parentQuery->fetchColumn();
    if (!$parentId) throw new RuntimeException('No existe una cuenta de padre con ese correo.');
    $db->beginTransaction();
    $insert = $db->prepare('INSERT INTO students (parent_id,name,student_code) VALUES (?,?,?)');
    $insert->execute([$parentId, $name, $code]);
    $studentId = (int)$db->lastInsertId();
    $insert = $db->prepare('INSERT INTO payment_obligations (student_id,concept,total_due_cents) VALUES (?,?,?)');
    $insert->execute([$studentId, $concept, $cents]);
    $db->commit();
    fwrite(STDOUT, "Estudiante y obligacion creados correctamente.\n");
} catch (Throwable $error) {
    if (isset($db) && $db->inTransaction()) $db->rollBack();
    fwrite(STDERR, $error instanceof PDOException && $error->getCode() === '23000' ? "Ya existe un estudiante con ese codigo.\n" : $error->getMessage() . "\n");
    exit(1);
}
