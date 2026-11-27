import { createInterface } from 'node:readline';
import { openDatabase, amountToCents } from '../database.js';

function ask(prompt) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => readline.question(prompt, (answer) => {
    readline.close();
    resolve(answer.trim());
  }));
}

const parentEmail = (await ask('Correo de la cuenta del padre o tutor: ')).toLowerCase();
const name = await ask('Nombre del estudiante: ');
const concept = await ask('Concepto o periodo (ejemplo Mensualidad noviembre o Derecho de grado): ');
const studentCode = await ask('Codigo del estudiante: ');
const amount = await ask('Saldo total en COP (ejemplo 250000.00): ');
const dueCents = amountToCents(amount);

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail)) {
  console.error('Escriba un correo valido.');
  process.exit(1);
}
if (!name || name.length > 150 || !concept || concept.length > 120 || !studentCode || studentCode.length > 50) {
  console.error('El nombre, el concepto y el codigo del estudiante son obligatorios.');
  process.exit(1);
}
if (dueCents === null) {
  console.error('El saldo debe ser un numero positivo o cero, con hasta dos decimales.');
  process.exit(1);
}

const db = openDatabase();
try {
  const parent = db.prepare("SELECT id FROM users WHERE email = ? AND role = 'parent'").get(parentEmail);
  if (!parent) throw new Error('No existe una cuenta de padre o tutor con ese correo.');
  const createdStudent = db.prepare(`
    INSERT INTO students (parent_id, name, concept, student_code, total_due_cents)
    VALUES (?, ?, ?, ?, ?)
  `).run(parent.id, name, concept, studentCode, dueCents);
  db.prepare(`
    INSERT INTO payment_obligations (student_id, concept, total_due_cents) VALUES (?, ?, ?)
  `).run(createdStudent.lastInsertRowid, concept, dueCents);
  console.log(`Estudiante ${name} asociado a ${parentEmail}.`);
} catch (error) {
  if (String(error.message).includes('UNIQUE constraint failed')) {
    console.error('Ya existe un estudiante con ese codigo.');
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
} finally {
  db.close();
}
