'use strict';
const express = require('express');
const db = require('../db');
const { pinyin } = require('pinyin-pro');
const { AppError, formatDateTime } = require('../utils');
const { normPayMethod, payLabel } = require('../paymethods');
const { sellerFor } = require('../commission');
/* 姓名转拼音：全拼 + 首字母，用于同音字 / 拼音搜索 */
function pyOf(name) {
  try {
    const arr = pinyin(String(name || ''), { toneType: 'none', type: 'array' });
    const full = arr.join('').toLowerCase().replace(/\s+/g, '');
    const abbr = arr.map(function (x) { return x.charAt(0); }).join('').toLowerCase();
    return { full: full, abbr: abbr };
  } catch (e) {
    return { full: '', abbr: '' };
  }
}

const router = express.Router();

function now() { return formatDateTime(); }

/* ---------- 套餐定义（与 src/routes/orders.js、public/js/app.js 保持一致） ---------- */
const PACKAGES = {
  haircut: { code: 'haircut', label: '理发套餐', serviceName: '洗剪吹', servicePrice: 2500, timesPer100: 6 },
  wash:    { code: 'wash',    label: '洗发套餐', serviceName: '洗吹',   servicePrice: 1500, timesPer100: 10 }
};
function getPackage(code) { return PACKAGES[String(code || '')] || null; }

/* ---------- 查找会员（手机号 / 后4位 / 姓名） ---------- */
router.get('/search', function (req, res, next) {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ success: true, data: [] });

    const kw = q.toLowerCase();
    /* 先用输入的开头匹配（更像"输入一半找熟人"），再退到包含匹配 */
    const rows = db.prepare(
      "SELECT * FROM members WHERE phone LIKE ? OR name LIKE ? OR py LIKE ? OR py_abbr LIKE ? " +
      "ORDER BY (CASE WHEN phone LIKE ? THEN 0 WHEN name LIKE ? THEN 0 ELSE 1 END), id DESC LIMIT 50"
    ).all('%' + q + '%', '%' + q + '%', kw + '%', kw + '%', q + '%', q + '%');
    res.json({ success: true, data: rows });
  } catch (e) { next(e); }
});

/* ---------- 会员列表（分页，附带每人流水条数） ---------- */
router.get('/', function (req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 20));
    const q = String(req.query.q || '').trim();

    let where = '';
    let params = [];
    if (q) {
      const kw = q.toLowerCase();
      where = 'WHERE name LIKE ? OR phone LIKE ? OR py LIKE ? OR py_abbr LIKE ?';
      params = ['%' + q + '%', '%' + q + '%', kw + '%', kw + '%'];
    }

    const total = db.prepare('SELECT COUNT(*) AS c FROM members ' + where).get(...params).c;
    const pages = Math.max(1, Math.ceil(total / pageSize));

    const list = db.prepare(
      'SELECT *, (SELECT COUNT(*) FROM orders o WHERE o.member_id = members.id) AS order_count ' +
      'FROM members ' + where + ' ORDER BY id DESC LIMIT ? OFFSET ?'
    ).all(...params, pageSize, (page - 1) * pageSize);

    res.json({ success: true, data: { list: list, total: total, page: page, pageSize: pageSize, pages: pages } });
  } catch (e) { next(e); }
});

