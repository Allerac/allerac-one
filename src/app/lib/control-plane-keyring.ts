/**
 * File-based keyring loader for the V2.1 Control Plane Bridge.
 *
 * - Unit side (<keyringDir>/unit-bridge-hashes.json): stores only SHA-256 hex
 *   digests of accepted read and optional write tokens. Verified in constant
 *   time with crypto.timingSafeEqual. Hot-reloads when the file mtime or size
 *   changes (supporting atomic mv rotation on a :ro directory mount).
 * - Control Plane side (<keyringDir>/control-plane-tokens.json): stores
 *   per-Unit outbound tokens keyed by validated Unit slug (UNIT_NAME_RE).
 *   Never logs or exposes token values.
 *
 * Fails closed on missing, unreadable, oversized, or malformed keyring files.
 */

import { createHash, timingSafeEqual } from 'crypto';
import { open, stat } from 'fs/promises';
import path from 'path';
import {
  BRIDGE_HOSTNAME_RE,
  controlPlaneKeyringDir,
} from '@/app/lib/control-plane-bridge-config';
import { UNIT_NAME_RE } from '@/app/lib/units-inventory';

export const UNIT_HASHES_FILE = 'unit-bridge-hashes.json';
export const CONTROL_PLANE_TOKENS_FILE = 'control-plane-tokens.json';
export const MAX_KEYRING_BYTES = 256 * 1024;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type BridgeScope = 'read' | 'write';

export interface UnitBridgeKeyring {
  schemaVersion: 1;
  unit: string | null;
  readHashes: Buffer[];
  writeHashes: Buffer[];
}

export interface ControlPlaneUnitCredential {
  unit: string;
  readToken: string | null;
  writeToken: string | null;
  host: string | null;
  port: number | null;
}

export interface ControlPlaneKeyring {
  schemaVersion: 1;
  units: Map<string, ControlPlaneUnitCredential>;
}

interface CachedEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

const unitCache = new Map<string, CachedEntry<UnitBridgeKeyring>>();
const cpCache = new Map<string, CachedEntry<ControlPlaneKeyring>>();

export function clearKeyringCache(): void {
  unitCache.clear();
  cpCache.clear();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readCappedJsonFile(
  filePath: string,
): Promise<{ ok: true; text: string; mtimeMs: number; size: number } | { ok: false }> {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return { ok: false };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_KEYRING_BYTES) return { ok: false };
    const buffer = Buffer.alloc(MAX_KEYRING_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_KEYRING_BYTES) return { ok: false };
    return {
      ok: true,
      text: buffer.subarray(0, total).toString('utf8'),
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  } catch {
    return { ok: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseHashList(raw: unknown): Buffer[] | null {
  if (raw === undefined || raw === null) return [];
  const items = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
  if (!items || items.length > 16) return null;
  const out: Buffer[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || !SHA256_HEX_RE.test(item)) return null;
    out.push(Buffer.from(item.toLowerCase(), 'hex'));
  }
  return out;
}

function parseUnitKeyring(text: string): UnitBridgeKeyring | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) return null;

  let unit: string | null = null;
  if (parsed.unit !== undefined && parsed.unit !== null) {
    if (typeof parsed.unit !== 'string' || !UNIT_NAME_RE.test(parsed.unit)) return null;
    unit = parsed.unit;
  }

  const readHashes = parseHashList(parsed.read);
  const writeHashes = parseHashList(parsed.write);
  if (readHashes === null || writeHashes === null) return null;
  if (readHashes.length === 0 && writeHashes.length === 0) return null;

  return {
    schemaVersion: 1,
    unit,
    readHashes,
    writeHashes,
  };
}

function parseControlPlaneKeyring(text: string): ControlPlaneKeyring | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.units)) {
    return null;
  }

  const units = new Map<string, ControlPlaneUnitCredential>();
  for (const [slug, rawEntry] of Object.entries(parsed.units)) {
    if (!UNIT_NAME_RE.test(slug) || !isRecord(rawEntry)) continue;
    const readToken = typeof rawEntry.read === 'string' && rawEntry.read.trim().length >= 16
      ? rawEntry.read.trim()
      : null;
    const writeToken = typeof rawEntry.write === 'string' && rawEntry.write.trim().length >= 16
      ? rawEntry.write.trim()
      : null;
    if (!readToken && !writeToken) continue;

    let host: string | null = null;
    if (typeof rawEntry.host === 'string' && BRIDGE_HOSTNAME_RE.test(rawEntry.host.trim())) {
      host = rawEntry.host.trim();
    }

    let port: number | null = null;
    if (
      typeof rawEntry.port === 'number'
      && Number.isInteger(rawEntry.port)
      && rawEntry.port >= 1
      && rawEntry.port <= 65535
    ) {
      port = rawEntry.port;
    }

    units.set(slug, { unit: slug, readToken, writeToken, host, port });
  }

  return { schemaVersion: 1, units };
}

