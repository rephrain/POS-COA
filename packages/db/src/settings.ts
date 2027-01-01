import { readFileSync } from 'node:fs';

/** A setting from the environment, or for secrets from the file that `<name>_FILE` names. */
export function required(name: string): string {
  const file = process.env[`${name}_FILE`];
  // Editors and `echo` end a file with a line break, which is not part of the secret.
  const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
  if (!value) throw new Error(file ? `${name}_FILE names an empty file` : `${name} is required`);
  return value;
}

/** A database address. Its password can be in a file: for DATABASE_URL, DATABASE_PASSWORD_FILE. */
export function databaseUrl(name: 'DATABASE_URL' | 'MIGRATION_DATABASE_URL'): string {
  const url = new URL(required(name));
  const password = name.replace('URL', 'PASSWORD');
  if (process.env[`${password}_FILE`]) url.password = encodeURIComponent(required(password));
  return url.href;
}
