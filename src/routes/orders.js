'use strict';
const express = require('express');
const db = require('../db');
const { AppError, formatDateTime, todayStr } = require('../utils');
const { getServiceByCode } = require('../services');
const { commissionFor } = require('../commission');
const { normPayMethod } = require('../paymethods');

const router = express.Router();

/* ---------- 自定义消费配置 ---------- */
const CUSTOM_CODE = 'custom';
const CUSTOM_NAME = '自定义消费';
const MAX_CUSTOM_CENTS = 100000;          // 单笔上限 1000 元

/* ---------- 套餐定义（与 members.js、public/js/app.js 保持一致） ---------- */
const PACKAGES = {
  haircut: { code: 'haircut', label: '理发套餐', serviceName: '洗剪吹', servicePrice: 2500, price: 10000, times: 6 },
  wash:    { code: 'wash',    label: '洗发套餐', serviceName: '洗吹',   servicePrice: 1500, price: 10000, times: 10 }
};
function getPackage(code) { return PACKAGES[String(code || '')] || null; }

/* 判断某个服务项目是否属于该套餐（理发套餐只能做洗剪吹 25 元；洗发套餐只能做洗吹 15 元） */
function isServiceAllowed(pkg, service) {
  if (!pkg || !service) return false;
  const name = String(service.name || '').replace(/\s/g, '');
  const price = Number(service.price || 0);
  if (pkg.code === 'haircut') return name.indexOf('洗剪吹') >= 0 || price === 2500;
  if (pkg.code === 'wash') return name.indexOf('洗吹') >= 0 || price === 1500;
  return false;
}

/* ---------- 日期时间规范化 + 严格校验（2 月 30 号这种会被拦住） ---------- */
function pad2(n) { return (n < 10 ? '0' : '') + n; }

function normalizeDateTime(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim().replace('T', ' ');
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (!m) throw new AppError('日期时间格式不正确，应为 YYYY-MM-DD HH:mm:ss');

  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const hh = m[4] === undefined ? 0 : +m[4];
  const mi = m[5] === undefined ? 0 : +m[5];
  const ss = m[6] === undefined ? 0 : +m[6];

  if (y < 2000 || y > 2100) throw new AppError('年份不正确');
  if (mo < 1 || mo > 12) throw new AppError('月份不正确');
  if (d < 1 || d > 31) throw new AppError('日期不正确');
  if (hh > 23 || mi > 59 || ss > 59) throw new AppError('时间不正确');

  const dt = new Date(y, mo - 1, d, hh, mi, ss);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    throw new AppError('该日期不存在，请检查');
  }

  return y + '-' + pad2(mo) + '-' + pad2(d) + ' ' + pad2(hh) + ':' + pad2(mi) + ':' + pad2(ss);
}

