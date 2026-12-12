'use strict';
/* ================= 员工提成统计 / 导出 =================
   「营业金额」= 会员消费金额（次卡按每次折合价）+ 散客实收
   「提成」= 每单存下来的提成（主做比例 / 助理比例，按当时比例算，改了比例不影响历史）
   已撤销的消费 / 散客单不计入统计。
*/
const express = require('express');
const db = require('../db');
const { todayStr, formatDateTime } = require('../utils');

const router = express.Router();

const PAY_LABEL = { wechat: '微信', alipay: '支付宝', cash: '现金' };

function normRange(query) {
  function normDate(v, fallback) {
    const s = String(v || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
  }
  const today = todayStr();
  const from = normDate(query.from, today);
  let to = normDate(query.to, from);
  if (to < from) to = from;
  return { from: from, to: to, fromTs: from + ' 00:00:00', toTs: to + ' 23:59:59' };
}

/* 取区间内所有会产生提成的记录（会员消费 + 散客），统一格式 */
function loadRows(fromTs, toTs) {
  const memberRows = db.prepare(
    "SELECT id, created_at, member_name AS customer, service_name, amount, " +
    "       employee_id, employee_name, employee_commission, helper_id, helper_name, helper_commission, status, " +
    "       'member' AS source, NULL AS pay_method, use_times, times_after " +
    "FROM orders " +
    "WHERE record_type = 'consume' AND created_at >= ? AND created_at <= ? AND IFNULL(status,0) = 0 " +
    "ORDER BY created_at DESC, id DESC"
  ).all(fromTs, toTs);

  const walkinRows = db.prepare(
    "SELECT id, created_at, '散客' AS customer, service_name, amount, " +
    "       employee_id, employee_name, employee_commission, helper_id, helper_name, helper_commission, status, " +
    "       'walkin' AS source, pay_method, 0 AS use_times, NULL AS times_after, " +
    "       NULL AS seller_id, NULL AS seller_name, 0 AS seller_commission " +
    "FROM walkins " +
    "WHERE created_at >= ? AND created_at <= ? AND IFNULL(status,0) = 0 " +
    "ORDER BY created_at DESC, id DESC"
  ).all(fromTs, toTs);

  /* 卖卡（办卡 / 续卡）的售卡提成也进提成统计 */
  const saleRows = db.prepare(
    "SELECT id, created_at, member_name AS customer, service_name, amount, " +
    "       NULL AS employee_id, NULL AS employee_name, 0 AS employee_commission, " +
    "       NULL AS helper_id, NULL AS helper_name, 0 AS helper_commission, status, " +
    "       'recharge' AS source, pay_method, 0 AS use_times, NULL AS times_after, " +
    "       seller_id, seller_name, seller_commission " +
    "FROM orders " +
    "WHERE record_type = 'recharge' AND created_at >= ? AND created_at <= ? AND IFNULL(status,0) = 0 " +
    "  AND (seller_id IS NOT NULL OR seller_commission > 0) " +
    "ORDER BY created_at DESC, id DESC"
  ).all(fromTs, toTs);

  const rows = memberRows.concat(walkinRows, saleRows);
  rows.sort(function (a, b) {
    if (a.created_at === b.created_at) return (b.id || 0) - (a.id || 0);
    return a.created_at < b.created_at ? 1 : -1;
  });

  rows.forEach(function (r) {
    r.payLabel = r.source === 'walkin'
      ? (PAY_LABEL[r.pay_method] || '')
      : (r.source === 'recharge' ? (PAY_LABEL[r.pay_method] || '未记录') : '会员卡');
    r.amount = Number(r.amount) || 0;
    r.employee_commission = Number(r.employee_commission) || 0;
    r.helper_commission = Number(r.helper_commission) || 0;
    r.seller_commission = Number(r.seller_commission) || 0;
    r.totalCommission = r.employee_commission + r.helper_commission + r.seller_commission;
  });

  return rows;
}

function buildStats(rows) {
  const employees = db.prepare('SELECT * FROM employees ORDER BY active DESC, id').all();
  const map = {};

  employees.forEach(function (e) {
    map[e.id] = {
      id: Number(e.id),
      name: e.name,
      primaryRate: Number(e.primary_rate) || 0,
      helperRate: Number(e.helper_rate) || 0,
      active: Number(e.active) === 1,
      primaryCount: 0,
      helperCount: 0,
      primaryAmount: 0,
      helperAmount: 0,
      primaryCommission: 0,
      helperCommission: 0,
      salesCount: 0,
      salesAmount: 0,
      salesCommission: 0
    };
  });

  const unassigned = { count: 0, amount: 0, commission: 0 };
  let revenue = 0;
  let totalCommission = 0;
  let payByMethod = { wechat: 0, alipay: 0, douyin: 0, meituan: 0, cash: 0, member: 0 };

  rows.forEach(function (r) {
    totalCommission += r.totalCommission;

    /* 卖卡记录：只算售卡提成，不计入服务金额（钱已算在业绩里） */
    if (r.source === 'recharge') {
      const sid = Number(r.seller_id) || 0;
      if (sid && map[sid]) {
        map[sid].salesCount += 1;
        map[sid].salesAmount += r.amount;
        map[sid].salesCommission += r.seller_commission;
      }
      return;
    }

    revenue += r.amount;

    if (r.source === 'walkin' && payByMethod[r.pay_method] !== undefined) {
      payByMethod[r.pay_method] += r.amount;
    } else if (r.source === 'member') {
      payByMethod.member += r.amount;
    }

    const empId = Number(r.employee_id) || 0;
    if (empId && map[empId]) {
      const s = map[empId];
      s.primaryCount += 1;
      s.primaryAmount += r.amount;
      s.primaryCommission += r.employee_commission;
    } else if (!empId) {
      unassigned.count += 1;
      unassigned.amount += r.amount;
      unassigned.commission += r.employee_commission;
    }

    const helpId = Number(r.helper_id) || 0;
    if (helpId && map[helpId]) {
      const h = map[helpId];
      h.helperCount += 1;
      h.helperAmount += r.amount;
      h.helperCommission += r.helper_commission;
    }
  });

  const staff = Object.keys(map).map(function (k) { return map[k]; });
  staff.forEach(function (s) { s.totalCommission = s.primaryCommission + s.helperCommission + s.salesCommission; });

  return {
    staff: staff,
    unassigned: unassigned,
    totals: {
      revenue: revenue,
      totalCommission: totalCommission,
      count: rows.length,
      payByMethod: payByMethod
    }
  };
}

/* ---------- 提成统计 ---------- */
router.get('/', function (req, res, next) {
  try {
    const range = normRange(req.query);
    const rows = loadRows(range.fromTs, range.toTs);
    const stats = buildStats(rows);

    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 200));

    res.json({
      success: true,
      data: {
        from: range.from,
        to: range.to,
        staff: stats.staff,
        unassigned: stats.unassigned,
        totals: stats.totals,
        details: rows.slice(0, limit),
        detailTotal: rows.length,
        detailLimit: limit
      }
    });
  } catch (e) { next(e); }
});