/* ---------- 新增会员（普通会员 / 特殊会员套餐次卡） ---------- */
router.post('/', function (req, res, next) {
  try {
    const body = req.body || {};
    const nm = String(body.name || '').trim();
    const ph = String(body.phone || '').trim();
    const memberType = String(body.memberType || 'normal') === 'special' ? 'special' : 'normal';
    const payMethod = normPayMethod(body.payMethod, false);
    const sellerId = parseInt(body.sellerId, 10) || 0;

    if (!nm) throw new AppError('请填写姓名');
    if (nm.length > 20) throw new AppError('姓名不能超过 20 个字');
    if (!/^\d{11}$/.test(ph)) throw new AppError('手机号必须是 11 位数字');

    let balance = 0;
    let pkgCode = null;
    let totalTimes = 0;
    let usedTimes = 0;

    if (memberType === 'special') {
      const pkg = getPackage(body.packageType);
      if (!pkg) throw new AppError('请选择套餐（理发 / 洗发）');

      const yuan = Number(body.packageAmount);
      if (!Number.isFinite(yuan) || yuan <= 0) throw new AppError('请输入套餐金额');
      if (yuan < 50) throw new AppError('套餐金额不能少于 50 元');
      if (!Number.isInteger(yuan) || yuan % 50 !== 0) throw new AppError('金额必须是 50 的倍数');

      totalTimes = Math.round(yuan * pkg.timesPer100 / 100);
      if (totalTimes < 1) throw new AppError('金额必须是 50 的倍数');

      if (body.usedTimes === undefined || body.usedTimes === null || body.usedTimes === '') {
        usedTimes = 0;
      } else {
        usedTimes = parseInt(body.usedTimes);
      }
      if (!Number.isInteger(usedTimes) || usedTimes < 0) throw new AppError('已使用次数必须是不小于 0 的整数');
      if (usedTimes > totalTimes) throw new AppError('已使用次数不能超过总次数（' + totalTimes + ' 次）');

      balance = 0;                 // 特殊会员余额固定 0
      pkgCode = pkg.code;
    } else {
      balance = parseInt(body.balance) || 0;
      if (balance < 0) throw new AppError('余额不能为负数');
    }

    const exists = db.prepare('SELECT id FROM members WHERE phone = ?').get(ph);
    if (exists) throw new AppError('该手机号已存在会员');

    const run = db.transaction(function () {
      const t = now();
      const info = db.prepare(
        'INSERT INTO members (name, phone, notes, py, py_abbr, balance, member_type, package_type, total_times, used_times, history_used_times, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(nm, ph, String(body.notes || '').trim().slice(0, 200), pyOf(nm).full, pyOf(nm).abbr,
            balance, memberType, pkgCode, totalTimes, usedTimes, usedTimes, t, t);

      const memberId = info.lastInsertRowid;

      if (memberType === 'normal' && balance > 0) {
        db.prepare(
          "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, pay_method) " +
          "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, ?, 0, NULL, ?, ?, ?, ?)"
        ).run(memberId, nm, ph, '开卡充值', balance, balance,
               req.user.id, req.user.username, t, payMethod);
      }

      let seller = { sellerId: null, sellerName: null, sellerCommission: 0 };

      /* 特殊会员办卡：收到的钱也要记一条充值流水，否则今日充值 / 流水里看不到 */
      if (memberType === 'special' && totalTimes > 0) {
        const amountFen = Math.round(Number(body.packageAmount) * 100);
        seller = sellerFor(amountFen, sellerId);
        db.prepare(
          "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, pay_method, seller_id, seller_name, seller_commission) " +
          "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(memberId, nm, ph, '开卡 ' + totalTimes + ' 次', amountFen, totalTimes - usedTimes,
               req.user.id, req.user.username, t, payMethod,
               seller.sellerId, seller.sellerName, seller.sellerCommission);
      }

      const row = db.prepare('SELECT * FROM members WHERE id = ?').get(memberId);
      row.sellerName = seller.sellerName;
      row.sellerCommission = seller.sellerCommission;
      return row;
    });

    res.json({ success: true, data: run() });
  } catch (e) { next(e); }
});

