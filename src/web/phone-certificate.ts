import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';

// Only the fixed X.509 profile used for a single phone connection. Node produces
// the key, signature and SPKI, and parses the resulting certificate before use.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const hex = (s: string) => Buffer.from(s, 'hex');
function utc(ms: number) {
  const digits = new Date(ms).toISOString().slice(2, 19).replace(/\D/g, '');
  return der(0x17, Buffer.from(digits + 'Z'));
}

export function phoneCertificate(hosts: string | readonly string[]) {
  const list = [...new Set((Array.isArray(hosts) ? hosts : [hosts]).map(h => h.trim()).filter(Boolean))];
  if (list.length === 0) throw Error('手机连接证书缺少有效地址');
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signatureAlgorithm = seq(hex('06082a8648ce3d040302')); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(hex('0603550403'), der(0x0c, Buffer.from('Brainstormic')))));
  const ips = list.map(host => der(0x87, Buffer.from(host.split('.').map(Number))));
  const altName = seq(hex('0603551d11'), der(0x04, seq(...ips)));
  const now = Date.now();
  const body = seq(
    hex('a003020102'), der(0x02, Buffer.from([1]), randomBytes(16)), signatureAlgorithm, name,
    seq(utc(now - 3600_000), utc(now + 86400_000)), name,
    publicKey.export({ format: 'der', type: 'spki' }), der(0xa3, seq(altName)),
  );
  const signature = sign('sha256', body, privateKey);
  const leaf = new X509Certificate(seq(body, signatureAlgorithm, der(0x03, Buffer.from([0]), signature)));
  if (!leaf.verify(publicKey) || list.some(host => !leaf.checkIP(host))) throw Error('手机连接证书生成失败');
  return {
    cert: leaf.toString(), key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    pin: leaf.fingerprint256.replaceAll(':', '').toLowerCase(),
  };
}
