import { isRecord, type JsonObject } from './types';
import { cbc } from '@noble/ciphers/aes.js';
import { md5 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

export function decodeUtf8(bytes: Uint8Array, replaceInvalid = false): string {
  let output = '';
  let i = 0;
  const replacement = replaceInvalid ? '\ufffd' : '';
  const fail = (): string => {
    if (replaceInvalid) return '';
    throw new Error('UTF-8 编码不合法');
  };
  while (i < bytes.length) {
    const first = bytes[i++] || 0;
    let code: number;
    let needed: number;
    let minimum: number;
    if (first <= 0x7f) {
      code = first;
      needed = 0;
      minimum = 0;
    } else if (first >= 0xc2 && first <= 0xdf) {
      code = first & 0x1f;
      needed = 1;
      minimum = 0x80;
    } else if (first >= 0xe0 && first <= 0xef) {
      code = first & 0x0f;
      needed = 2;
      minimum = 0x800;
    } else if (first >= 0xf0 && first <= 0xf4) {
      code = first & 0x07;
      needed = 3;
      minimum = 0x10000;
    } else {
      const text = fail();
      output += text || replacement;
      continue;
    }
    if (i + needed > bytes.length) {
      const text = fail();
      output += text || replacement;
      break;
    }
    let valid = true;
    for (let j = 0; j < needed; j++) {
      const next = bytes[i + j] || 0;
      if ((next & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      code = (code << 6) | (next & 0x3f);
    }
    if (!valid || code < minimum || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      if (replaceInvalid) {
        output += '\ufffd';
      } else {
        fail();
      }
      continue;
    }
    i += needed;
    if (code <= 0xffff) {
      output += String.fromCharCode(code);
    } else {
      code -= 0x10000;
      output += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
    }
  }
  return output;
}

export function base64EncodeBytes(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] || 0;
    const b = i + 1 < bytes.length ? bytes[i + 1] || 0 : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] || 0 : 0;
    const triple = (a << 16) | (b << 8) | c;
    output += BASE64_ALPHABET[(triple >> 18) & 63];
    output += BASE64_ALPHABET[(triple >> 12) & 63];
    output += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63] : '=';
    output += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 63] : '=';
  }
  return output;
}

export function base64DecodeBytes(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '');
  const payload = clean.replace(/={1,2}$/, '');
  if (payload.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(payload) ||
      (payload.length !== clean.length && clean.length % 4 !== 0)) {
    throw new Error('Base64 内容不合法');
  }
  const bytes = new Uint8Array(Math.floor(payload.length * 6 / 8));
  let bits = 0;
  let available = 0;
  let index = 0;
  for (const ch of payload) {
    bits = (bits << 6) | BASE64_ALPHABET.indexOf(ch);
    available += 6;
    if (available >= 8) {
      available -= 8;
      bytes[index++] = (bits >> available) & 255;
    }
  }
  return bytes;
}

// A capture may wrap the original Base64 response in another Base64 layer.
// Keep the accepted formats bounded and never put a response body in an error.
export function decodeEncryptedJson(
  raw: string | Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
): JsonObject | null {
  let text = typeof raw === 'string' ? raw.trim() : decodeUtf8(raw, true).trim();
  for (let round = 0; round < 2 && text; round++) {
    let bytes: Uint8Array;
    try {
      bytes = base64DecodeBytes(text);
    } catch {
      return null;
    }
    const candidates = [bytes];
    try {
      const inner = decodeUtf8(bytes);
      if (/^[A-Za-z0-9+/=\s]+$/.test(inner)) candidates.push(base64DecodeBytes(inner));
    } catch {
      // Ordinary binary ciphertext is not UTF-8.
    }
    text = '';
    for (const candidate of candidates) {
      try {
        const plain = decodeUtf8(aesCbcDecrypt(key, iv, candidate)).trim();
        if (plain.startsWith('{')) {
          const result: unknown = JSON.parse(plain);
          if (isRecord(result)) return result;
        } else {
          text = plain;
        }
      } catch {
        // Try only the supported wrappers above.
      }
    }
  }
  return null;
}

export function base64Encode(text: string): string {
  return base64EncodeBytes(encodeUtf8(text));
}

export function base64Decode(text: string): string {
  return decodeUtf8(base64DecodeBytes(text));
}

export function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  return cbc(key, iv).encrypt(plaintext);
}

export function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  return cbc(key, iv).decrypt(ciphertext);
}

export function md5Hex(text: string): string {
  return bytesToHex(md5(encodeUtf8(text)));
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256(encodeUtf8(text)));
}

export function randomInt(minInclusive: number, maxInclusive: number): number {
  const span = maxInclusive - minInclusive + 1;
  const fraction = typeof crypto !== 'undefined' && crypto.getRandomValues
    ? (() => {
        const values = new Uint32Array(1);
        crypto.getRandomValues(values);
        return (values[0] || 0) / 0x100000000;
      })()
    : Math.random();
  return Math.floor(fraction * span) + minInclusive;
}

export function uuidV4(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    // QX has no Web Crypto on some builds. Used only for a non-secret request identifier.
    for (let i = 0; i < bytes.length; i++) bytes[i] = randomInt(0, 255);
  }
  bytes[6] = ((bytes[6] || 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] || 0) & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}