/* ---------- 修改会员（姓名 / 手机号 / 套餐 / 次数 / 转特殊会员） ---------- */
router.put('/:id', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id || id <= 0) throw new AppError('会员 ID 不正确');

    const run = db.transaction(function () {
      const member = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
      if (!member) throw new AppError('会员不存在', 404);

      const body = req.body || {};
      const nm = String(body.name !== undefined ? body.name : member.name).trim();
      const ph = String(body.phone !== undefined ? body.phone : member.phone).trim();

      if (!nm) throw new AppError('请填写姓名');
      if (nm.length > 20) throw new AppError('姓名不能超过 20 个字');
      if (!/^\d{11}$/.test(ph)) throw new AppError('手机号必须是 11 位数字');

      const dup = db.prepare('SELECT id, name FROM members WHERE phone = ? AND id <> ?').get(ph, id);
      if (dup) throw new AppError('该手机号已被会员「' + dup.name + '」使用');

      const oldType = String(member.member_type || 'normal');
      const memberType = body.memberType === undefined
        ? oldType
        : (String(body.memberType) === 'special' ? 'special' : 'normal');

      let balance = parseInt(member.balance) || 0;
      let pkgCode = null;
      let totalTimes = 0;
      let usedTimes = 0;

      if (memberType === 'special') {
        const pkg = getPackage(body.packageType !== undefined && body.packageType !== null && body.packageType !== ''
          ? body.packageType
          : member.package_type);
        if (!pkg) throw new AppError('特殊会员必须选择套餐（理发 / 洗发）');

        totalTimes = (body.totalTimes === undefined || body.totalTimes === null || body.totalTimes === '')
          ? (parseInt(member.total_times) || 0)
          : parseInt(body.totalTimes);
        if (!Number.isInteger(totalTimes) || totalTimes < 1) throw new AppError('总次数必须是大于 0 的整数');
        if (totalTimes > 9999) throw new AppError('总次数不能超过 9999');

        usedTimes = (body.usedTimes === undefined || body.usedTimes === null || body.usedTimes === '')
          ? (parseInt(member.used_times) || 0)
          : parseInt(body.usedTimes);
        if (!Number.isInteger(usedTimes) || usedTimes < 0) throw new AppError('已使用次数必须是不小于 0 的整数');
        if (usedTimes > totalTimes) throw new AppError('已使用次数不能超过总次数（' + totalTimes + ' 次）');

        balance = 0;      // 特殊会员余额固定 0（普通会员转特殊会员时原余额清零）
        pkgCode = pkg.code;
      }

      const t = now();
      db.prepare(
        'UPDATE members SET name = ?, phone = ?, notes = ?, py = ?, py_abbr = ?, balance = ?, member_type = ?, package_type = ?, ' +
        'total_times = ?, used_times = ?, updated_at = ? WHERE id = ?'
      ).run(nm, ph,
        (body.notes === undefined || body.notes === null) ? (member.notes || '') : String(body.notes).trim().slice(0, 200),
        pyOf(nm).full, pyOf(nm).abbr,
        balance, memberType, pkgCode, totalTimes, usedTimes, t, id);

      db.prepare('UPDATE orders SET member_name = ?, member_phone = ? WHERE member_id = ?')
        .run(nm, ph, id);

      return db.prepare('SELECT * FROM members WHERE id = ?').get(id);
    });

    res.json({ success: true, data: run(), message: '会员信息已修改' });
  } catch (e) { next(e); }
});

/* ---------- 充值 / 续卡（所有会员都能充） ----------
   普通会员：按金额充余额（body.amount，单位：分）
   特殊会员：按套餐规则续次数（body.packageAmount，单位：元，必须是 50 的倍数）
   两种共用一个接口，按会员类型自动分流。 */
