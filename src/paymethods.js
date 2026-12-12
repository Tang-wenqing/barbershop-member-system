'use strict';
/* ================= 收款方式 =================
   散客收款、办卡、续卡、充值都用这一套，保证业绩统计口径一致。
*/
const { AppError } = require('./utils');

const PAY_METHODS = {
  wechat: '微信',
  alipay: '支付宝',
  douyin: '抖音',
  meituan: '美团',
  cash: '现金'
};

function payLabel(code) {
  if (!code) return '未记录';
  return PAY_METHODS[code] || String(code);
}

function normPayMethod(v, required) {
  const m = String(v === undefined || v === null ? '' : v).trim();
  if (!m) {
    if (required) throw new AppError('请选择收款方式（微信 / 支付宝 / 抖音 / 美团 / 现金）');
    return null;
  }
  if (!PAY_METHODS[m]) throw new AppError('收款方式不正确（微信 / 支付宝 / 抖音 / 美团 / 现金）');
  return m;
}

module.exports = { PAY_METHODS, payLabel, normPayMethod };
