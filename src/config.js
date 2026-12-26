'use strict';

const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT_DIR, 'data');

module.exports = {
  PORT: Number(process.env.PORT || 3000),
  HOST: process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'),
  ROOT_DIR,
  PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
  DATA_DIR,
  DB_PATH: process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(DATA_DIR, 'bank.db'),
  SESSION_COOKIE: 'ptb_session',
  SESSION_TTL_HOURS: 24 * 7,
  BANK_NAME: 'PadmaTrust Bank PLC',
  BANK_SHORT: 'PadmaTrust',
  BANK_ROUTING: '170261845',
  BANK_SWIFT: 'PTBKBDDH',
  BANK_BRANCH: 'Motijheel Principal Branch, Dhaka-1000',
  CURRENCY_SYMBOL: '৳',
  CURRENCY_CODE: 'BDT',
  INTEREST_RATES: {
    SAVINGS: 4.5,
    CURRENT: 0.0,
    SALARY: 3.0,
    LOAN: {
      PERSONAL: 11.5,
      HOME: 9.25,
      EDUCATION: 8.0,
      BUSINESS: 10.75,
      CAR: 10.0,
    },
    FDR: {
      3: 7.25,
      6: 8.0,
      12: 9.0,
      24: 9.5,
      36: 10.0,
    },
    DPS: {
      12: 8.0,
      24: 8.75,
      36: 9.25,
      60: 10.0,
    },
  },
  LIMITS: {
    MIN_OPENING_DEPOSIT: {
      SAVINGS: 500,
      CURRENT: 2000,
      SALARY: 0,
    },
    MIN_TRANSACTION: 10,
    MAX_SINGLE_TRANSACTION: 5000000,
    MIN_FDR_AMOUNT: 10000,
    MIN_DPS_MONTHLY: 500,
    EARLY_ENCASH_PENALTY_RATE: 0.015,
  },
};