/* ---------- 今日统计 ---------- */
router.get('/summary', function (req, res, next) {
  try {
    const day = todayStr();
    const like = day + '%';

    const consume = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s FROM orders WHERE record_type = 'consume' AND created_at LIKE ? AND IFNULL(status,0) = 0"
    ).get(like);

    const recharge = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s FROM orders WHERE record_type = 'recharge' AND created_at LIKE ? AND IFNULL(status,0) = 0"
    ).get(like);

    const members = db.prepare('SELECT COUNT(*) AS c, IFNULL(SUM(balance),0) AS s FROM members').get();

    /* 散客收入：也算进「今日消费」 */
    const walkin = db.prepare(
      "SELECT COUNT(*) AS c, IFNULL(SUM(amount),0) AS s, IFNULL(SUM(employee_commission + helper_commission),0) AS k " +
      "FROM walkins WHERE created_at LIKE ? AND IFNULL(status,0) = 0"
    ).get(like);

    /* 会员消费产生的提成合计 */
    const consumeComm = db.prepare(
      "SELECT IFNULL(SUM(employee_commission + helper_commission),0) AS k FROM orders " +
      "WHERE record_type = 'consume' AND created_at LIKE ? AND IFNULL(status,0) = 0"
    ).get(like);

    /* 总余额 = 储值卡余额 + 次卡剩余次数折算金额（次卡没有 balance 字段） */
    const normalOnly = db.prepare(
      "SELECT IFNULL(SUM(balance),0) AS s FROM members WHERE member_type = 'normal'"
    ).get();

    const specialList = db.prepare(
      "SELECT package_type, total_times, used_times FROM members WHERE member_type = 'special'"
    ).all();

    let specialValue = 0, specialLeftTimes = 0, specialCardCount = 0;
    specialList.forEach(function (m) {
      const left = Math.max(0, (Number(m.total_times) || 0) - (Number(m.used_times) || 0));
      if (left <= 0) return;
      const pkg = getPackage(m.package_type);
      if (!pkg) return;
      specialValue += Math.round((pkg.price || 10000) / (pkg.times || 1)) * left;
      specialLeftTimes += left;
      specialCardCount += 1;
    });

    res.json({
      success: true,
      data: {
        date: day,
        consumeTotal: consume.s,
        rechargeTotal: recharge.s,
        consumeCount: consume.c,
        walkinTotal: Number(walkin.s) || 0,
        walkinCount: Number(walkin.c) || 0,
        walkinCommission: Number(walkin.k) || 0,
        consumeCommission: Number(consumeComm.k) || 0,
        totalCommission: (Number(walkin.k) || 0) + (Number(consumeComm.k) || 0),
        totalConsume: (Number(consume.s) || 0) + (Number(walkin.s) || 0),
        totalConsumeCount: (Number(consume.c) || 0) + (Number(walkin.c) || 0),
        memberCount: members.c,
        totalBalance: Number(normalOnly.s) + specialValue,
        normalBalance: Number(normalOnly.s),
        specialValue: specialValue,
        specialLeftTimes: specialLeftTimes,
        specialCardCount: specialCardCount
      }
    });
  } catch (e) { next(e); }
});

