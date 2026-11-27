# Control de pagos institucional

Aplicacion local para que las familias consulten saldos y reporten pagos, y para que el personal administrativo los revise. Los reportes no son cobros ni confirmaciones bancarias automaticas.

## Requisitos

- Node.js 22.13 o posterior (incluye npm).
- El modo Node usa SQLite integrado. El modo XAMPP usa PHP y MariaDB/MySQL.

## Iniciar en Windows

Haz doble clic en `Iniciar.bat`. La primera vez instala las dependencias, inicia la aplicacion y abre `http://127.0.0.1:5173` en el navegador predeterminado. El iniciador comprueba que la pagina responda antes de abrirla y reutiliza el servidor si ya esta encendido. Deja abierta la ventana de terminal `ControlPagos` mientras la usas; al cerrarla se apaga el servidor.

Tambien puedes abrir una terminal en la carpeta del proyecto y ejecutar (manteniendola abierta):

```bat
npm install
npm run dev
```

La base de datos se crea automaticamente en `data\control-pagos.sqlite`; permanece en ese equipo entre reinicios. No borres ese archivo: contiene las cuentas y los reportes.

## Crear cuentas

No hay usuarios ni contrasenas predeterminados. En una terminal abierta en la carpeta del proyecto:

```bat
npm run admin:create
npm run parent:create
npm run student:create
```

El primer comando pide nombre, correo y contrasena de administrador. El segundo crea una cuenta de padre o tutor. El tercero asocia un estudiante a la familia mediante su correo y solicita nombre, concepto inicial, codigo y presupuesto. La contrasena se solicita sin mostrarla y debe tener al menos 12 caracteres. Crea primero la cuenta del padre antes de registrar su estudiante.

Para dar acceso a una familia, ejecuta `npm run parent:create` y crea la cuenta con el correo y la contrasena que compartirás de forma privada. Luego ejecuta `npm run student:create` y usa el mismo correo para asociar uno o más estudiantes. El padre inicia sesión en la misma dirección local que administración; la aplicación muestra automáticamente el portal de familias según su rol.

En **Reportar un pago**, la familia puede adjuntar un comprobante PDF, JPG, PNG o WEBP de hasta 3 MB. El archivo es opcional y se guarda bajo `data/receipts`, fuera de los archivos públicos. Administración puede descargarlo desde el reporte.

Administración puede crear varias obligaciones por estudiante, como `Mensualidad noviembre` y `Derecho de grado`, cada una con su propio presupuesto en COP. Los padres seleccionan el concepto al reportar el abono. Los reportes aprobados se descuentan solo de esa obligación; los pendientes se muestran aparte. Al adjuntar una imagen JPG, PNG o WEBP, el OCR en español intenta extraer el monto y lo muestra como sugerencia a administración. La primera lectura requiere conexión a internet para cargar el modelo de idioma; Tesseract.js conserva en caché los datos descargados. Los PDF se adjuntan para revisión manual, ya que Tesseract.js no procesa PDF directamente. El OCR no comprueba con el banco que una transferencia exista y nunca aprueba un pago automáticamente: administración debe cotejar el comprobante y decidir.

Desde el panel, administración define el porcentaje global para hermanos; se activa automáticamente en las cuentas con dos o más estudiantes. Cada obligación también permite definir un porcentaje y una fecha límite de pronto pago, disponible para todas las familias. Ambos descuentos se acumulan. Para conservar el descuento de pronto pago, los reportes que completen el valor con descuento deben enviarse antes de la fecha y aprobarse; un reporte rechazado recalcula el saldo.

Después de actualizar esta versión, ejecuta `npm install` para incorporar Tesseract.js. Si el servidor está corriendo, deténlo con `Ctrl+C` y vuelve a iniciarlo con `npm run dev`.

Para entrar como administrador, inicia sesion con el correo y la contrasena elegidos al ejecutar `npm run admin:create`. No se crea una cuenta de forma implicita ni se almacena una contrasena predeterminada.

## Pruebas y compilacion

```bat
npm test
npm run build
```

Para ejecutar la compilacion desde un solo servidor local:

```bat
npm run build
npm start
```

Abre `http://127.0.0.1:8000`. La aplicacion queda disponible solo en este equipo.

## Archivos de matricula

El validador opcional `scripts/validate_roster.py` revisa un CSV con las columnas `email,parent_name,student_name,student_code`; no importa datos ni contrasenas:

```bat
python scripts/validate_roster.py ruta\al\archivo.csv
```

Antes de exponer el sistema fuera del equipo local, requiere una revision de seguridad, HTTPS, copias de seguridad y una politica de privacidad. Solo personal autorizado debe aprobar pagos.

Antes de usar cuentas reales, completa los campos entre corchetes de `public/privacy.html`: identidad/NIT de la institución, canales para derechos y reclamos, proveedores/países y plazos de conservación. El portal solicita una aceptación expresa, no premarcada, a cada usuario y registra usuario, versión y fecha antes de mostrar información o permitir operaciones. Si cambia sustancialmente la política, actualiza `privacyPolicyVersion` en `src/main.jsx` y `server.js`, y `PRIVACY_POLICY_VERSION` en `xampp/api.php`; la nueva versión pedirá una nueva aceptación. La política incluida es un borrador que la institución debe adaptar y revisar jurídicamente; el software no reemplaza esa revisión ni la autorización previa que corresponda para los datos de estudiantes menores de edad.

## Ejecutar con XAMPP (Apache + MariaDB)

El modo Node usa SQLite en `data/control-pagos.sqlite`. El modo XAMPP usa MariaDB/MySQL y PHP de XAMPP; son bases independientes y los registros no se sincronizan entre ellas. XAMPP para Windows incluye Apache, MariaDB, PHP y phpMyAdmin; el panel de control inicia y detiene los servicios.

Genera el paquete web para Apache desde la carpeta del proyecto:

```bat
npm install
npm run build:xampp
```

Copia la carpeta `xampp-package` completa a `C:\xampp\htdocs\controlpagos`. En el panel de XAMPP inicia **Apache** y **MySQL**. Abre `http://localhost/phpmyadmin` e importa `C:\xampp\htdocs\controlpagos\schema.sql`. Si configuraste una contraseña para `root`, cambia los datos de `config.php` dentro de `controlpagos`; la configuración inicial supone `root` sin contraseña.

En CMD, crea el administrador, las familias y los estudiantes:

```bat
cd /d C:\xampp\htdocs\controlpagos
C:\xampp\php\php.exe create_account.php admin
C:\xampp\php\php.exe create_account.php parent
C:\xampp\php\php.exe create_student.php
```

Después abre `http://localhost/controlpagos/`. Como administrador, crea las obligaciones y sus presupuestos; la familia entra en la misma dirección con la cuenta registrada. Para actualizar la interfaz, repite `npm run build:xampp` y copia el contenido actualizado de `xampp-package` a `htdocs`.

El modo XAMPP lee las imágenes en el navegador con OCR en español. La primera lectura necesita internet para cargar Tesseract.js y el modelo; los PDF se guardan para revisión manual. Aunque el OCR sugiera un monto, no verifica una transferencia con el banco ni aprueba pagos automáticamente.

## Publicar en Render

El archivo `render.yaml` configura el servicio web para compilar React y servir la API Node en la misma URL. Este despliegue usa SQLite; las cuentas y pagos creados en XAMPP/MariaDB no se copian automáticamente.

1. Sube este proyecto a un repositorio privado de GitHub. No subas `data`, `.env`, contraseñas ni comprobantes.
2. En Render, crea un **Blueprint** y conecta ese repositorio para que lea `render.yaml`.
3. En las variables de entorno del servicio define `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD` (mínimo 12 caracteres) e `INITIAL_ADMIN_NAME` antes del primer inicio. Se crea ese administrador solo cuando la base está vacía. Tras confirmar el primer acceso, elimina `INITIAL_ADMIN_PASSWORD` de las variables.
4. Render compilará con `npm ci && npm run build` y arrancará con `npm start`. Al terminar, abre la URL `onrender.com` que muestra el servicio.

El Blueprint adjunta un disco persistente en `/var/data`, donde se guardan la base SQLite y los comprobantes. Mantén **una sola instancia**. Render no conserva archivos locales en el plan gratuito; el disco persistente requiere un servicio de pago. Si despliegas sin disco, los registros podrían perderse al reiniciar o publicar cambios. El disco también impide el despliegue sin interrupción durante actualizaciones.

Este modo no usa la MariaDB de tu computador: una app en Render no puede acceder al `localhost` de tu PC. Para usar MariaDB en producción se necesita una base accesible desde internet o alojada como servicio privado junto a la app, además de adaptar las credenciales y mantenerla respaldada.