/* ---------- CSV 工具 ---------- */
function csvCell(v) {
  const s = (v === null || v === undefined) ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  rows.forEach(function (r) { lines.push(r.map(csvCell).join(',')); });
  return '\uFEFF' + lines.join('\r\n');
}

/* ---------- 导出提成明细 CSV ---------- */
router.get('/export', function (req, res, next) {
  try {
    const range = normRange(req.query);
    const rows = loadRows(range.fromTs, range.toTs);
    const stats = buildStats(rows);

    const header = ['时间', '来源', '顾客', '项目', '收款方式', '金额(元)',
                    '主做员工', '主做提成(元)', '助理', '助理提成(元)',
                    '售卡人', '售卡提成(元)', '本单提成合计(元)'];

    const data = rows.map(function (r) {
      return [
        r.created_at || '',
        r.source === 'walkin' ? '散客' : (r.source === 'recharge' ? '充值/办卡' : '会员消费'),
        r.customer || '',
        r.service_name || '',
        r.payLabel || '',
        (r.amount / 100).toFixed(2),
        r.employee_name || '',
        (r.employee_commission / 100).toFixed(2),
        r.helper_name || '',
        (r.helper_commission / 100).toFixed(2),
        r.seller_name || '',
        (r.seller_commission / 100).toFixed(2),
        (r.totalCommission / 100).toFixed(2)
      ];
    });

    /* 末尾把每位员工的合计也写进去，对账方便 */
    data.push([]);
    data.push(['合计', '', '', '', '', (stats.totals.revenue / 100).toFixed(2), '', '', '', '', '', '',
               (stats.totals.totalCommission / 100).toFixed(2)]);
    stats.staff.forEach(function (s) {
      if (!s.primaryCount && !s.helperCount && !s.salesCount) return;
      data.push([
        s.name + ' 合计', '', '', '',
        '主做 ' + s.primaryCount + ' 单 / 助理 ' + s.helperCount + ' 单 / 售卡 ' + s.salesCount + ' 单',
        (s.primaryAmount / 100).toFixed(2),
        s.name,
        (s.primaryCommission / 100).toFixed(2),
        '',
        (s.helperCommission / 100).toFixed(2),
        s.salesCount ? s.name : '',
        (s.salesCommission / 100).toFixed(2),
        (s.totalCommission / 100).toFixed(2)
      ]);
    });

    const tag = range.from.replace(/-/g, '') + '-' + range.to.replace(/-/g, '');
    const csv = toCsv(header, data);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="commission_' + tag + '.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  } catch (e) { next(e); }
});

module.exports = router;
