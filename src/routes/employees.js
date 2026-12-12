'use strict';
/* ================= 员工管理（提成比例可改） ================= */
const express = require('express');
const db = require('../db');
const { AppError, formatDateTime } = require('../utils');

const router = express.Router();

const MAX_RATE = 100;

function normName(v) {
  const name = String(v === undefined || v === null ? '' : v).trim();
  if (!name) throw new AppError('请填写员工姓名');
  if (name.length > 20) throw new AppError('姓名不能超过 20 个字');
  return name;
}

function normRate(v, label, fallback) {
  if (v === undefined || v === null || v === '') {
    if (fallback === undefined) throw new AppError('请填写' + label);
    return fallback;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError(label + '必须是数字');
  if (n < 0 || n > MAX_RATE) throw new AppError(label + '必须在 0 ~ 100 之间');
  /* 最多保留一位小数 */
  return Math.round(n * 10) / 10;
}

/* ---------- 员工列表（附每人已产生的单数，方便判断能不能删） ---------- */
router.get('/', function (req, res, next) {
  try {
    const list = db.prepare(
      'SELECT e.*, ' +
      '  (SELECT COUNT(*) FROM orders o WHERE o.employee_id = e.id OR o.helper_id = e.id) AS order_count, ' +
      '  (SELECT COUNT(*) FROM walkins w WHERE w.employee_id = e.id OR w.helper_id = e.id) AS walkin_count ' +
      'FROM employees e ORDER BY e.active DESC, e.id'
    ).all();

    res.json({ success: true, data: list });
  } catch (e) { next(e); }
});

/* ---------- 新增员工 ---------- */
router.post('/', function (req, res, next) {
  try {
    const body = req.body || {};
    const name = normName(body.name);
    const primaryRate = normRate(body.primaryRate, '主做提成比例', 40);
    const helperRate = normRate(body.helperRate, '助理提成比例', 10);
    const salesRate = normRate(body.salesRate, '售卡提成比例', 5);

    const dup = db.prepare('SELECT id FROM employees WHERE name = ?').get(name);
    if (dup) throw new AppError('已经有同名员工「' + name + '」了');

    const t = formatDateTime();
    const info = db.prepare(
      'INSERT INTO employees (name, primary_rate, helper_rate, sales_rate, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
    ).run(name, primaryRate, helperRate, salesRate, t, t);

    res.json({
      success: true,
      data: db.prepare('SELECT * FROM employees WHERE id = ?').get(info.lastInsertRowid),
      message: '已添加员工「' + name + '」'
    });
  } catch (e) { next(e); }
});

/* ---------- 修改员工（姓名 / 比例 / 启用停用） ---------- */
router.put('/:id', function (req, res, next) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || id <= 0) throw new AppError('员工 ID 不正确');

    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
    if (!emp) throw new AppError('员工不存在', 404);

    const body = req.body || {};
    const name = body.name === undefined ? emp.name : normName(body.name);
    const primaryRate = normRate(body.primaryRate, '主做提成比例', Number(emp.primary_rate));
    const helperRate = normRate(body.helperRate, '助理提成比例', Number(emp.helper_rate));
    const salesRate = normRate(body.salesRate, '售卡提成比例', Number(emp.sales_rate));
    const active = body.active === undefined
      ? (Number(emp.active) === 1 ? 1 : 0)
      : (Number(body.active) === 1 || body.active === true || body.active === '1' ? 1 : 0);

    const dup = db.prepare('SELECT id FROM employees WHERE name = ? AND id <> ?').get(name, id);
    if (dup) throw new AppError('已经有同名员工「' + name + '」了');

    const t = formatDateTime();
    db.prepare(
      'UPDATE employees SET name = ?, primary_rate = ?, helper_rate = ?, sales_rate = ?, active = ?, updated_at = ? WHERE id = ?'
    ).run(name, primaryRate, helperRate, salesRate, active, t, id);

    /* 改名后，历史流水 / 散客单上的名字同步更新，统计不会出现两个名字 */
    if (name !== emp.name) {
      db.prepare('UPDATE orders SET employee_name = ? WHERE employee_id = ?').run(name, id);
      db.prepare('UPDATE orders SET helper_name = ? WHERE helper_id = ?').run(name, id);
      db.prepare('UPDATE walkins SET employee_name = ? WHERE employee_id = ?').run(name, id);
      db.prepare('UPDATE walkins SET helper_name = ? WHERE helper_id = ?').run(name, id);
    }

    res.json({
      success: true,
      data: db.prepare('SELECT * FROM employees WHERE id = ?').get(id),
      message: '员工信息已保存'
    });
  } catch (e) { next(e); }
});

/* ---------- 删除员工（有历史记录时改为停用，避免统计断链） ---------- */
router.delete('/:id', function (req, res, next) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || id <= 0) throw new AppError('员工 ID 不正确');

    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
    if (!emp) throw new AppError('员工不存在', 404);

    const used = db.prepare(
      'SELECT (SELECT COUNT(*) FROM orders WHERE employee_id = ? OR helper_id = ?) + ' +
      '       (SELECT COUNT(*) FROM walkins WHERE employee_id = ? OR helper_id = ?) AS c'
    ).get(id, id, id, id).c;

    if (Number(used) > 0) {
      db.prepare('UPDATE employees SET active = 0, updated_at = ? WHERE id = ?').run(formatDateTime(), id);
      return res.json({ success: true, data: { id: id, deleted: false }, message: '该员工已有 ' + used + ' 条记录，已停用（数据保留）' });
    }

    db.prepare('DELETE FROM employees WHERE id = ?').run(id);
    res.json({ success: true, data: { id: id, deleted: true }, message: '已删除员工「' + emp.name + '」' });
  } catch (e) { next(e); }
});

module.exports = router;