router.post('/:id/recharge', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id || id <= 0) throw new AppError('会员 ID 不正确');

    const body = req.body || {};
    const payMethod = normPayMethod(body.payMethod, false);
    const sellerId = parseInt(body.sellerId, 10) || 0;

    const run = db.transaction(function () {
      const member = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
      if (!member) throw new AppError('会员不存在', 404);

      const t = now();
      const special = String(member.member_type || 'normal') === 'special';

      /* ===== 特殊会员：续卡加次数 ===== */
      if (special) {
        const pkg = getPackage(member.package_type);
        if (!pkg) throw new AppError('该会员的套餐类型异常，请先点「编辑」重新选择套餐');

        const yuan = Number(body.packageAmount);
        if (!Number.isFinite(yuan) || yuan <= 0) throw new AppError('请输入续卡金额');
        if (yuan < 50) throw new AppError('续卡金额不能少于 50 元');
        if (!Number.isInteger(yuan) || yuan % 50 !== 0) throw new AppError('金额必须是 50 的倍数');

        const addTimes = Math.round(yuan * pkg.timesPer100 / 100);
        if (addTimes < 1) throw new AppError('金额必须是 50 的倍数');

        const usedTimes = parseInt(member.used_times) || 0;
        const oldTotal = parseInt(member.total_times) || 0;

        /* 累计模式：总次数累加、已使用次数保留
           （以前是把已用清零、总数 = 剩余 + 新增，顾客会觉得「我买了 12 次怎么只显示 6 次」） */
        const totalTimes = oldTotal + addTimes;
        if (totalTimes > 9999) throw new AppError('总次数不能超过 9999');

        const leftTimes = Math.max(0, totalTimes - usedTimes);
        const amountFen = Math.round(yuan * 100);
        const seller = sellerFor(amountFen, sellerId);

        db.prepare('UPDATE members SET total_times = ?, updated_at = ? WHERE id = ?')
          .run(totalTimes, t, id);

        db.prepare(
          "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, pay_method, seller_id, seller_name, seller_commission) " +
          "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(id, member.name, member.phone, '续卡 ' + addTimes + ' 次', amountFen,
               parseInt(member.balance) || 0, leftTimes,
               req.user.id, req.user.username, t, payMethod,
               seller.sellerId, seller.sellerName, seller.sellerCommission);

        return {
          memberType: 'special',
          addTimes: addTimes,
          totalTimes: totalTimes,
          usedTimes: usedTimes,
          leftTimes: leftTimes,
          amount: amountFen,
          sellerName: seller.sellerName,
          sellerCommission: seller.sellerCommission
        };
      }

      /* ===== 普通会员：充余额 ===== */
      const amount = parseInt(body.amount);
      if (!amount || amount <= 0) throw new AppError('充值金额必须大于 0');

      const after = (parseInt(member.balance) || 0) + amount;

      db.prepare('UPDATE members SET balance = ?, updated_at = ? WHERE id = ?').run(after, t, id);
      db.prepare(
        "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, pay_method) " +
        "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, ?, 0, NULL, ?, ?, ?, ?)"
      ).run(id, member.name, member.phone, '充值', amount, after,
             req.user.id, req.user.username, t, payMethod);

      return { memberType: 'normal', balanceAfter: after, amount: amount };
    });

    const result = run();
    const msg = result.memberType === 'special'
      ? '续卡成功，增加 ' + result.addTimes + ' 次，剩余 ' + result.leftTimes + ' 次'
      : '充值成功';

    res.json({ success: true, data: result, message: msg });
  } catch (e) { next(e); }
});

/* ---------- 按日期查询经营数据（办卡 / 充值 / 消费） ---------- */
router.get('/report', function (req, res, next) {
  try {
    function normDate(v, fallback) {
      const s = String(v || '').slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
    }

    const today = now().slice(0, 10);
    const from = normDate(req.query.from, today);
    let to = normDate(req.query.to, from);
    if (to < from) to = from;

    const fromTs = from + ' 00:00:00';
    const toTs = to + ' 23:59:59';

    const newMembers = db.prepare(
      'SELECT id, name, phone, member_type, package_type, total_times, used_times, balance, created_at ' +
      'FROM members WHERE created_at >= ? AND created_at <= ? ORDER BY created_at'
    ).all(fromTs, toTs);

    let newSpecialCount = 0, newNormalCount = 0;
    newMembers.forEach(function (m) {
      if (String(m.member_type || 'normal') === 'special') newSpecialCount++;
      else newNormalCount++;
    });

    const recharge = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s FROM orders " +
      "WHERE record_type = 'recharge' AND created_at >= ? AND created_at <= ?"
    ).get(fromTs, toTs);

    const consume = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s, IFNULL(SUM(use_times),0) AS t FROM orders " +
      "WHERE record_type = 'consume' AND created_at >= ? AND created_at <= ?"
    ).get(fromTs, toTs);

    res.json({
      success: true,
      data: {
        from: from,
        to: to,
        newMemberCount: newMembers.length,
        newSpecialCount: newSpecialCount,
        newNormalCount: newNormalCount,
        newMembers: newMembers,
        rechargeCount: Number(recharge.c) || 0,
        rechargeAmount: Number(recharge.s) || 0,
        consumeCount: Number(consume.c) || 0,
        consumeAmount: Number(consume.s) || 0,
        consumeTimes: Number(consume.t) || 0
      }
    });
  } catch (e) { next(e); }
});