/* ---------- 消费扣费（普通会员扣余额 / 特殊会员扣次数） ---------- */
router.post('/', function (req, res, next) {
  try {
    const body = req.body || {};
    const memberId = parseInt(body.memberId);
    const serviceCode = String(body.serviceCode || '').trim();
    const employeeId = parseInt(body.employeeId, 10) || 0;
    const helperId = parseInt(body.helperId, 10) || 0;

    if (!memberId) throw new AppError('请先选择会员');
    if (!serviceCode) throw new AppError('请选择服务项目');
    if (!employeeId) throw new AppError('请选择服务员工');

    const run = db.transaction(function () {
      const member = db.prepare('SELECT * FROM members WHERE id = ?').get(memberId);
      if (!member) throw new AppError('会员不存在', 404);

      /* ================= 特殊会员：扣次数 ================= */
      if (String(member.member_type || 'normal') === 'special') {
        const pkg = getPackage(member.package_type);
        if (!pkg) throw new AppError('该会员的套餐数据异常，请到「会员管理 → 编辑」里重新设置套餐');
        if (serviceCode === CUSTOM_CODE) throw new AppError('特殊会员不能使用自定义金额消费');

        const svc = getServiceByCode(serviceCode);
        if (!svc) throw new AppError('服务项目不存在');

        if (!isServiceAllowed(pkg, svc)) {
          throw new AppError('该会员是「' + pkg.label + '」，只能做「' + pkg.serviceName + '」，不能做「' + svc.name + '」');
        }

        const total = parseInt(member.total_times) || 0;
        const used = parseInt(member.used_times) || 0;
        const left = total - used;

        if (left <= 0) {
          throw new AppError('次数已耗尽（共 ' + total + ' 次，已用 ' + used + ' 次），请先点「续卡」加次数');
        }

        const after = left - 1;
        /* 每次划卡记多少金额：套餐总价 ÷ 次数（100 元 6 次 = 16.67 元/次） */
        const unitPrice = Math.round((pkg.price || 10000) / (pkg.times || 1));
        const t = formatDateTime();
        /* 次卡按每次折合价算提成（16.67 × 40% ≈ 6.67） */
        const staff = commissionFor(unitPrice, employeeId, helperId);

        db.prepare('UPDATE members SET used_times = ?, balance = 0, updated_at = ? WHERE id = ?')
          .run(used + 1, t, memberId);

        db.prepare(
          "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, " +
          "employee_id, employee_name, employee_commission, helper_id, helper_name, helper_commission) " +
          "VALUES (?, ?, ?, 'consume', ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(memberId, member.name, member.phone, svc.code, svc.name, unitPrice, after,
               req.user.id, req.user.username, t,
               staff.employeeId, staff.employeeName, staff.employeeCommission,
               staff.helperId, staff.helperName, staff.helperCommission);

        return {
          special: true,
          memberName: member.name,
          serviceName: svc.name,
          amount: unitPrice,
          balanceAfter: 0,
          useTimes: 1,
          timesAfter: after,
          totalTimes: total,
          employeeName: staff.employeeName,
          employeeCommission: staff.employeeCommission,
          helperName: staff.helperName,
          helperCommission: staff.helperCommission
        };
      }

      /* ================= 普通会员：扣余额 ================= */
      let service;
      let amount;

      if (serviceCode === CUSTOM_CODE) {
        const raw = (body.amount !== undefined && body.amount !== null) ? body.amount : body.customAmount;
        const yuan = Number(raw);

        if (!Number.isFinite(yuan)) throw new AppError('请输入正确的金额');
        amount = Math.round(yuan * 100);
        if (amount <= 0) throw new AppError('自定义金额必须大于 0');
        if (amount > MAX_CUSTOM_CENTS) {
          throw new AppError('单笔自定义金额不能超过 ' + (MAX_CUSTOM_CENTS / 100).toFixed(2) + ' 元');
        }

        service = { code: CUSTOM_CODE, name: CUSTOM_NAME };
      } else {
        service = getServiceByCode(serviceCode);
        if (!service) throw new AppError('服务项目不存在');
        amount = service.price;
      }

      if (member.balance < amount) {
        throw new AppError('余额不足，当前余额 ' + (member.balance / 100).toFixed(2) +
          ' 元，本项目需要 ' + (amount / 100).toFixed(2) + ' 元');
      }

      const after = member.balance - amount;
      const t = formatDateTime();
      /* 储值扣余额：按实际扣的钱算提成（扣 25 元 → 提 10 元） */
      const staff = commissionFor(amount, employeeId, helperId);

      db.prepare('UPDATE members SET balance = ?, updated_at = ? WHERE id = ?').run(after, t, memberId);
      db.prepare(
        "INSERT INTO orders (member_id, member_name, member_phone, record_type, service_code, service_name, amount, balance_after, use_times, times_after, user_id, operator, created_at, " +
        "employee_id, employee_name, employee_commission, helper_id, helper_name, helper_commission) " +
        "VALUES (?, ?, ?, 'consume', ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(memberId, member.name, member.phone, service.code, service.name,
             amount, after, req.user.id, req.user.username, t,
             staff.employeeId, staff.employeeName, staff.employeeCommission,
             staff.helperId, staff.helperName, staff.helperCommission);

      return {
        special: false,
        balanceAfter: after,
        memberName: member.name,
        serviceName: service.name,
        amount: amount,
        employeeName: staff.employeeName,
        employeeCommission: staff.employeeCommission,
        helperName: staff.helperName,
        helperCommission: staff.helperCommission
      };
    });

    res.json({ success: true, data: run() });
  } catch (e) { next(e); }
});

/* ---------- 修改消费日期时间（已取消二级密码） ---------- */
router.put('/:id/datetime', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id || id <= 0) throw new AppError('流水 ID 不正确');

    const body = req.body || {};
    const createdAt = normalizeDateTime(
      body.createdAt !== undefined ? body.createdAt : body.datetime
    );
    /* 可选：同时修改充值记录的收款方式（旧数据补录/选错了改） */
    const payMethod = normPayMethod(body.payMethod, false);

    const run = db.transaction(function () {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!order) throw new AppError('流水记录不存在', 404);

      if (payMethod && String(order.record_type) !== 'recharge') {
        throw new AppError('只有充值 / 办卡记录能改收款方式');
      }

      if (payMethod) {
        db.prepare('UPDATE orders SET created_at = ?, pay_method = ? WHERE id = ?').run(createdAt, payMethod, id);
      } else {
        db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(createdAt, id);
      }

      return {
        id: id,
        oldCreatedAt: order.created_at,
        newCreatedAt: createdAt,
        payMethod: payMethod || order.pay_method || null,
        memberName: order.member_name,
        serviceName: order.service_name,
        amount: order.amount
      };
    });

    res.json({ success: true, data: run(), message: '日期已修改' });
  } catch (e) { next(e); }
});

