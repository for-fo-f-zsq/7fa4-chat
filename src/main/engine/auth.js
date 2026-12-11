'use strict';

// 登录辅助：口令本地先做 md5(password + "syzoj2_xxx")（与渲染层登录流程一致）。
// 只依赖 node:crypto，不引入任何 npm 依赖。

const crypto = require('node:crypto');
const { PASSWORD_SALT } = require('./constants');

/** md5 十六进制小写 */
function md5(text) {
  return crypto.createHash('md5').update(String(text == null ? '' : text), 'utf8').digest('hex');
}

/** 明文口令 → OJ /api/login 需要的 md5 值 */
function md5Password(password) {
  return md5(String(password == null ? '' : password) + PASSWORD_SALT);
}

/**
 * 归一化登录参数（渲染端 bridge.engineLogin 传 {username, md5pwd}；
 * 设置里的自动重登可能只有明文密码，这里一并支持）。
 * @returns {{username:string, md5pwd:string}}
 */
function normalizeLoginArgs(args = {}) {
  const username = String(args.username == null ? '' : args.username);
  let md5pwd = args.md5pwd != null ? String(args.md5pwd) : '';
  if (!md5pwd && args.password != null) md5pwd = md5Password(args.password);
  if (!md5pwd && args.pwd != null) md5pwd = md5Password(args.pwd);
  return { username, md5pwd };
}

module.exports = { md5, md5Password, normalizeLoginArgs };
