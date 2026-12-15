import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type PushSendInput,
  type PushSendResult,
  type PushTransport,
  randomBytes,
} from "@unharness/protocol/server";

const VAPID_KEY_FILE = "usp-vapid.json";
const DEFAULT_VAPID_EXPIRATION_SECONDS = 12 * 60 * 60;
const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
const RFC8188_RECORD_SIZE = 4096;

const utf8Encoder = new TextEncoder();

export interface VapidKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly privateKeyJwk: JsonWebKey;
}

function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Validates raw base64url VAPID P-256 keys (65-byte uncompressed public point
 * `0x04 || x || y` and 32-byte private scalar `d`) and constructs the WebCrypto JWK.
 */
export function parseVapidKeyPair(publicKey: string, privateKey: string): VapidKeyPair {
  const pubBytes = base64UrlToBytes(publicKey.trim());
  if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
    throw new TypeError(
      `VAPID public key must be a 65-byte uncompressed P-256 point (got ${pubBytes.byteLength} bytes)`,
    );
  }
  const privBytes = base64UrlToBytes(privateKey.trim());
  if (privBytes.byteLength !== 32) {
    throw new TypeError(
      `VAPID private key must be a 32-byte P-256 scalar (got ${privBytes.byteLength} bytes)`,
    );
  }

  const x = bytesToBase64Url(pubBytes.subarray(1, 33));
  const y = bytesToBase64Url(pubBytes.subarray(33, 65));
  const d = bytesToBase64Url(privBytes);
  const normalizedPub = bytesToBase64Url(pubBytes);

  return {
    publicKey: normalizedPub,
    privateKey: d,
    privateKeyJwk: {
      kty: "EC",
      crv: "P-256",
      x,
      y,
      d,
      ext: true,
    },
  };
}

/** Generates a fresh ECDSA P-256 VAPID keypair synchronously. */
export function generateVapidKeyPairSync(): VapidKeyPair {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as JsonWebKey;
  if (!jwk.x || !jwk.y || !jwk.d) {
    throw new Error("Failed to export generated P-256 VAPID JWK");
  }
  const xBytes = base64UrlToBytes(jwk.x);
  const yBytes = base64UrlToBytes(jwk.y);
  const pubBytes = new Uint8Array(65);
  pubBytes[0] = 0x04;
  pubBytes.set(xBytes, 1);
  pubBytes.set(yBytes, 33);
  return parseVapidKeyPair(bytesToBase64Url(pubBytes), jwk.d);
}

/**
 * Loads VAPID keys from explicit options, environment variables
 * (`UNHARNESS_VAPID_PUBLIC_KEY` + `UNHARNESS_VAPID_PRIVATE_KEY`), or a persisted
 * mode-0600 file under `<stateDir>/usp-vapid.json` (auto-generating on first run).
 */
export function loadOrCreateVapidKeys(options: {
  stateDir: string;
  env?: Record<string, string | undefined>;
  vapidKeys?: { publicKey: string; privateKey: string };
}): VapidKeyPair {
  if (options.vapidKeys) {
    return parseVapidKeyPair(options.vapidKeys.publicKey, options.vapidKeys.privateKey);
  }

  const env = options.env ?? process.env;
  const envPub = env.UNHARNESS_VAPID_PUBLIC_KEY?.trim();
  const envPriv = env.UNHARNESS_VAPID_PRIVATE_KEY?.trim();
  if (envPub || envPriv) {
    if (!envPub || !envPriv) {
      throw new Error(
        "Both UNHARNESS_VAPID_PUBLIC_KEY and UNHARNESS_VAPID_PRIVATE_KEY must be set together",
      );
    }
    return parseVapidKeyPair(envPub, envPriv);
  }

  const keyPath = join(options.stateDir, VAPID_KEY_FILE);
  if (existsSync(keyPath)) {
    const st = lstatSync(keyPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`VAPID key file ${keyPath} must be a regular file, not a symlink`);
    }
    const raw = JSON.parse(readFileSync(keyPath, "utf8")) as {
      publicKey?: string;
      privateKey?: string;
    };
    if (!raw.publicKey || !raw.privateKey) {
      throw new Error(`Malformed VAPID key file: ${keyPath}`);
    }
    return parseVapidKeyPair(raw.publicKey, raw.privateKey);
  }

  const generated = generateVapidKeyPairSync();
  const serialized = `${JSON.stringify(
    {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
    },
    null,
    2,
  )}\n`;

  const fd = openSync(
    keyPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, serialized, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  chmodSync(keyPath, 0o600);
  return generated;
}

/**
 * Builds an RFC 8292 VAPID `Authorization` header (`vapid t=<ES256 JWT>, k=<pubkey>`)
 * using pure WebCrypto (`crypto.subtle`).
 */