/* ---------- 流水列表 ---------- */
router.get('/', function (req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 20));
    const type = String(req.query.type || '').trim();
    const q = String(req.query.q || '').trim();

    const conds = [];
    const params = [];

    if (type === 'consume' || type === 'recharge') {
      conds.push('record_type = ?');
      params.push(type);
    }
    if (q) {
      conds.push('(member_name LIKE ? OR member_phone LIKE ?)');
      params.push('%' + q + '%', '%' + q + '%');
    }

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

    /* 散客收款也列为流水：没有按姓名/电话搜索时一起合并展示 */
    const onlyWalkins = type === 'walkin';
    const includeWalkins = !onlyWalkins && !type && !q;
    const orderWhere = onlyWalkins ? 'WHERE 1 = 0' : where;

    const orderCount = onlyWalkins ? 0 : db.prepare('SELECT COUNT(*) AS c FROM orders ' + where).get(...params).c;
    const walkinCount = (includeWalkins || onlyWalkins)
      ? db.prepare('SELECT COUNT(*) AS c FROM walkins').get().c
      : 0;
    const total = Number(orderCount) + Number(walkinCount);
    const pages = Math.max(1, Math.ceil(total / pageSize));

    const orderSelect =
      'SELECT \'order\' AS source, id, member_name, member_phone, record_type, service_code, service_name, ' +
      '       amount, balance_after, use_times, times_after, employee_id, employee_name, employee_commission, ' +
      '       helper_id, helper_name, helper_commission, seller_id, seller_name, seller_commission, ' +
      '       status, pay_method, operator, created_at ' +
      'FROM orders ' + orderWhere;

    const walkinSelect =
      'SELECT \'walkin\' AS source, id, \'散客\' AS member_name, \'\' AS member_phone, \'walkin\' AS record_type, service_code, service_name, ' +
      '       amount, 0 AS balance_after, 0 AS use_times, NULL AS times_after, employee_id, employee_name, employee_commission, ' +
      '       helper_id, helper_name, helper_commission, NULL AS seller_id, NULL AS seller_name, 0 AS seller_commission, ' +
      '       status, pay_method, operator, created_at ' +
      'FROM walkins';

    const parts = [orderSelect];
    if (includeWalkins || onlyWalkins) parts.push(walkinSelect);

    const list = db.prepare(
      'SELECT * FROM (' + parts.join(' UNION ALL ') + ') ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'
    ).all(...(onlyWalkins ? [] : params), pageSize, (page - 1) * pageSize);

    res.json({ success: true, data: { list: list, total: total, page: page, pageSize: pageSize, pages: pages } });
  } catch (e) { next(e); }
});

/* ---------- 撤销一条消费记录（回滚次数 / 余额） ---------- */
router.post('/:id/revert', function (req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (!id) throw new AppError('记录 ID 不正确');

    const run = db.transaction(function () {
      const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new AppError('记录不存在', 404);
      if (String(o.record_type) !== 'consume') {
        throw new AppError('只有消费记录能撤销；充值/续卡请在会员管理里处理');
      }
      if (Number(o.status) === 1) throw new AppError('这条记录已经撤销过了');
      if (!o.member_id) throw new AppError('这条记录已脱离会员，无法自动回滚');

      const m = db.prepare('SELECT * FROM members WHERE id = ?').get(o.member_id);
      if (!m) throw new AppError('该会员已不存在，无法回滚');

      const t = formatDateTime();
      const useTimes = Number(o.use_times) || 0;
      let restoredTimes = 0;
      let balanceAfter = Number(m.balance) || 0;

      if (useTimes > 0) {
        const used = Math.max(0, (Number(m.used_times) || 0) - useTimes);
        db.prepare('UPDATE members SET used_times = ?, updated_at = ? WHERE id = ?').run(used, t, m.id);
        restoredTimes = useTimes;
      } else {
        balanceAfter = (Number(m.balance) || 0) + (Number(o.amount) || 0);
        db.prepare('UPDATE members SET balance = ?, updated_at = ? WHERE id = ?').run(balanceAfter, t, m.id);
      }

      db.prepare('UPDATE orders SET status = 1 WHERE id = ?').run(id);

      return {
        restoredTimes: restoredTimes,
        amount: Number(o.amount) || 0,
        balanceAfter: balanceAfter,
        memberName: o.member_name,
        serviceName: o.service_name
      };
    });

    res.json({ success: true, data: run() });
  } catch (e) { next(e); }
});

module.exports = router;
