<?php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { fwrite(STDERR, "Solo se ejecuta desde la terminal.\n"); exit(1); }
$role = $argv[1] ?? '';
if (!in_array($role, ['admin', 'parent'], true)) { fwrite(STDERR, "Uso: php create_account.php admin|parent\n"); exit(1); }
$config = require __DIR__ . '/config.php';
function ask(string $label): string { fwrite(STDOUT, $label); return trim((string)fgets(STDIN)); }
$name = ask('Nombre: ');
$email = strtolower(ask('Correo: '));
$password = ask('Contrasena (se muestra al escribir): ');
$confirm = ask('Repite la contrasena: ');
if ($name === '' || strlen($name) > 150 || !filter_var($email, FILTER_VALIDATE_EMAIL) || strlen($password) < 12 || $password !== $confirm) {
    fwrite(STDERR, "Revisa el nombre, el correo y la contrasena (minimo 12 caracteres; ambas deben coincidir).\n"); exit(1);
}
try {
    $db = new PDO("mysql:host={$config['host']};port={$config['port']};dbname={$config['database']};charset=utf8mb4", $config['user'], $config['password'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $query = $db->prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)');
    $query->execute([$name, $email, password_hash($password, PASSWORD_DEFAULT), $role]);
    fwrite(STDOUT, "Cuenta {$role} creada: {$email}\n");
} catch (PDOException $error) {
    if ($error->getCode() === '23000') fwrite(STDERR, "Ya existe una cuenta con ese correo.\n");
    else { fwrite(STDERR, "No se pudo crear la cuenta. Verifica MySQL y el esquema.\n"); error_log($error->getMessage()); }
    exit(1);
}
