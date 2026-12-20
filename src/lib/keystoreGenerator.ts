import forge from 'node-forge';

export interface GeneratedKeystore {
  filename: string;
  alias: string;
  password: string;
  base64: string;
  bytes: Uint8Array;
  sha256Fingerprint: string;
  validFrom: string;
  validTo: string;
}

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/**
 * Generates a shell-safe random alphanumeric password using Web Crypto.
 */
export function generateStrongKeystorePassword(length = 20): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function sanitizeAlias(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned || 'cloudstream_forge';
}

function formatFingerprint(hex: string): string {
  const upper = hex.toUpperCase();
  const pairs: string[] = [];
  for (let i = 0; i < upper.length; i += 2) {
    pairs.push(upper.slice(i, i + 2));
  }
  return pairs.join(':');
}

/**
 * Generates a real RSA-2048 self-signed X.509 certificate packaged as a
 * PKCS#12 (.p12) keystore 100% locally in the browser/WebView (no server upload).
 * Compatible directly with Android `apksigner` and `keytool`.
 */
export async function generateAndroidKeystore(options?: {
  alias?: string;
  password?: string;
  commonName?: string;
  validityDays?: number;
}): Promise<GeneratedKeystore> {
  const alias = sanitizeAlias(options?.alias || 'cloudstream_forge');
  const password = (options?.password || '').trim() || generateStrongKeystorePassword(20);
  if (password.length < 6) {
    throw new Error('签名密码至少需要 6 位字符（Android 规范要求）');
  }
  const commonName = (options?.commonName || 'CloudStreamForge').trim() || 'CloudStreamForge';
  const validityDays = options?.validityDays ?? 10000;

  // Yield to UI before CPU-intensive RSA-2048 generation on mobile devices
  const keypair = await new Promise<forge.pki.rsa.KeyPair>((resolve, reject) => {
    forge.pki.rsa.generateKeyPair({ bits: 2048, workers: -1 }, (err, pair) => {
      if (err) reject(err);
      else resolve(pair);
    });
  });

  const cert = forge.pki.createCertificate();
  cert.publicKey = keypair.publicKey;

  const serialBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(serialBytes);
  // Ensure positive ASN.1 INTEGER serial number (MSB < 0x80)
  serialBytes[0] = serialBytes[0] & 0x7f;
  cert.serialNumber = Array.from(serialBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const now = new Date();
  const expires = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);
  cert.validity.notBefore = now;
  cert.validity.notAfter = expires;

  const attrs: forge.pki.CertificateField[] = [
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: 'Personal' },
    { name: 'countryName', value: 'CN' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true },
    {
      name: 'keyUsage',
      keyCertSign: true,
      digitalSignature: true,
      keyEncipherment: true,
    },
    { name: 'subjectKeyIdentifier' },
  ]);

  cert.sign(keypair.privateKey, forge.md.sha256.create());

  const certDer = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  const sha256Md = forge.md.sha256.create();
  sha256Md.update(certDer, 'raw');
  const sha256Fingerprint = formatFingerprint(sha256Md.digest().toHex());

  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keypair.privateKey, [cert], password, {
    algorithm: '3des',
    friendlyName: alias,
    generateLocalKeyId: true,
  });

  const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
  const bytes = new Uint8Array(p12Der.length);
  for (let i = 0; i < p12Der.length; i++) {
    bytes[i] = p12Der.charCodeAt(i);
  }

  return {
    filename: `${alias}-release.p12`,
    alias,
    password,
    base64: uint8ToBase64(bytes),
    bytes,
    sha256Fingerprint,
    validFrom: now.toISOString().slice(0, 10),
    validTo: expires.toISOString().slice(0, 10),
  };
}
