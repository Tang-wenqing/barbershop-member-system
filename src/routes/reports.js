'use strict';
/* ================= 业绩统计 =================
   「实收业绩」= 办卡/续卡/充值收到的钱 + 散客收款
   「服务消耗」= 会员卡扣费金额（次卡按每次折合价）+ 散客收款，只作参考，不重复计入实收
   已撤销的记录不计入。
*/
const express = require('express');
const db = require('../db');
const { todayStr } = require('../utils');
const { PAY_METHODS } = require('../paymethods');

const router = express.Router();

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

/* ---------- 业绩汇总 ---------- */
router.get('/business', function (req, res, next) {
  try {
    const range = normRange(req.query);

    /* 充值 / 办卡（按收款方式分组） */
    const rechargeRows = db.prepare(
      "SELECT IFNULL(pay_method,'') AS pm, COUNT(*) AS c, IFNULL(SUM(amount),0) AS s FROM orders " +
      "WHERE record_type = 'recharge' AND IFNULL(status,0) = 0 AND created_at >= ? AND created_at <= ? GROUP BY pm"
    ).all(range.fromTs, range.toTs);

    /* 散客收款（按收款方式分组） */
    const walkinRows = db.prepare(
      "SELECT IFNULL(pay_method,'') AS pm, COUNT(*) AS c, IFNULL(SUM(amount),0) AS s FROM walkins " +
      "WHERE IFNULL(status,0) = 0 AND created_at >= ? AND created_at <= ? GROUP BY pm"
    ).all(range.fromTs, range.toTs);

    /* 会员卡消费（扣余额 / 扣次数） */
    const consume = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s, " +
      "       IFNULL(SUM(employee_commission + helper_commission),0) AS k " +
      "FROM orders WHERE record_type = 'consume' AND IFNULL(status,0) = 0 " +
      "  AND created_at >= ? AND created_at <= ?"
    ).get(range.fromTs, range.toTs);

    const walkinComm = db.prepare(
      "SELECT IFNULL(SUM(employee_commission + helper_commission),0) AS k FROM walkins " +
      "WHERE IFNULL(status,0) = 0 AND created_at >= ? AND created_at <= ?"
    ).get(range.fromTs, range.toTs);

    /* 卖卡（办卡 / 续卡）的售卡提成 */
    const sellerComm = db.prepare(
      "SELECT IFNULL(SUM(seller_commission),0) AS k FROM orders " +
      "WHERE record_type = 'recharge' AND IFNULL(status,0) = 0 AND created_at >= ? AND created_at <= ?"
    ).get(range.fromTs, range.toTs);

    /* 渠道汇总 */
    const channels = {};
    Object.keys(PAY_METHODS).forEach(function (code) {
      channels[code] = {
        code: code, label: PAY_METHODS[code],
        amount: 0, count: 0, rechargeAmount: 0, walkinAmount: 0
      };
    });
    channels.unknown = { code: 'unknown', label: '未记录', amount: 0, count: 0, rechargeAmount: 0, walkinAmount: 0 };

    let rechargeTotal = 0, rechargeCount = 0;
    rechargeRows.forEach(function (r) {
      const key = r.pm && channels[r.pm] ? r.pm : 'unknown';
      const amount = Number(r.s) || 0;
      const count = Number(r.c) || 0;
      channels[key].amount += amount;
      channels[key].count += count;
      channels[key].rechargeAmount += amount;
      rechargeTotal += amount;
      rechargeCount += count;
    });

    let walkinTotal = 0, walkinCount = 0;
    walkinRows.forEach(function (r) {
      const key = r.pm && channels[r.pm] ? r.pm : 'unknown';
      const amount = Number(r.s) || 0;
      const count = Number(r.c) || 0;
      channels[key].amount += amount;
      channels[key].count += count;
      channels[key].walkinAmount += amount;
      walkinTotal += amount;
      walkinCount += count;
    });

    const consumeTotal = Number(consume.s) || 0;
    const consumeCount = Number(consume.c) || 0;
    const commissionTotal = (Number(consume.k) || 0) + (Number(walkinComm.k) || 0) + (Number(sellerComm.k) || 0);

    /* 办卡时录入的「已使用次数」（老会员转过来）折算金额，也计入消耗业绩 */
    const specialNew = db.prepare(
      "SELECT package_type, history_used_times FROM members " +
      "WHERE member_type = 'special' AND created_at >= ? AND created_at <= ?"
    ).all(range.fromTs, range.toTs);

    let historyUsedTimes = 0;
    let historyUsedValue = 0;
    specialNew.forEach(function (m) {
      const times = Number(m.history_used_times) || 0;
      if (!times) return;
      /* 理发套餐 100 元 6 次 = 16.67/次；洗发套餐 100 元 10 次 = 10/次 */
      const unit = m.package_type === 'wash' ? Math.round(10000 / 10) : Math.round(10000 / 6);
      historyUsedTimes += times;
      historyUsedValue += unit * times;
    });

    /* 消耗业绩 = 会员卡扣次/扣费 + 办卡录入的历史已用次数
       业绩合计 = 实收业绩（办卡充值 + 散客）+ 消耗业绩 */
    const consumptionTotal = consumeTotal + historyUsedValue;
    const grandTotal = rechargeTotal + walkinTotal + consumptionTotal;

    res.json({
      success: true,
      data: {
        from: range.from,
        to: range.to,
        channels: channels,
        channelList: Object.keys(channels).map(function (k) { return channels[k]; }),
        businessTotal: rechargeTotal + walkinTotal,
        rechargeTotal: rechargeTotal,
        rechargeCount: rechargeCount,
        walkinTotal: walkinTotal,
        walkinCount: walkinCount,
        consumeTotal: consumeTotal,
        consumeCount: consumeCount,
        serviceTotal: consumeTotal + walkinTotal,
        historyUsedTimes: historyUsedTimes,
        historyUsedValue: historyUsedValue,
        consumptionTotal: consumptionTotal,
        grandTotal: grandTotal,
        sellerCommission: Number(sellerComm.k) || 0,
        commissionTotal: commissionTotal
      }
    });
  } catch (e) { next(e); }
});

/* ---------- 有数据的月份列表（给下拉框用） ---------- */
router.get('/months', function (req, res, next) {
  try {
    const rows = db.prepare(
      "SELECT ym FROM (" +
      "  SELECT DISTINCT substr(created_at,1,7) AS ym FROM orders" +
      "  UNION SELECT DISTINCT substr(created_at,1,7) AS ym FROM walkins" +
      ") WHERE ym GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' ORDER BY ym DESC"
    ).all();

    const list = rows.map(function (r) {
      const ym = r.ym;
      return { value: ym, label: ym.slice(0, 4) + '年' + Number(ym.slice(5, 7)) + '月' };
    });

    /* 最近 6 个月全部列出（即使没数据，也能选），保证「9月/10月」这类月份一定能选到 */
    const now = new Date();
    for (let i = 0; i < 6; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      if (!list.some(function (x) { return x.value === ym; })) {
        list.push({ value: ym, label: ym.slice(0, 4) + '年' + Number(ym.slice(5, 7)) + '月' });
      }
    }
    list.sort(function (a, b) { return a.value < b.value ? 1 : -1; });

    /* 本月永远放第一个 */
    const cur = todayStr().slice(0, 7);
    if (!list.some(function (x) { return x.value === cur; })) {
      list.unshift({ value: cur, label: cur.slice(0, 4) + '年' + Number(cur.slice(5, 7)) + '月' });
    }

    res.json({ success: true, data: list });
  } catch (e) { next(e); }
});

module.exports = router;
