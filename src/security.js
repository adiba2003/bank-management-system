'use strict';

const crypto = require('node:crypto');
const config = require('./config');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function generateRef(prefix = 'TXN') {
  const now = new Date();
  const y = now.getFullYear().toString().slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}${y}${m}${d}${rand}`;
}

function generateAccountNumber(accountType = 'SAVINGS') {
  const typeDigit = accountType === 'CURRENT' ? '2' : accountType === 'SALARY' ? '3' : '1';
  const branchCode = '104';
  const randomDigits = String(crypto.randomInt(10000000, 99999999));
  return `${branchCode}${typeDigit}${randomDigits}`;
}

function generateSchemeNumber(prefix) {
  return `${prefix}-${String(crypto.randomInt(100000, 999999))}`;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch (_) {
      cookies[key] = value;
    }
  }
  return cookies;
}

function buildSessionCookie(token, maxAgeSeconds, { secure = false } = {}) {
  return `${config.SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function buildClearSessionCookie({ secure = false } = {}) {
  return `${config.SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function safeCsvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function calculateEmi(principal, annualRatePercent, termMonths) {
  const p = Number(principal);
  const n = Number(termMonths);
  const r = Number(annualRatePercent) / 12 / 100;
  if (r === 0) {
    const emi = roundMoney(p / n);
    return { emi, totalPayable: roundMoney(p) };
  }
  const factor = Math.pow(1 + r, n);
  const emi = roundMoney((p * r * factor) / (factor - 1));
  const totalPayable = roundMoney(emi * n);
  return { emi, totalPayable };
}

function calculateFdrMaturity(principal, annualRatePercent, tenureMonths) {
  const p = Number(principal);
  const r = Number(annualRatePercent) / 100;
  const t = Number(tenureMonths) / 12;
  // Quarterly compounding standard for bank FDR
  const amount = p * Math.pow(1 + r / 4, 4 * t);
  return roundMoney(amount);
}

function calculateDpsMaturity(monthlyInstallment, annualRatePercent, tenureMonths) {
  const m = Number(monthlyInstallment);
  const n = Number(tenureMonths);
  const r = Number(annualRatePercent) / 12 / 100;
  if (r === 0) return roundMoney(m * n);
  const amount = m * (((Math.pow(1 + r, n) - 1) / r) * (1 + r));
  return roundMoney(amount);
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    full_name: user.full_name,
    email: user.email,
    phone: user.phone,
    nid: user.nid,
    address: user.address,
    role: user.role,
    status: user.status,
    created_at: user.created_at,
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  generateSessionToken,
  hashToken,
  generateRef,
  generateAccountNumber,
  generateSchemeNumber,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  roundMoney,
  safeCsvCell,
  calculateEmi,
  calculateFdrMaturity,
  calculateDpsMaturity,
  sanitizeUser,
};
