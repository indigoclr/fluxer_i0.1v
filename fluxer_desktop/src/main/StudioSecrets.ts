// SPDX-License-Identifier: AGPL-3.0-or-later

import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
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

function readSecrets(dataBase: string): Record<string, string> {
	const path = secretPath(dataBase);
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8')) as SecretFileShape;
		return parsed.version === 1 && parsed.secrets != null ? {...parsed.secrets} : {};
	} catch {
		return {};
	}
}

function writeSecrets(dataBase: string, secrets: Record<string, string>): void {
	const path = secretPath(dataBase);
	mkdirSync(dirname(path), {recursive: true});
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify({version: 1, secrets} satisfies SecretFileShape), {mode: 0o600});
	renameSync(temp, path);
}

export function hasStudioSecret(dataBase: string, name: string): boolean {
	return typeof readSecrets(dataBase)[name] === 'string';
}

export function setStudioSecret(dataBase: string, name: string, value: string): void {
	if (!safeStorage.isEncryptionAvailable()) {
		throw new Error('OSの暗号化ストレージが利用できないため、トークンを保存できません（平文保存はしません）。');
	}
	const secrets = readSecrets(dataBase);
	secrets[name] = safeStorage.encryptString(value).toString('base64');
	writeSecrets(dataBase, secrets);
}

/** Returns the decrypted secret, or null when absent/undecryptable on this machine. */
export function getStudioSecret(dataBase: string, name: string): string | null {
	const encoded = readSecrets(dataBase)[name];
	if (encoded == null) return null;
	try {
		return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
	} catch {
		return null;
	}
}

export function clearStudioSecret(dataBase: string, name: string): void {
	const secrets = readSecrets(dataBase);
	if (!(name in secrets)) return;
	delete secrets[name];
	if (Object.keys(secrets).length === 0) {
		rmSync(secretPath(dataBase), {force: true});
		return;
	}
	writeSecrets(dataBase, secrets);
}