export async function loadUnitBridgeKeyring(
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<UnitBridgeKeyring | null> {
  const dir = options.dir ?? controlPlaneKeyringDir(options.env);
  const filePath = path.join(dir, UNIT_HASHES_FILE);

  const cached = unitCache.get(filePath);
  if (cached) {
    try {
      const st = await stat(filePath);
      if (st.isFile() && st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
        return cached.value;
      }
    } catch {
      unitCache.delete(filePath);
      return null;
    }
  }

  const readRes = await readCappedJsonFile(filePath);
  if (!readRes.ok) {
    unitCache.delete(filePath);
    return null;
  }
  const parsed = parseUnitKeyring(readRes.text);
  if (!parsed) {
    unitCache.delete(filePath);
    return null;
  }

  unitCache.set(filePath, { mtimeMs: readRes.mtimeMs, size: readRes.size, value: parsed });
  return parsed;
}

function matchesAnyDigest(digest: Buffer, candidates: Buffer[]): boolean {
  let matched = false;
  for (const candidate of candidates) {
    if (candidate.length === digest.length && timingSafeEqual(digest, candidate)) {
      matched = true;
    }
  }
  return matched;
}

export type VerifyBridgeTokenResult =
  | { ok: true; scope: BridgeScope }
  | { ok: false; reason: 'missing_keyring' | 'invalid_token' | 'insufficient_scope' };

export async function verifyUnitBridgeToken(
  token: string,
  requiredScope: BridgeScope,
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<VerifyBridgeTokenResult> {
  if (!token || token.length < 16 || token.length > 512) {
    return { ok: false, reason: 'invalid_token' };
  }

  const keyring = await loadUnitBridgeKeyring(options);
  if (!keyring) {
    return { ok: false, reason: 'missing_keyring' };
  }

  const digest = createHash('sha256').update(token, 'utf8').digest();
  const isRead = matchesAnyDigest(digest, keyring.readHashes);
  const isWrite = matchesAnyDigest(digest, keyring.writeHashes);

  if (requiredScope === 'read') {
    if (isRead) return { ok: true, scope: 'read' };
    if (isWrite) return { ok: false, reason: 'insufficient_scope' };
    return { ok: false, reason: 'invalid_token' };
  }

  if (isWrite) return { ok: true, scope: 'write' };
  if (isRead) return { ok: false, reason: 'insufficient_scope' };
  return { ok: false, reason: 'invalid_token' };
}

export async function loadControlPlaneKeyring(
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<ControlPlaneKeyring | null> {
  const dir = options.dir ?? controlPlaneKeyringDir(options.env);
  const filePath = path.join(dir, CONTROL_PLANE_TOKENS_FILE);

  const cached = cpCache.get(filePath);
  if (cached) {
    try {
      const st = await stat(filePath);
      if (st.isFile() && st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
        return cached.value;
      }
    } catch {
      cpCache.delete(filePath);
      return null;
    }
  }

  const readRes = await readCappedJsonFile(filePath);
  if (!readRes.ok) {
    cpCache.delete(filePath);
    return null;
  }
  const parsed = parseControlPlaneKeyring(readRes.text);
  if (!parsed) {
    cpCache.delete(filePath);
    return null;
  }

  cpCache.set(filePath, { mtimeMs: readRes.mtimeMs, size: readRes.size, value: parsed });
  return parsed;
}

export async function getControlPlaneUnitCredential(
  unit: string,
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<ControlPlaneUnitCredential | null> {
  if (!UNIT_NAME_RE.test(unit)) return null;
  const keyring = await loadControlPlaneKeyring(options);
  if (!keyring) return null;
  return keyring.units.get(unit) ?? null;
}

export async function listEnrolledUnitNames(
  options: { dir?: string; env?: Record<string, string | undefined> } = {},
): Promise<Set<string>> {
  const keyring = await loadControlPlaneKeyring(options);
  if (!keyring) return new Set();
  return new Set(keyring.units.keys());
}
