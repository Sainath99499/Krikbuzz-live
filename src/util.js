import crypto from 'node:crypto';

export const BUCKETS = ['0-5', '6-10', '11+'];

export function normalizeBucket(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2) {
    return BUCKETS[value];
  }
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s+/g, '').replace('plus', '+').toLowerCase();
  return BUCKETS.includes(cleaned) ? cleaned : null;
}

export function bucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 for the exact bucket, 3 for an adjacent bucket, otherwise 0. */
export function pointsForPrediction(predictedBucket, actualRuns) {
  const predicted = BUCKETS.indexOf(predictedBucket);
  const actual = BUCKETS.indexOf(bucketForRuns(actualRuns));
  if (predicted < 0 || actual < 0) return 0;
  const distance = Math.abs(predicted - actual);
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

export function oversDisplay(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(score, legalBalls) {
  if (!legalBalls) return 0;
  return Math.round((score / (legalBalls / 6)) * 100) / 100;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, salt, expectedHex] = String(stored).split(':');
    if (scheme !== 'scrypt' || !salt || !expectedHex) return false;
    const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(expectedHex, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const b64url = (input) => Buffer.from(input).toString('base64url');

export function signToken(user, secret, ttlSeconds = 7 * 24 * 60 * 60) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({
    sub: user.id, email: user.email, name: user.name, role: user.role,
    iat: now, exp: now + ttlSeconds,
  }));
  const signature = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function verifyToken(token, secret) {
  try {
    const [header, payload, signature] = String(token).split('.');
    if (!header || !payload || !signature) return null;
    const expected = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export function isEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}
