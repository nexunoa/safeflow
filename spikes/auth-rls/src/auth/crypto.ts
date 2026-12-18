// PIN のハッシュ（Node.js の scrypt）、端末の秘密値・招待トークンの SHA-256、IP の HMAC。
// PIN の平文は DB に渡さない（DATABASE.md §3.13、SECURITY.md §3.3.1）。
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

// Better Auth のパスワードハッシュと同程度のパラメータ【初期案】。6桁の PIN は総当たりに弱いので、
// 防御の主体は「登録済み端末の秘密値がないと試せない」こと（D-011）と失敗回数のロック。
const SCRYPT = { N: 16384, r: 16, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 } as const;

function scrypt(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const { N, r, p, keylen, maxmem } = SCRYPT;
  const key = await scrypt(pin.normalize("NFKC"), salt, keylen, { N, r, p, maxmem });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, "base64url");
  const actual = await scrypt(pin.normalize("NFKC"), Buffer.from(saltB64, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 弱い PIN の拒否（SECURITY.md §3.3.1【初期案】）：6桁以上の数字、同じ数字の繰り返し・連番は不可 */
export function isAcceptablePin(pin: string): boolean {
  if (!/^\d{6,12}$/.test(pin)) return false;
  if (/^(\d)\1+$/.test(pin)) return false;
  const digits = [...pin].map(Number);
  const steps = digits.slice(1).map((d, i) => (d - digits[i] + 10) % 10);
  if (steps.every((s) => s === 1) || steps.every((s) => s === 9)) return false;
  return true;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hmacIp(ip: string, key: string): string {
  return createHmac("sha256", key).update(ip, "utf8").digest("hex");
}

/** 招待トークン・端末の秘密値など（256ビット、base64url） */
export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}
