// SPDX-License-Identifier: AGPL-3.0-or-later

import {closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {safeStorage} from 'electron';

/**
 * Encrypted secret storage for the studio feature set (Discord Bot
 * token). Secrets are encrypted with Electron safeStorage (DPAPI on
 * Windows, Keychain on macOS, libsecret/kwallet on Linux) and stored
 * inside the configured data directory — the portable folder in
 * portable mode.
 *
 * Portability note: safeStorage keys are bound to the host OS account,
 * so a token saved on one Windows PC cannot be decrypted on another.
 * That is deliberate: the folder can travel without carrying a usable
 * plaintext token, and the user re-enters it on the new machine. If
 * encryption is unavailable we refuse to save rather than fall back to
 * plaintext.
 */

const SECRET_FILE = join('studio', 'secrets.json');

interface SecretFileShape {
	readonly version: 1;
	readonly secrets: Readonly<Record<string, string>>;
}

function secretPath(dataBase: string): string {
	return join(dataBase, SECRET_FILE);
}

/** Secret names come from the profile: only a plain identifier is
 * ever a storage key, so a hand-edited profile cannot smuggle
 * `__proto__` (assignment silently dropped the token) or a path. */
export function isValidStudioSecretName(name: unknown): name is string {
	return (
		typeof name === 'string' &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) &&
		name !== '__proto__' && name !== 'constructor' && name !== 'prototype'
	);
}

function readSecrets(dataBase: string): Record<string, string> {
	const path = secretPath(dataBase);
	if (!existsSync(path)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
		if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
		const record = parsed as {version?: unknown; secrets?: unknown};
		if (record.version !== 1 || record.secrets == null || typeof record.secrets !== 'object' || Array.isArray(record.secrets)) {
			return {};
		}
		return Object.fromEntries(
			Object.entries(record.secrets as Record<string, unknown>).filter(
				(entry): entry is [string, string] => isValidStudioSecretName(entry[0]) && typeof entry[1] === 'string',
			),
		);
	} catch {
		return {};
	}
}

let secretWriteCounter = 0;

function writeSecrets(dataBase: string, secrets: Record<string, string>): void {
	const path = secretPath(dataBase);
	mkdirSync(dirname(path), {recursive: true});
	secretWriteCounter += 1;
	const temp = `${path}.tmp-${process.pid}-${secretWriteCounter}`;
	try {
		const fd = openSync(temp, 'w', 0o600);
		try {
			writeFileSync(fd, JSON.stringify({version: 1, secrets} satisfies SecretFileShape), {encoding: 'utf8'});
			try { fsyncSync(fd); } catch { /* durability is best-effort on some volumes */ }
		} finally {
			closeSync(fd);
		}
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, {force: true});
		throw error;
	}
}

export function hasStudioSecret(dataBase: string, name: string): boolean {
	return isValidStudioSecretName(name) && typeof readSecrets(dataBase)[name] === 'string';
}

export function setStudioSecret(dataBase: string, name: string, value: string): void {
	if (!isValidStudioSecretName(name)) throw new Error('トークンの保存名が不正です。');
	if (!safeStorage.isEncryptionAvailable()) {
		throw new Error('OSの暗号化ストレージが利用できないため、トークンを保存できません（平文保存はしません）。');
	}
	const secrets = readSecrets(dataBase);
	secrets[name] = safeStorage.encryptString(value).toString('base64');
	writeSecrets(dataBase, secrets);
}

/** Returns the decrypted secret, or null when absent/undecryptable on this machine. */
export function getStudioSecret(dataBase: string, name: string): string | null {
	if (!isValidStudioSecretName(name)) return null;
	const encoded = readSecrets(dataBase)[name];
	if (encoded == null) return null;
	try {
		return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
	} catch {
		return null;
	}
}

export function clearStudioSecret(dataBase: string, name: string): void {
	if (!isValidStudioSecretName(name)) return;
	const secrets = readSecrets(dataBase);
	if (!(name in secrets)) return;
	delete secrets[name];
	if (Object.keys(secrets).length === 0) {
		rmSync(secretPath(dataBase), {force: true});
		return;
	}
	writeSecrets(dataBase, secrets);
}
