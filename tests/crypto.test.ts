import assert from 'node:assert/strict';
import {
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import { test } from 'node:test';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64Decode,
  base64DecodeBytes,
  base64Encode,
  base64EncodeBytes,
  decodeUtf8,
  encodeUtf8,
  md5Hex,
  sha256Hex,
  uuidV4,
} from '../src/core/crypto';
import {
  decryptResponse,
  encryptBody,
  REQ_IV,
  REQ_KEY,
  RESP_KEY,
  TOK_IV,
  TOK_KEY,
} from '../src/services/session';
import {
  feeAesDecrypt,
  feeAesEncrypt,
  FEE_KEY,
} from '../src/services/fee';

function nodeEncrypt(key: Buffer, iv: Buffer, plain: string): Buffer {
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
}

function nodeDecrypt(key: Buffer, iv: Buffer, encrypted: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(Buffer.from(encrypted)), decipher.final()]);
}

test('AES-128-CBC and Base64 match OpenSSL byte-for-byte', () => {
  const plaintext = '{"hello":"世界","emoji":"🟢"}';
  const expected = nodeEncrypt(
    Buffer.from('tVkdaRWRY0ZkV1Vr'),
    Buffer.from('VjFSQ1ZtVkQxRTlQ'),
    plaintext,
  );
  const encrypted = aesCbcEncrypt(REQ_KEY, REQ_IV, encodeUtf8(plaintext));
  assert.deepEqual(Buffer.from(encrypted), expected);
  assert.equal(decodeUtf8(aesCbcDecrypt(REQ_KEY, REQ_IV, encrypted)), plaintext);
  assert.equal(base64EncodeBytes(encrypted), expected.toString('base64'));
  assert.deepEqual(base64DecodeBytes(expected.toString('base64')), new Uint8Array(expected));
});

test('session encryption and x-token key match the reference algorithm', () => {
  const plain = '{"tel":"15100000000","xk":"01234567"}';
  const encryptedBase64 = encryptBody(plain);
  const expected = nodeEncrypt(
    Buffer.from('tVkdaRWRY0ZkV1Vr'),
    Buffer.from('VjFSQ1ZtVkQxRTlQ'),
    plain,
  ).toString('base64');
  assert.equal(encryptedBase64, expected);

  const tokenPlain = '01234567_/biz-orange/LN/uamonekeylogin/autoLogin_1_2';
  const token = base64EncodeBytes(
    aesCbcEncrypt(TOK_KEY, TOK_IV, encodeUtf8(tokenPlain)),
  );
  const expectedToken = nodeEncrypt(
    Buffer.from('bAIgvwAuA4tbDr9d'),
    Buffer.from('9791027341711819'),
    tokenPlain,
  ).toString('base64');
  assert.equal(token, expectedToken);
});

test('session response decryption supports single and double Base64', () => {
  const payload = {
    retCode: '000000',
    retDesc: 'ok',
    rspBody: { validityTerm: 1790000000000 },
  };
  const ciphertext = aesCbcEncrypt(
    RESP_KEY,
    REQ_IV,
    encodeUtf8(JSON.stringify(payload)),
  );
  const single = base64EncodeBytes(ciphertext);
  const double = base64Encode(single);
  assert.deepEqual(decryptResponse(single), payload);
  assert.deepEqual(decryptResponse(double), payload);
  assert.equal(decryptResponse('not-base64'), null);
});

test('fee encryption matches frontend vectors and decrypts nested payloads', () => {
  assert.equal(feeAesEncrypt('15100000000'), 'UG8rZ0lFWEZha3h3cXZxc29jUU1Xdz09');
  const nested =
    'MXRjU0VVTFdTU3N3ZXA3Qm8zWFpRWGNUb1NSeStNUFN3ZU1SNFpjYng1M0srRWFVdk9naktuZEplSnBXSHBFUg==';
  assert.deepEqual(feeAesDecrypt(nested), {
    realBalanceFee: '12.34',
    realFee: '8.90',
  });
  const encrypted = aesCbcEncrypt(FEE_KEY, FEE_KEY, encodeUtf8('{"ok":true}'));
  assert.deepEqual(
    JSON.parse(
      nodeDecrypt(
        Buffer.from('043AOQGK6ykklyZA'),
        Buffer.from('043AOQGK6ykklyZA'),
        encrypted,
      ).toString('utf8'),
    ),
    { ok: true },
  );
});

test('UTF-8, Base64, MD5, SHA-256 and UUID helpers are deterministic', () => {
  const text = '中国移动 🌐\u0000end';
  assert.equal(decodeUtf8(encodeUtf8(text)), text);
  assert.equal(base64Decode(base64Encode(text)), text);
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.match(
    uuidV4(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(base64Encode(''), '');
  assert.equal(base64Decode(''), '');
});

test('Base64 decoding accepts partial unpadded groups but rejects misplaced padding', () => {
  for (const [encoded, expected] of [['Zg', 'f'], ['Zg==', 'f'], ['Zm8', 'fo'], ['Zm9vZg', 'foof']] as const) {
    assert.equal(base64Decode(encoded), expected);
  }
  for (const invalid of ['Z', 'Zg=', 'AA=AA', '====', 'x===', 'A=BC']) {
    assert.throws(() => base64DecodeBytes(invalid), /Base64/);
  }
});