/* ---------- 会员统计 ---------- */
router.get('/stats', function (req, res, next) {
  try {
    const d = new Date();
    const monthStart = d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-01 00:00:00';

    const r = db.prepare(
      "SELECT " +
      "  COUNT(*) AS total, " +
      "  SUM(CASE WHEN member_type = 'normal' THEN 1 ELSE 0 END) AS normalCount, " +
      "  SUM(CASE WHEN member_type = 'normal' THEN balance ELSE 0 END) AS normalBalance, " +
      "  SUM(CASE WHEN member_type = 'special' THEN 1 ELSE 0 END) AS specialCount, " +
      "  SUM(CASE WHEN member_type = 'special' THEN total_times ELSE 0 END) AS specialTotalTimes, " +
      "  SUM(CASE WHEN member_type = 'special' THEN (total_times - used_times) ELSE 0 END) AS specialLeftTimes, " +
      "  SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS monthNew " +
      "FROM members"
    ).get(monthStart);

    function n(v) { return Number(v) || 0; }

    res.json({
      success: true,
      data: {
        total: n(r.total),
        normalCount: n(r.normalCount),
        normalBalance: n(r.normalBalance),
        specialCount: n(r.specialCount),
        specialTotalTimes: n(r.specialTotalTimes),
        specialLeftTimes: n(r.specialLeftTimes),
        monthNew: n(r.monthNew)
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
function sendCsv(res, csv, filename) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
}
function dateTag() {
  const d = new Date();
  return '' + d.getFullYear() +
    String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0');
}

/* ---------- 导出：会员信息 CSV ---------- */
router.get('/export/members', function (req, res, next) {
  try {
    const rows = db.prepare(
      'SELECT m.*, (SELECT COUNT(*) FROM orders o WHERE o.member_id = m.id) AS order_count ' +
      'FROM members m ORDER BY m.id'
    ).all();

    const header = ['姓名', '手机号', '备注', '会员类型', '套餐', '余额(元)', '总次数', '已用次数',
                    '剩余次数', '办卡时间', '最后更新', '流水笔数'];

    const data = rows.map(function (m) {
      const special = String(m.member_type || 'normal') === 'special';
      const pkg = getPackage(m.package_type);
      return [
        m.name,
        m.phone,
        m.notes || '',
        special ? '次卡会员' : '储值会员',
        pkg ? pkg.label : '',
        (Number(m.balance || 0) / 100).toFixed(2),
        special ? (Number(m.total_times) || 0) : '',
        special ? (Number(m.used_times) || 0) : '',
        special ? Math.max(0, (Number(m.total_times) || 0) - (Number(m.used_times) || 0)) : '',
        m.created_at || '',
        m.updated_at || '',
        Number(m.order_count) || 0
      ];
    });

    sendCsv(res, toCsv(header, data), 'members_' + dateTag() + '.csv');
  } catch (e) { next(e); }
});

/* ---------- 导出：全部流水 CSV ---------- */
router.get('/export/orders', function (req, res, next) {
  try {
    const rows = db.prepare('SELECT * FROM orders ORDER BY created_at, id').all();

    const header = ['时间', '会员姓名', '手机号', '类型', '项目', '金额(元)',
                    '余额(元)', '扣次', '剩余次数', '店员',
                    '主做员工', '主做提成(元)', '助理', '助理提成(元)', '收款方式'];

    const data = rows.map(function (o) {
      const isRecharge = o.record_type === 'recharge';
      const hasTimesAfter = (o.times_after !== null && o.times_after !== undefined);
      return [
        o.created_at || '',
        o.member_name || '',
        o.member_phone || '',
        isRecharge ? '充值' : '消费',
        o.service_name || '',
        (Number(o.amount || 0) / 100).toFixed(2),
        hasTimesAfter ? '' : (Number(o.balance_after || 0) / 100).toFixed(2),
        Number(o.use_times || 0) > 0 ? Number(o.use_times) : '',
        hasTimesAfter ? Number(o.times_after) : '',
        o.operator || '',
        o.employee_name || '',
        (Number(o.employee_commission || 0) / 100).toFixed(2),
        o.helper_name || '',
        (Number(o.helper_commission || 0) / 100).toFixed(2),
        isRecharge ? payLabel(o.pay_method) : ''
      ];
    });

    sendCsv(res, toCsv(header, data), 'orders_' + dateTag() + '.csv');
  } catch (e) { next(e); }
});

/* ---------- 单个会员的流水（消费记录） ---------- */
router.get('/:id/orders', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id || id <= 0) throw new AppError('会员 ID 不正确');

    const member = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
    if (!member) throw new AppError('会员不存在', 404);

    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 200));

    const list = db.prepare(
      'SELECT * FROM orders WHERE member_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(id, limit);

    const agg = db.prepare(
      "SELECT " +
      "  COUNT(*) AS total, " +
      "  SUM(CASE WHEN record_type = 'consume' THEN 1 ELSE 0 END) AS consumeCount, " +
      "  SUM(CASE WHEN record_type = 'consume' THEN amount ELSE 0 END) AS consumeAmount, " +
      "  SUM(CASE WHEN record_type = 'consume' THEN use_times ELSE 0 END) AS consumeTimes, " +
      "  SUM(CASE WHEN record_type = 'recharge' THEN 1 ELSE 0 END) AS rechargeCount, " +
      "  SUM(CASE WHEN record_type = 'recharge' THEN amount ELSE 0 END) AS rechargeAmount, " +
      "  MIN(created_at) AS firstAt, " +
      "  MAX(created_at) AS lastAt " +
      "FROM orders WHERE member_id = ?"
    ).get(id);

    function n(v) { return Number(v) || 0; }

    res.json({
      success: true,
      data: {
        member: member,
        list: list,
        summary: {
          total: n(agg.total),
          consumeCount: n(agg.consumeCount),
          consumeAmount: n(agg.consumeAmount),
          consumeTimes: n(agg.consumeTimes),
          rechargeCount: n(agg.rechargeCount),
          rechargeAmount: n(agg.rechargeAmount),
          firstAt: agg.firstAt || null,
          lastAt: agg.lastAt || null
        }
      }
    });
  } catch (e) { next(e); }
});

/* ---------- 批量导入（导入的都是普通会员） ---------- */
function splitLine(line) {
  return line.trim()
    .split(/[,，\t|;；]+|\s+/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s !== ''; });
}

