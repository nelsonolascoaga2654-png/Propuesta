import { createInterface, emitKeypressEvents } from 'node:readline';
import { openDatabase } from '../database.js';
import { hashPassword } from '../security.js';

const role = process.argv[2];
if (!['admin', 'parent'].includes(role)) {
  console.error('Uso: npm run admin:create o npm run parent:create');
  process.exit(2);
}

function ask(prompt) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => readline.question(prompt, (answer) => {
    readline.close();
    resolve(answer.trim());
  }));
}

function askHidden(prompt) {
  const input = process.stdin;
  emitKeypressEvents(input);
  return new Promise((resolve, reject) => {
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      reject(new Error('Ejecute este comando en una terminal interactiva para proteger la contrasena.'));
      return;
    }
    let value = '';
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();
    const onKeypress = (character, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        input.setRawMode(false);
        input.off('keypress', onKeypress);
        process.stdout.write('\n');
        reject(new Error('Operacion cancelada.'));
      } else if (key.name === 'return' || key.name === 'enter') {
        input.setRawMode(false);
        input.off('keypress', onKeypress);
        process.stdout.write('\n');
        resolve(value);
      } else if (key.name === 'backspace') {
        value = value.slice(0, -1);
      } else if (!key.ctrl && !key.meta && character) {
        value += character;
      }
    };
    input.on('keypress', onKeypress);
  });
}

try {
  const name = await ask(role === 'admin' ? 'Nombre del administrador: ' : 'Nombre del padre o tutor: ');
  const email = (await ask('Correo electronico: ')).toLowerCase();
  const password = await askHidden('Contrasena (minimo 12 caracteres, entrada oculta): ');
  const confirmation = await askHidden('Repita la contrasena: ');
  if (!name || name.length > 150) throw new Error('El nombre es obligatorio y no debe superar 150 caracteres.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('Escriba un correo valido.');
  if (password.length < 12) throw new Error('La contrasena debe tener al menos 12 caracteres.');
  if (password !== confirmation) throw new Error('Las contrasenas no coinciden.');

  const db = openDatabase();
  try {
    db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(name, email, hashPassword(password), role);
  } catch (error) {
    if (String(error.message).includes('UNIQUE constraint failed')) {
      throw new Error('Ya existe una cuenta con ese correo.');
    }
    throw error;
  } finally {
    db.close();
  }
  console.log(`Cuenta ${role === 'admin' ? 'administrativa' : 'de padre o tutor'} creada para ${email}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
