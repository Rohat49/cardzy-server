'use strict';

// iOS (StoreKit 2) satın alma doğrulaması: uygulama, Apple'ın imzaladığı
// işlem kaydını (JWS) gönderir. İmza zinciri Apple Root CA - G3'e kadar
// doğrulanır; ek anahtar veya Apple'a istek gerekmez.
const { X509Certificate, verify } = require('crypto');

// SHA-256: 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
const APPLE_ROOT_CA_G3 = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----`;

// Apple'a özel sertifika uzantıları (OID'lerin DER kodu).
const LEAF_OID = Buffer.from('060a2a864886f76364060b01', 'hex'); // 1.2.840.113635.100.6.11.1
const INTERMEDIATE_OID = Buffer.from('060a2a864886f763640602 01'.replace(/ /g, ''), 'hex'); // 1.2.840.113635.100.6.2.1

const ALLOWED_ENVIRONMENTS = new Set(['Production', 'Sandbox']);

function fail(code) {
  return new Error(code);
}

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch (_) {
    throw fail('APPLE_JWS_MALFORMED');
  }
}

function checkValidAt(cert, nowMs) {
  if (Date.parse(cert.validFrom) > nowMs || Date.parse(cert.validTo) < nowMs) {
    throw fail('APPLE_CERT_EXPIRED');
  }
}

/**
 * İmzalı işlemi doğrular ve içeriğini döndürür; geçersizse hata fırlatır.
 * @param {string} jws Uygulamadan gelen serverVerificationData
 * @param {{bundleId: string, productId: string, rootPem?: string, nowMs?: number}} options
 */
function verifyAppleTransaction(jws, { bundleId, productId, rootPem = APPLE_ROOT_CA_G3, nowMs = Date.now() }) {
  const parts = String(jws || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) throw fail('APPLE_JWS_MALFORMED');
  const header = decodePart(parts[0]);
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length !== 3) {
    throw fail('APPLE_JWS_MALFORMED');
  }

  let leaf;
  let intermediate;
  let root;
  try {
    [leaf, intermediate, root] = header.x5c.map((b64) => new X509Certificate(Buffer.from(b64, 'base64')));
  } catch (_) {
    throw fail('APPLE_JWS_MALFORMED');
  }

  const trustedRoot = new X509Certificate(rootPem);
  if (!root.raw.equals(trustedRoot.raw)) throw fail('APPLE_ROOT_MISMATCH');
  if (!intermediate.ca || !intermediate.checkIssued(trustedRoot) || !intermediate.verify(trustedRoot.publicKey)) {
    throw fail('APPLE_CHAIN_INVALID');
  }
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) {
    throw fail('APPLE_CHAIN_INVALID');
  }
  if (!intermediate.raw.includes(INTERMEDIATE_OID) || !leaf.raw.includes(LEAF_OID)) {
    throw fail('APPLE_CHAIN_INVALID');
  }
  for (const c of [leaf, intermediate, trustedRoot]) checkValidAt(c, nowMs);

  const signatureOk = verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url'),
  );
  if (!signatureOk) throw fail('APPLE_SIGNATURE_INVALID');

  const tx = decodePart(parts[1]);
  if (tx.bundleId !== bundleId) throw fail('APPLE_BUNDLE_MISMATCH');
  if (tx.productId !== productId) throw fail('APPLE_PRODUCT_MISMATCH');
  if (tx.type !== 'Consumable') throw fail('APPLE_TYPE_MISMATCH');
  if (!ALLOWED_ENVIRONMENTS.has(tx.environment)) throw fail('APPLE_ENVIRONMENT_REJECTED');
  if (tx.revocationDate) throw fail('APPLE_PURCHASE_REVOKED');
  if (!tx.transactionId || !/^\d+$/.test(String(tx.transactionId))) throw fail('APPLE_JWS_MALFORMED');
  return tx;
}

module.exports = { verifyAppleTransaction, APPLE_ROOT_CA_G3 };