router.post('/import', function (req, res, next) {
  try {
    const body = req.body || {};
    const text = String(body.text || '');
    const mode = String(body.mode || 'skip');

    if (!text.trim()) throw new AppError('请粘贴要导入的数据');
    if (mode !== 'skip' && mode !== 'update' && mode !== 'add') {
      throw new AppError('导入模式不正确');
    }

    const lines = text.split(/\r?\n/)
      .map(function (l) { return l.trim(); })
      .filter(function (l) { return l !== ''; });

    const result = { total: 0, inserted: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
    const isPhone = function (s) { return /^1\d{10}$/.test(s); };
    const isNumber = function (s) { return /^\d+(\.\d{1,2})?$/.test(s); };

    const run = db.transaction(function () {
      lines.forEach(function (line, idx) {
        result.total++;
        try {
          const parts = splitLine(line);
          if (!parts.length) { result.skipped++; return; }

          let phone = null;
          let name = null;
          let balanceYuan = 0;

          parts.forEach(function (p) {
            if (isPhone(p)) phone = p;
            else if (isNumber(p)) balanceYuan = parseFloat(p);
            else if (!name) name = p;
          });

          if (!phone) throw new Error('未识别到 11 位手机号');
          if (!name) throw new Error('未识别到姓名');

          const balanceFen = Math.max(0, Math.round(balanceYuan * 100));
          const exist = db.prepare('SELECT * FROM members WHERE phone = ?').get(phone);
          const t = now();

          if (!exist) {
            const info = db.prepare(
              'INSERT INTO members (name, phone, balance, member_type, package_type, total_times, used_times, created_at, updated_at) ' +
              "VALUES (?, ?, ?, 'normal', NULL, 0, 0, ?, ?)"
            ).run(name, phone, balanceFen, t, t);

            if (balanceFen > 0) {
              db.prepare(
                "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at) " +
                "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, ?, 0, NULL, ?, ?, ?)"
              ).run(info.lastInsertRowid, name, phone, '导入开卡', balanceFen, balanceFen,
                     req.user.id, req.user.username, t);
            }
            result.inserted++;
          } else {
            if (String(exist.member_type || 'normal') === 'special') {
              throw new Error('该手机号已是特殊会员（套餐次卡），请手动处理');
            }
            if (mode === 'skip') {
              result.skipped++;
            } else if (mode === 'update') {
              db.prepare('UPDATE members SET name = ?, balance = ?, updated_at = ? WHERE id = ?')
                .run(name, balanceFen, t, exist.id);
              result.updated++;
            } else {
              const after = exist.balance + balanceFen;
              db.prepare('UPDATE members SET name = ?, balance = ?, updated_at = ? WHERE id = ?')
                .run(name || exist.name, after, t, exist.id);

              if (balanceFen > 0) {
                db.prepare(
                  "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at) " +
                  "VALUES (?, ?, ?, 'recharge', NULL, ?, ?, ?, 0, NULL, ?, ?, ?)"
                ).run(exist.id, name || exist.name, phone, '导入累加', balanceFen, after,
                       req.user.id, req.user.username, t);
              }
              result.updated++;
            }
          }
        } catch (err) {
          result.failed++;
          if (result.errors.length < 30) {
            result.errors.push('第 ' + (idx + 1) + ' 行：' + err.message);
          }
        }
      });
    });

    run();
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

/* ---------- 删除会员（流水保留，无二级密码） ----------
   1) PRAGMA foreign_keys 必须在事务之外执行；
   2) 先把 orders.member_id 改成 0（哨兵值），再删 members 这一行；
   3) finally 里一定把外键重新打开。 */
router.delete('/:id', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id || id <= 0) throw new AppError('会员 ID 不正确');

    db.exec('PRAGMA foreign_keys = OFF');
    let result;
    try {
      const run = db.transaction(function () {
        const member = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
        if (!member) throw new AppError('会员不存在', 404);

        const cnt = db.prepare('SELECT COUNT(*) AS c FROM orders WHERE member_id = ?').get(id).c;

        if (cnt > 0) {
          db.prepare('UPDATE orders SET member_id = 0 WHERE member_id = ?').run(id);
        }

        db.prepare('DELETE FROM members WHERE id = ?').run(id);

        return {
          id: id,
          name: member.name,
          phone: member.phone,
          balance: member.balance,
          orderCount: cnt
        };
      });
      result = run();
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }

    res.json({ success: true, data: result, message: '会员已删除，历史流水已保留' });
  } catch (e) { next(e); }
});

module.exports = router;
