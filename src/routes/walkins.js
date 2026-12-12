'use strict';
/* ================= 散客收银 =================
   散客不走会员卡，直接收钱：微信 / 支付宝 / 现金。
   收款时选服务员工（必须有），可再选一位助理（拿助理提成）。
*/
const express = require('express');
const db = require('../db');
const { AppError, formatDateTime, todayStr } = require('../utils');
const { getServiceByCode } = require('../services');
const { commissionFor } = require('../commission');
const { PAY_METHODS, payLabel, normPayMethod } = require('../paymethods');

const router = express.Router();

const CUSTOM_CODE = 'custom';
const CUSTOM_NAME = '散客消费';
const MAX_FEN = 999999;                    // 单笔上限 9999.99 元

/* ---------- 新增一笔散客收款 ---------- */
router.post('/', function (req, res, next) {
  try {
    const body = req.body || {};
    const serviceCode = String(body.serviceCode || '').trim() || CUSTOM_CODE;
    const payMethod = normPayMethod(body.payMethod, true);

    let serviceName = '';
    let amount = 0;

    if (serviceCode === CUSTOM_CODE) {
      const yuan = Number(body.amount);
      if (!Number.isFinite(yuan) || yuan <= 0) throw new AppError('请输入收款金额');
      amount = Math.round(yuan * 100);
      if (amount <= 0) throw new AppError('收款金额必须大于 0');
      if (amount > MAX_FEN) throw new AppError('单笔金额不能超过 ' + (MAX_FEN / 100).toFixed(2) + ' 元');
      serviceName = String(body.serviceName || '').trim().slice(0, 30) || CUSTOM_NAME;
    } else {
      const svc = getServiceByCode(serviceCode);
      if (!svc) throw new AppError('服务项目不存在');
      serviceName = svc.name;
      amount = Number(svc.price) || 0;
      if (amount <= 0) throw new AppError('该服务项目没有设置价格，请改用手动输入金额');
      /* 允许在标准价基础上改价（例如客人只剪不洗） */
      if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
        const yuan = Number(body.amount);
        if (!Number.isFinite(yuan) || yuan <= 0) throw new AppError('请输入正确的收款金额');
        amount = Math.round(yuan * 100);
        if (amount > MAX_FEN) throw new AppError('单笔金额不能超过 ' + (MAX_FEN / 100).toFixed(2) + ' 元');
      }
    }

    const run = db.transaction(function () {
      const staff = commissionFor(amount, body.employeeId, body.helperId);
      const t = formatDateTime();

      const info = db.prepare(
        'INSERT INTO walkins (service_code, service_name, amount, pay_method, ' +
        ' employee_id, employee_name, employee_commission, helper_id, helper_name, helper_commission, ' +
        ' user_id, operator, status, created_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
      ).run(
        serviceCode, serviceName, amount, payMethod,
        staff.employeeId, staff.employeeName, staff.employeeCommission,
        staff.helperId, staff.helperName, staff.helperCommission,
        req.user.id, req.user.username, t
      );

      return db.prepare('SELECT * FROM walkins WHERE id = ?').get(info.lastInsertRowid);
    });

    const row = run();
    row.payMethodLabel = payLabel(row.pay_method);

    res.json({ success: true, data: row, message: '收款成功' });
  } catch (e) { next(e); }
});

/* ---------- 散客流水列表（默认今天） ---------- */
router.get('/', function (req, res, next) {
  try {
    function normDate(v, fallback) {
      const s = String(v || '').slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
    }

    const today = todayStr();
    const from = normDate(req.query.from, today);
    let to = normDate(req.query.to, from);
    if (to < from) to = from;

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize) || 30));

    const fromTs = from + ' 00:00:00';
    const toTs = to + ' 23:59:59';

    const total = db.prepare(
      'SELECT COUNT(*) AS c FROM walkins WHERE created_at >= ? AND created_at <= ?'
    ).get(fromTs, toTs).c;

    const pages = Math.max(1, Math.ceil(total / pageSize));
    const list = db.prepare(
      'SELECT * FROM walkins WHERE created_at >= ? AND created_at <= ? ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(fromTs, toTs, pageSize, (page - 1) * pageSize);

    list.forEach(function (r) { r.payMethodLabel = payLabel(r.pay_method); });

    const sum = db.prepare(
      'SELECT IFNULL(SUM(amount),0) AS s, IFNULL(SUM(employee_commission),0) AS c, COUNT(*) AS n ' +
      'FROM walkins WHERE created_at >= ? AND created_at <= ? AND IFNULL(status,0) = 0'
    ).get(fromTs, toTs);

    res.json({
      success: true,
      data: {
        from: from, to: to,
        list: list, total: Number(total) || 0, activeCount: Number(sum.n) || 0,
        page: page, pageSize: pageSize, pages: pages,
        amountTotal: Number(sum.s) || 0,
        commissionTotal: Number(sum.c) || 0
      }
    });
  } catch (e) { next(e); }
});

/* ---------- 撤销一笔散客收款（不动会员卡，只作废统计） ---------- */
router.post('/:id/revert', function (req, res, next) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || id <= 0) throw new AppError('记录 ID 不正确');

    const run = db.transaction(function () {
      const row = db.prepare('SELECT * FROM walkins WHERE id = ?').get(id);
      if (!row) throw new AppError('记录不存在', 404);
      if (Number(row.status) === 1) throw new AppError('这笔已经撤销过了');

      db.prepare('UPDATE walkins SET status = 1 WHERE id = ?').run(id);
      return row;
    });

    const row = run();
    res.json({
      success: true,
      data: { id: id, amount: Number(row.amount) || 0 },
      message: '已撤销这笔收款（' + (Number(row.amount) / 100).toFixed(2) + ' 元）'
    });
  } catch (e) { next(e); }
});

module.exports = router;
