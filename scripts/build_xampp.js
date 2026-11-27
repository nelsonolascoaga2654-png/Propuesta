import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const output = resolve(root, 'xampp-package');
mkdirSync(output, { recursive: true });
cpSync(resolve(root, 'dist'), output, { recursive: true });
for (const file of ['api.php', 'config.php', 'schema.sql', 'create_account.php', 'create_student.php', '.htaccess']) {
  cpSync(resolve(root, 'xampp', file), resolve(output, file));
}
const storage = resolve(output, 'storage', 'receipts');
mkdirSync(storage, { recursive: true });
writeFileSync(resolve(storage, '.htaccess'), "Require all denied\n");
writeFileSync(resolve(output, 'XAMPP-INSTRUCCIONES.txt'), `1. Copia esta carpeta completa a C:\\xampp\\htdocs\\controlpagos\\\n2. En XAMPP Control Panel inicia Apache y MySQL (XAMPP incluye MariaDB).\n3. Importa schema.sql desde http://localhost/phpmyadmin.\n4. Revisa config.php (por defecto root sin contrasena).\n5. Abre http://localhost/controlpagos/\n6. Abre CMD en C:\\xampp\\htdocs\\controlpagos.\n7. Crea admin o padre: C:\\xampp\\php\\php.exe create_account.php admin (o parent).\n8. Crea estudiantes: C:\\xampp\\php\\php.exe create_student.php\n`);
console.log('Paquete XAMPP listo en xampp-package.');
