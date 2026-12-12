'use strict';
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite'); // Node 自带，无需安装、无需编译

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'salon.db');
const raw = new DatabaseSync(DB_PATH);

/* ================= 兼容 better-sqlite3 的薄封装 ================= */
function fix(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}
function fixAll(args) {
  return args.map(fix);
}

function wrap(stmt) {
  return {
    get: function () { return stmt.get(...fixAll([].slice.call(arguments))); },
    all: function () { return stmt.all(...fixAll([].slice.call(arguments))); },
    run: function () {
      const r = stmt.run(...fixAll([].slice.call(arguments)));
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    }
  };
}

let txDepth = 0;
let spSeq = 0;

const db = {
  prepare: function (sql) { return wrap(raw.prepare(sql)); },
  exec: function (sql) { return raw.exec(sql); },
  pragma: function (str) {
    try {
      const s = raw.prepare('PRAGMA ' + str);
      try { return s.get(); } catch (e) { /* 该语句无返回 */ }
    } catch (e) {
      raw.exec('PRAGMA ' + str);
    }
  },
  transaction: function (fn) {
    return function () {
      const args = [].slice.call(arguments);

      if (txDepth > 0) { // 嵌套：用 SAVEPOINT
        const sp = 'sp_' + (++spSeq);
        raw.exec('SAVEPOINT ' + sp);
        txDepth++;
        try {
          const r = fn.apply(null, args);
          raw.exec('RELEASE ' + sp);
          txDepth--;
          return r;
        } catch (err) {
          try { raw.exec('ROLLBACK TO ' + sp); raw.exec('RELEASE ' + sp); } catch (e) {}
          txDepth--;
          throw err;
        }
      }

      raw.exec('BEGIN');
      txDepth++;
      try {
        const r = fn.apply(null, args);
        raw.exec('COMMIT');
        txDepth--;
        return r;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch (e) {}
        txDepth--;
        throw err;
      }
    };
  },
  close: function () { return raw.close(); }
};

/* ================= 初始化 ================= */
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  balance INTEGER NOT NULL DEFAULT 0,
  member_type TEXT NOT NULL DEFAULT 'normal',
  package_type TEXT,
  total_times INTEGER NOT NULL DEFAULT 0,
  used_times INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL,
  member_name TEXT NOT NULL,
  member_phone TEXT NOT NULL,
  record_type TEXT NOT NULL,
  service_code TEXT,
  service_name TEXT,
  amount INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  use_times INTEGER NOT NULL DEFAULT 0,
  times_after INTEGER,
  user_id INTEGER,
  operator TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (member_id) REFERENCES members(id)
);

CREATE INDEX IF NOT EXISTS idx_orders_member ON orders(member_id);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS idx_members_phone ON members(phone);
`);

/* ================= 老库自动补字段（不丢数据） =================
   老版本数据库里没有下面这些字段，CREATE TABLE IF NOT EXISTS 不会补，
   所以用 ALTER TABLE 一个个加，已经有了就跳过。 */
function ensureColumn(table, column, decl) {
  let cols = [];
  try { cols = raw.prepare('PRAGMA table_info(' + table + ')').all(); } catch (e) { cols = []; }
  for (let i = 0; i < cols.length; i++) {
    if (String(cols[i].name) === column) return false;
  }
  raw.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + decl);
  console.log('[db] 已为 ' + table + ' 添加字段 ' + column);
  return true;
}

ensureColumn('members', 'member_type', "TEXT NOT NULL DEFAULT 'normal'");
ensureColumn('members', 'package_type', 'TEXT');
ensureColumn('members', 'total_times', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('members', 'used_times', 'INTEGER NOT NULL DEFAULT 0');
/* 办卡时录入的「已使用次数」（老会员转过来），用于把历史消耗算进业绩 */
ensureColumn('members', 'history_used_times', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'use_times', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'times_after', 'INTEGER');

/* ================= 员工提成 =================
   employees：每位师傅的主做比例 / 助理比例（百分比，可带小数）
   walkins：散客收银流水（不属于会员，单独一张表） */
db.exec(`
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  primary_rate REAL NOT NULL DEFAULT 40,
  helper_rate REAL NOT NULL DEFAULT 10,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS walkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_code TEXT,
  service_name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  pay_method TEXT NOT NULL,
  employee_id INTEGER,
  employee_name TEXT,
  employee_commission INTEGER NOT NULL DEFAULT 0,
  helper_id INTEGER,
  helper_name TEXT,
  helper_commission INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER,
  operator TEXT,
  status INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_walkins_created ON walkins(created_at);
`);

ensureColumn('orders', 'employee_id', 'INTEGER');
ensureColumn('orders', 'employee_name', 'TEXT');
ensureColumn('orders', 'employee_commission', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'helper_id', 'INTEGER');
ensureColumn('orders', 'helper_name', 'TEXT');
ensureColumn('orders', 'helper_commission', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'pay_method', 'TEXT');
/* 卖卡（办卡 / 续卡）的业绩归属：售卡人与售卡提成 */
ensureColumn('orders', 'seller_id', 'INTEGER');
ensureColumn('orders', 'seller_name', 'TEXT');
ensureColumn('orders', 'seller_commission', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('employees', 'sales_rate', 'REAL NOT NULL DEFAULT 5');

/* 第一次启动时写入两位师傅（员工A / 员工B，主做 40%，助理 10%） */
(function seedEmployees() {
  let count = 0;
  try { count = Number(raw.prepare('SELECT COUNT(*) AS c FROM employees').get().c) || 0; } catch (e) { count = 0; }
  if (count > 0) return;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  const t0 = new Date();
  const ts = t0.getFullYear() + '-' + pad2(t0.getMonth() + 1) + '-' + pad2(t0.getDate())
    + ' ' + pad2(t0.getHours()) + ':' + pad2(t0.getMinutes()) + ':' + pad2(t0.getSeconds());

  const ins = raw.prepare(
    'INSERT INTO employees (name, primary_rate, helper_rate, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
  );
  ins.run('员工A', 40, 10, ts, ts);
  ins.run('员工B', 40, 10, ts, ts);
  console.log('[db] 已初始化员工：员工A、员工B');
})();

module.exports = db;