export async function createVapidAuthHeader(input: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKeyJwk: JsonWebKey;
  expirationSeconds?: number;
  nowSeconds?: number;
}): Promise<string> {
  const aud = new URL(input.endpoint).origin;
  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = nowSec + (input.expirationSeconds ?? DEFAULT_VAPID_EXPIRATION_SECONDS);

  const headerB64 = bytesToBase64Url(
    utf8Encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const payloadB64 = bytesToBase64Url(
    utf8Encoder.encode(JSON.stringify({ aud, exp, sub: input.subject })),
  );
  const signingInput = `${headerB64}.${payloadB64}`;

  const signingKey = await crypto.subtle.importKey(
    "jwk",
    input.privateKeyJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      toArrayBufferBytes(utf8Encoder.encode(signingInput)),
    ),
  );

  const jwt = `${signingInput}.${bytesToBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${input.publicKey}`;
}

/**
 * Encrypts a Web Push payload using RFC 8291 (`Content-Encoding: aes128gcm`)
 * and RFC 8188 single-record framing using pure WebCrypto (`crypto.subtle`).
 */
export async function encryptWebPushPayload(input: {
  plaintext: Uint8Array;
  p256dh: string;
  auth: string;
  salt?: Uint8Array;
}): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlToBytes(input.p256dh);
  if (uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new TypeError("Subscription p256dh must be a 65-byte uncompressed P-256 public key");
  }
  const authSecret = base64UrlToBytes(input.auth);
  if (authSecret.byteLength !== 16) {
    throw new TypeError("Subscription auth secret must be 16 bytes");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    toArrayBufferBytes(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const asKeyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  // RFC 8291 §3.3: IKM = HKDF-SHA-256(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = concatBytes([
    utf8Encoder.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
  ]);
  const ecdhHkdfKey = await crypto.subtle.importKey(
    "raw",
    toArrayBufferBytes(ecdhSecret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBufferBytes(authSecret),
        info: toArrayBufferBytes(keyInfo),
      },
      ecdhHkdfKey,
      256,
    ),
  );

  // RFC 8291 §3.4: derive CEK (16 bytes) and NONCE (12 bytes) from IKM + 16-byte salt.
  const salt = input.salt ?? randomBytes(16);
  if (salt.byteLength !== 16) {
    throw new RangeError(`Web Push salt must be 16 bytes (got ${salt.byteLength})`);
  }
  const ikmHkdfKey = await crypto.subtle.importKey("raw", toArrayBufferBytes(ikm), "HKDF", false, [
    "deriveBits",
  ]);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBufferBytes(salt),
        info: toArrayBufferBytes(utf8Encoder.encode("Content-Encoding: aes128gcm\0")),
      },
      ikmHkdfKey,
      128,
    ),
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBufferBytes(salt),
        info: toArrayBufferBytes(utf8Encoder.encode("Content-Encoding: nonce\0")),
      },
      ikmHkdfKey,
      96,
    ),
  );

  // RFC 8188: append final-record delimiter 0x02 and encrypt with AES-128-GCM.
  const paddedPlaintext = new Uint8Array(input.plaintext.byteLength + 1);
  paddedPlaintext.set(input.plaintext);
  paddedPlaintext[input.plaintext.byteLength] = 0x02;

  const aesKey = await crypto.subtle.importKey(
    "raw",
    toArrayBufferBytes(cekBytes),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBufferBytes(nonceBytes) },
      aesKey,
      toArrayBufferBytes(paddedPlaintext),
    ),
  );

  // RFC 8188 header: salt(16) || rs(4, BE) || idlen(1 = 65) || as_public(65) || ciphertext
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, RFC8188_RECORD_SIZE, false);
  const idLenBytes = new Uint8Array([asPublicBytes.byteLength]);

  return concatBytes([salt, rsBytes, idLenBytes, asPublicBytes, ciphertext]);
}

/**
 * Pure-WebCrypto `PushTransport` implementing RFC 8291 (`aes128gcm`) and
 * RFC 8292 (VAPID ES256) with zero external dependencies.
 */
export function createWebPushTransport(options: {
  vapidKeys: VapidKeyPair;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): PushTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;

  return async (input: PushSendInput): Promise<PushSendResult> => {
    const plaintext = utf8Encoder.encode(JSON.stringify(input.message));
    const encryptedBody = await encryptWebPushPayload({
      plaintext,
      p256dh: input.subscription.keys.p256dh,
      auth: input.subscription.keys.auth,
    });
    const authHeader = await createVapidAuthHeader({
      endpoint: input.subscription.endpoint,
      subject: input.vapidSubject,
      publicKey: options.vapidKeys.publicKey,
      privateKeyJwk: options.vapidKeys.privateKeyJwk,
    });

    const response = await fetchImpl(input.subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: String(Math.max(0, Math.floor(input.ttlSeconds))),
        Urgency: input.urgency,
      },
      body: toArrayBufferBytes(encryptedBody),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.ok) {
      return { ok: true, status: response.status };
    }
    const gone = response.status === 404 || response.status === 410;
    return {
      ok: false,
      status: response.status,
      gone,
      error: `Push endpoint returned HTTP ${response.status}`,
    };
  };
}
