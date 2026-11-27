#!/usr/bin/env python3
"""Check a student roster CSV before staff use it to create database records."""

import csv
import sys
from pathlib import Path

REQUIRED_COLUMNS = {"email", "parent_name", "student_name", "student_code"}


def validate(path: Path) -> list[str]:
    errors: list[str] = []
    seen_emails: set[str] = set()
    seen_codes: set[str] = set()

    try:
        with path.open("r", encoding="utf-8-sig", newline="") as file:
            reader = csv.DictReader(file)
            columns = set(reader.fieldnames or [])
            missing = REQUIRED_COLUMNS - columns
            if missing:
                return [f"Faltan columnas requeridas: {', '.join(sorted(missing))}."]

            for line, row in enumerate(reader, start=2):
                values = {key: (row.get(key) or "").strip() for key in REQUIRED_COLUMNS}
                if not all(values.values()):
                    errors.append(f"Fila {line}: hay campos obligatorios vacios.")
                    continue
                email = values["email"].casefold()
                code = values["student_code"].casefold()
                if "@" not in email or email.startswith("@") or email.endswith("@"):
                    errors.append(f"Fila {line}: correo no valido.")
                if email in seen_emails:
                    errors.append(f"Fila {line}: el correo aparece mas de una vez.")
                if code in seen_codes:
                    errors.append(f"Fila {line}: el codigo de estudiante esta duplicado.")
                seen_emails.add(email)
                seen_codes.add(code)
    except OSError as error:
        return [f"No se pudo leer el archivo: {error}"]
    except (UnicodeError, csv.Error) as error:
        return [f"El CSV no se pudo interpretar: {error}"]

    return errors


def main() -> int:
    if len(sys.argv) != 2:
        print("Uso: python scripts/validate_roster.py ruta/al/archivo.csv", file=sys.stderr)
        return 2

    errors = validate(Path(sys.argv[1]))
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1

    print("El archivo paso la validacion.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
