'use strict';
/* ================= 员工提成计算 =================
   规则（2026-11 与店主确认）：
   · 主做员工拿 primary_rate（默认 40%）
   · 助理拿 helper_rate（默认 10%），主做 + 助理 = 合计 50%
   · 两人可以互相做助理，谁主做谁拿 40%
   · 提成基数 = 本单实收 / 划卡金额（次卡按每次折合价，例如 100 元 6 次 = 16.67 元）
   · 金额一律按「分」计算，比例按百分比（40 表示 40%），结果四舍五入到分
*/
const db = require('./db');
const { AppError } = require('./utils');

function calcCommission(amountFen, ratePct) {
  const a = Number(amountFen) || 0;
  const r = Number(ratePct) || 0;
  if (a <= 0 || r <= 0) return 0;
  return Math.round(a * r / 100);
}

function findActiveEmployee(id) {
  const n = parseInt(id, 10);
  if (!n || n <= 0) return null;
  return db.prepare('SELECT * FROM employees WHERE id = ? AND active = 1').get(n) || null;
}

/* 根据金额 + 主做 / 助理，算出一单的提成明细 */
function commissionFor(amountFen, employeeId, helperId) {
  const empId = parseInt(employeeId, 10) || 0;
  const helpId = parseInt(helperId, 10) || 0;

  if (!empId) throw new AppError('请选择服务员工');

  const emp = findActiveEmployee(empId);
  if (!emp) throw new AppError('服务员工不存在或已停用，请刷新页面后重试');

  let helper = null;
  if (helpId) {
    if (helpId === empId) throw new AppError('助理不能和服务员工是同一个人');
    helper = findActiveEmployee(helpId);
    if (!helper) throw new AppError('助理不存在或已停用，请刷新页面后重试');
  }

  return {
    employeeId: Number(emp.id),
    employeeName: emp.name,
    employeeRate: Number(emp.primary_rate) || 0,
    employeeCommission: calcCommission(amountFen, emp.primary_rate),
    helperId: helper ? Number(helper.id) : null,
    helperName: helper ? helper.name : null,
    helperRate: helper ? (Number(helper.helper_rate) || 0) : 0,
    helperCommission: helper ? calcCommission(amountFen, helper.helper_rate) : 0
  };
}

/* 卖卡（办卡 / 续卡）的售卡提成：金额 × 该员工的售卡比例（默认 5%） */
function sellerFor(amountFen, sellerId) {
  const id = parseInt(sellerId, 10) || 0;
  if (!id) return { sellerId: null, sellerName: null, sellerRate: 0, sellerCommission: 0 };

  const emp = findActiveEmployee(id);
  if (!emp) throw new AppError('办卡员工不存在或已停用，请刷新页面后重试');

  return {
    sellerId: Number(emp.id),
    sellerName: emp.name,
    sellerRate: Number(emp.sales_rate) || 0,
    sellerCommission: calcCommission(amountFen, emp.sales_rate)
  };
}

module.exports = { calcCommission, commissionFor, sellerFor, findActiveEmployee };
