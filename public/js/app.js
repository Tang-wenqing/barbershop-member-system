(function () {
  'use strict';

  /* ================= 工具 ================= */
  function $(id) { return document.getElementById(id); }

  function fen2yuan(fen) { return (Number(fen || 0) / 100).toFixed(2); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var toastTimer = null;
  function toast(msg, type) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, 2400);
  }

  /* ================= 套餐定义（与服务端保持一致） ================= */
  var PACKAGES = {
    haircut: { code: 'haircut', label: '理发套餐', serviceName: '洗剪吹', servicePrice: 2500, timesPer100: 6 },
    wash:    { code: 'wash',    label: '洗发套餐', serviceName: '洗吹',   servicePrice: 1500, timesPer100: 10 }
  };

  function pkgOf(code) { return PACKAGES[String(code || '')] || null; }
  function isSpecial(m) { return !!m && m.member_type === 'special'; }
  function memberTotal(m) { return Number(m && m.total_times || 0); }
  function memberUsed(m) { return Number(m && m.used_times || 0); }
  function memberLeft(m) { return Math.max(0, memberTotal(m) - memberUsed(m)); }
  function pkgLabel(m) { var p = pkgOf(m && m.package_type); return p ? p.label : '套餐'; }

  function isServiceAllowed(pkg, svc) {
    if (!pkg || !svc) return false;
    var name = String(svc.name || '').replace(/\s/g, '');
    var price = Number(svc.price || 0);
    if (pkg.code === 'haircut') return name.indexOf('洗剪吹') >= 0 || price === 2500;
    if (pkg.code === 'wash') return name.indexOf('洗吹') >= 0 || price === 1500;
    return false;
  }

  function totalTimesOf(pkgCode, yuan) {
    var p = pkgOf(pkgCode);
    if (!p) return 0;
    return Math.round(Number(yuan || 0) * p.timesPer100 / 100);
  }

  function specialBadge() {
    return '<span style="display:inline-block;margin-left:6px;padding:1px 6px;border-radius:9px;' +
           'background:#2d6cdf;color:#fff;font-size:11px;vertical-align:middle;">特殊</span>';
  }

  /* ================= 弹窗 =================
     注意：确定按钮的处理函数如果在最后返回 false，
     弹窗就不会关闭（校验失败时用，或者要弹出下一层弹窗时用）。 */
  var modalOkHandler = null;
  var modalBusy = false;   /* 防止连点「确定」重复提交（扣费 / 收款这种） */
  function showModal(title, bodyHtml, onOk, okText, hideCancel) {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = bodyHtml;
    $('modalOk').textContent = okText || '确定';
    $('modalCancel').style.display = hideCancel ? 'none' : '';
    modalOkHandler = onOk || null;
    $('modalMask').classList.add('show');
  }
  function closeModal() {
    $('modalMask').classList.remove('show');
    modalOkHandler = null;
    modalBusy = false;
    $('modalOk').disabled = false;
  }
  $('modalOk').addEventListener('click', function () {
    var h = modalOkHandler;
    if (!h) { closeModal(); return; }
    if (modalBusy) return;
    modalBusy = true;
    $('modalOk').disabled = true;

    var r;
    try {
      r = h();
    } catch (err) {
      modalBusy = false;
      $('modalOk').disabled = false;
      throw err;
    }

    if (r === false) {           // 校验没过 / 已弹出下一层，保持现状
      modalBusy = false;
      $('modalOk').disabled = false;
      return;
    }
    closeModal();
  });
  $('modalCancel').addEventListener('click', closeModal);
  $('modalMask').addEventListener('click', function (e) {
    if (e.target === $('modalMask')) closeModal();
  });

  /* ================= API 封装 ================= */
  function api(path, options) {
    options = options || {};
    var token = localStorage.getItem('token');
    if (!token) {
      location.href = 'login.html';
      return Promise.reject(new Error('未登录'));
    }

    var headers = { 'Content-Type': 'application/json' };
    headers['Authorization'] = 'Bearer ' + token;

    return fetch(path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body
    }).then(function (res) {
      if (res.status === 401) {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        location.href = 'login.html';
        throw new Error('登录已过期');
      }
      return res.json().catch(function () { return null; }).then(function (json) {
        if (!json || !json.success) {
          throw new Error((json && json.message) || '请求失败');
        }
        return json.data;
      });
    });
  }

  /* ================= 自定义消费配置 ================= */
  var CUSTOM_CODE = 'custom';
  var CUSTOM_NAME = '自定义消费';
  var MAX_CUSTOM_CENTS = 100000;

  /* ================= 状态 ================= */
  var currentMember = null;
  var servicesGroups = [];
  var servicesFlat = [];
  var orderPage = 1;
  var orderPages = 1;
  var memberPage = 1;
  var memberPages = 1;

  var employees = [];        // 员工列表（含比例）
  var walkinPay = 'wechat';  // 当前选中的散客支付方式

  /* ================= 顶部用户 & 退出 ================= */
  (function () {
    try {
      var u = JSON.parse(localStorage.getItem('user') || '{}');
      $('currentUser').textContent = u.username ? ('店员：' + u.username) : '';
    } catch (e) {}
  })();

  $('logoutBtn').addEventListener('click', function () {
    showModal('确认退出', '确定要退出登录吗？', function () {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      location.href = 'login.html';
    });
  });

  /* ================= 标签页切换 ================= */
  var tabs = document.querySelectorAll('.tab');
  Array.prototype.forEach.call(tabs, function (tab) {
    tab.addEventListener('click', function () {
      var name = tab.dataset.tab;
      Array.prototype.forEach.call(tabs, function (t) {
        t.classList.toggle('active', t === tab);
      });
      Array.prototype.forEach.call(document.querySelectorAll('.tab-panel'), function (p) {
        p.classList.toggle('active', p.id === 'panel-' + name);
      });
      if (name === 'orders') { loadSummary(); loadOrders(1); bizInit(); }
      if (name === 'members') { loadMembers(1); }
      if (name === 'walkin') { loadEmployees(); loadWalkins(); }
      if (name === 'commission') { initCommDates(); loadCommissions(); loadEmployees(); }
    });
  });

  /* ================= 加载服务项目 ================= */
  function loadServices() {
    return api('/api/services').then(function (groups) {
      servicesGroups = groups || [];
      servicesFlat = [];
      servicesGroups.forEach(function (g) {
        (g.items || []).forEach(function (s) {
          servicesFlat.push({ code: s.code, name: s.name, price: s.price, category: g.category });
        });
      });
      renderServiceOptions();
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  /* 按当前会员重建项目下拉框 */
  function renderServiceOptions() {
    var sel = $('serviceSelect');
    sel.innerHTML = '<option value="">请选择项目</option>';
    sel.disabled = false;

    /* ---- 特殊会员：只留套餐对应的那 1 项（不需要手动金额入口） ---- */
    if (isSpecial(currentMember)) {
      if ($('pickCustomTip')) $('pickCustomTip').style.display = 'none';
      var pkg = pkgOf(currentMember.package_type);
      var allowed = servicesFlat.filter(function (s) { return isServiceAllowed(pkg, s); });

      if (!allowed.length) {
        var bad = document.createElement('option');
        bad.value = '';
        bad.textContent = '（找不到「' + (pkg ? pkg.serviceName : '套餐项目') + '」，请检查服务项目设置）';
        sel.appendChild(bad);
        sel.disabled = true;
        updateConsumeBtn();
        return;
      }

      allowed.forEach(function (s) {
        var opt = document.createElement('option');
        opt.value = s.code;
        opt.textContent = s.name + '（每次扣 1 次）';
        opt.dataset.price = s.price;
        opt.dataset.name = s.name;
        sel.appendChild(opt);
      });
      sel.value = allowed[0].code;
      updateConsumeBtn();
      return;
    }

    /* ---- 普通会员：自定义金额放最上面（不会因为项目多而被挤到下面看不到） ---- */
    if ($('pickCustomTip')) $('pickCustomTip').style.display = '';
    var custom = document.createElement('option');
    custom.value = CUSTOM_CODE;
    custom.textContent = '✎ 自定义金额（手动输入）';
    sel.appendChild(custom);

    servicesGroups.forEach(function (g) {
      var og = document.createElement('optgroup');
      og.label = g.category;
      (g.items || []).forEach(function (s) {
        var opt = document.createElement('option');
        opt.value = s.code;
        opt.textContent = s.name + '（' + fen2yuan(s.price) + ' 元）';
        opt.dataset.price = s.price;
        opt.dataset.name = s.name;
        og.appendChild(opt);
      });
      sel.appendChild(og);
    });

    updateConsumeBtn();
  }

  /* 切换项目时的界面处理 */
  function onServiceChange() {
    var sel = $('serviceSelect');

    /* 特殊会员：没有金额区，只有次数提示 */
    if (isSpecial(currentMember)) {
      $('priceRow').style.display = 'none';
      $('customAmountItem').style.display = 'none';
      updatePkgInfo();
      return;
    }

    var isCustom = sel.value === CUSTOM_CODE;
    $('pkgRow').style.display = 'none';
    $('priceRow').style.display = isCustom ? 'none' : '';
    $('customAmountItem').style.display = isCustom ? '' : 'none';

    if (isCustom) {
      $('servicePrice').textContent = '0.00 元';
      if ($('customAmount').value === '') {
        setTimeout(function () { try { $('customAmount').focus(); } catch (e) {} }, 50);
      }
    } else {
      var opt = sel.selectedOptions[0];
      var price = opt && opt.dataset ? opt.dataset.price : null;
      $('servicePrice').textContent = (price ? fen2yuan(price) : '0.00') + ' 元';
    }
    updateConsumeBtn();
  }

  $('serviceSelect').addEventListener('change', onServiceChange);
  $('customAmount').addEventListener('input', updateConsumeBtn);
  $('customAmount').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); $('consumeBtn').click(); }
  });

  /* 收银台的续卡按钮：次卡会员随时可续，用完时变红提醒 */
  function ensureRenewBtn(m) {
    if (!m) {
      var hidden = document.getElementById('renewBtn');
      if (hidden) hidden.style.display = 'none';
      return;
    }
    var btn = document.getElementById('renewBtn');
    if (!btn) {
      var consume = document.getElementById('consumeBtn');
      if (!consume || !consume.parentNode) return;
      btn = document.createElement('button');
      btn.id = 'renewBtn';
      btn.type = 'button';
      btn.className = 'btn btn-ghost';
      btn.style.marginLeft = '10px';
      btn.addEventListener('click', function () {
        if (currentMember && isSpecial(currentMember)) renewSpecialMember(currentMember);
      });
      consume.parentNode.insertBefore(btn, consume.nextSibling);
    }

    if (isSpecial(m)) {
      var left = memberLeft(m);
      btn.style.display = '';
      btn.textContent = left <= 0 ? '次数已用完 · 点此续卡' : '续卡';
      btn.style.color = left <= 0 ? '#d9534f' : '';
      btn.style.borderColor = left <= 0 ? '#d9534f' : '';
      btn.title = '给该会员续卡（加次数）';
    } else {
      btn.style.display = 'none';
    }
  }

  function updateConsumeBtn() {
    var btn = $('consumeBtn');
    var m = currentMember;
    var hasSvc = !!$('serviceSelect').value;
    var hasEmp = !!($('employeeSelect') && $('employeeSelect').value);

    ensureRenewBtn(m);
    renderCommPreview();

    if (!m || !hasSvc) {
      btn.disabled = true;
      btn.textContent = '确认扣费';
      return;
    }

    if (!hasEmp) {
      btn.disabled = true;
      btn.textContent = '请先选择服务员工';
      return;
    }

    if (isSpecial(m)) {
      var left = memberLeft(m);
      if (left <= 0) {
        btn.disabled = true;
        btn.textContent = '次数已耗尽';
        return;
      }
      btn.disabled = false;
      btn.textContent = '确认扣 1 次（剩 ' + left + ' 次）';
      return;
    }

    btn.disabled = false;
    btn.textContent = '确认扣费';
  }

  /* 特殊会员的次数提示 */
  function updatePkgInfo() {
    var m = currentMember;
    if (!isSpecial(m)) {
      $('pkgRow').style.display = 'none';
      return;
    }
    var left = memberLeft(m);
    $('pkgRow').style.display = '';
    if (left <= 0) {
      $('pkgInfo').textContent = pkgLabel(m) + ' · 次数已用完（共 ' + memberTotal(m) + ' 次）';
      $('pkgInfo').style.color = '#d9534f';
    } else {
      $('pkgInfo').textContent = pkgLabel(m) + ' · 剩余 ' + left + ' 次　本次消费扣 1 次';
      $('pkgInfo').style.color = '';
    }
    updateConsumeBtn();
  }

  /* 清空当前选中的会员：搜索新顾客时先清掉，避免扣错人的卡 */
  function clearSelection() {
    currentMember = null;
    if ($('mName')) $('mName').textContent = '-';
    if ($('mPhone')) $('mPhone').textContent = '';
    if ($('mBalance')) $('mBalance').textContent = '';
    if ($('mRecent')) $('mRecent').textContent = '—';
    if ($('pkgInfo')) $('pkgInfo').textContent = '';
    var noteEl = document.getElementById('mNotes');
    if (noteEl) { noteEl.textContent = ''; noteEl.style.display = 'none'; }
    if (typeof updateConsumeBtn === 'function') updateConsumeBtn();
  }

  /* ================= 查找会员 ================= */
  function doSearch() {
    var q = $('searchInput').value.trim();
    var box = $('searchResult');
    if (!q) { box.innerHTML = ''; return; }

    clearSelection();
    box.innerHTML = '<div class="result-empty">查询中...</div>';

    api('/api/members/search?q=' + encodeURIComponent(q))
      .then(renderSearch)
      .catch(function (e) {
        box.innerHTML = '<div class="result-empty">' + esc(e.message) + '</div>';
      });
  }

  function renderSearch(list) {
    var box = $('searchResult');
    list = list || [];
    if (!list.length) {
      box.innerHTML = '<div class="result-empty">没有找到会员（可用姓名、手机号、拼音首字母搜索）</div>';
      clearSelection();
      return;
    }
    box.innerHTML = '';
    list.forEach(function (m) {
      var right = isSpecial(m)
        ? (pkgLabel(m) + '　剩 ' + memberLeft(m) + ' 次')
        : (fen2yuan(m.balance) + ' 元');

      var div = document.createElement('div');
      div.className = 'result-item';
      div.innerHTML =
        '<div><div class="r-name">' + esc(m.name) + (isSpecial(m) ? specialBadge() : '') + '</div>' +
        '<div class="r-phone">' + esc(m.phone) + '</div></div>' +
        '<div class="r-balance">' + esc(right) + '</div>';
      div.addEventListener('click', function () { selectMember(m); });
      box.appendChild(div);
    });
  }

  function selectMember(m) {
    currentMember = m;

    $('mName').textContent = m.name || '-';
    $('mPhone').textContent = m.phone;

    var noteEl = document.getElementById('mNotes');
    if (!noteEl) {
      noteEl = document.createElement('div');
      noteEl.id = 'mNotes';
      noteEl.style.cssText = 'margin-top:8px;padding:5px 9px;border-radius:6px;background:#fff8e6;border:1px solid #ffe2b0;color:#a9691a;font-size:12px;line-height:1.5;';
      var host = $('mPhone').parentNode;
      if (host) host.appendChild(noteEl);
    }
    if (m.notes) { noteEl.textContent = '备注：' + m.notes; noteEl.style.display = ''; }
    else { noteEl.textContent = ''; noteEl.style.display = 'none'; }

    if (isSpecial(m)) {
      $('mBalanceLabel').textContent = '剩余次数';
      $('mBalance').textContent = '剩 ' + memberLeft(m) + ' 次（已用 ' + memberUsed(m) + ' / 共 ' + memberTotal(m) + '）';
    } else {
      $('mBalanceLabel').textContent = '当前余额';
      $('mBalance').textContent = fen2yuan(m.balance) + ' 元';
    }

    $('memberCard').style.display = '';
    $('consumeCard').style.display = '';
    $('searchResult').innerHTML = '';
    $('searchInput').value = '';

    $('customAmount').value = '';
    $('servicePrice').textContent = '0.00 元';
    renderServiceOptions();
    onServiceChange();
    loadRecentOrders(m);
  }

  /* ---------- 搜到会员后，直接把最近几条消费记录列出来 ---------- */
  function loadRecentOrders(m) {
    var box = $('mRecent');
    if (!box) return;
    box.innerHTML = '<span style="color:#9aa4b2;">加载中…</span>';

    api('/api/members/' + m.id + '/orders?limit=5').then(function (d) {
      if (!currentMember || Number(currentMember.id) !== Number(m.id)) return;  // 期间又换人了
      var list = (d && d.list) || [];
      if (!list.length) {
        box.innerHTML = '<span style="color:#9aa4b2;">还没有消费记录</span>';
        return;
      }

      box.innerHTML = list.map(function (o) {
        var isRecharge = o.record_type === 'recharge';
        var useTimes = Number(o.use_times || 0);
        var when = String(o.created_at || '').slice(5, 16);
        var detail;

        if (isRecharge) {
          detail = '<span style="color:#2d6cdf;">+' + fen2yuan(o.amount) + ' 元</span>' +
            (o.service_name ? '　' + esc(o.service_name) : '');
        } else if (useTimes > 0) {
          detail = '<span style="color:#d9534f;">扣 ' + useTimes + ' 次</span>' +
            '　剩 ' + Number(o.times_after || 0) + ' 次';
        } else {
          detail = '<span style="color:#d9534f;">−' + fen2yuan(o.amount) + ' 元</span>' +
            '　余 ' + fen2yuan(o.balance_after) + ' 元';
        }

        if (Number(o.status) === 1) {
          detail = '<span style="color:#9aa4b2;text-decoration:line-through;">' + detail + '（已撤销）</span>';
        }

        return '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;' +
          'border-bottom:1px dashed #eef1f6;padding:3px 0;">' +
          '<span style="color:#8b95a5;white-space:nowrap;">' + esc(when) + '　' + esc(o.service_name || (isRecharge ? '充值' : '')) + '</span>' +
          '<span style="white-space:nowrap;">' + detail + '</span>' +
        '</div>';
      }).join('');

      if (d.summary && d.summary.consumeCount > list.length) {
        box.innerHTML += '<div style="font-size:13px;color:#8b95a5;margin-top:4px;">共 ' +
          d.summary.consumeCount + ' 次消费 / ' + d.summary.rechargeCount + ' 次充值，点右上角看全部</div>';
      }
    }).catch(function (e) {
      box.innerHTML = '<span style="color:#d9534f;">记录加载失败：' + esc(e.message) + '</span>';
    });
  }

  $('memberHistoryBtn').addEventListener('click', function () {
    if (!currentMember) { toast('请先查找会员', 'error'); return; }
    showMemberOrders(currentMember);
  });

  $('searchBtn').addEventListener('click', doSearch);
  $('searchInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') doSearch();
  });

  /* 边输入边搜：输手机号前几位、姓名、拼音都能直接出候选 */
  var searchTimer = null;
  $('searchInput').addEventListener('input', function () {
    var v = $('searchInput').value.trim();
    clearTimeout(searchTimer);
    if (!v) {
      $('searchResult').innerHTML = '';
      clearSelection();
      return;
    }
    searchTimer = setTimeout(doSearch, 220);
  });

  /* ================= 扣费 ================= */
  $('consumeBtn').addEventListener('click', function () {
    if (!currentMember) return;

    var sel = $('serviceSelect');
    var code = sel.value;
    if (!code) return;

    if (!$('employeeSelect').value) {
      toast('请先选择服务员工（提成按所选的员工算）', 'error');
      try { $('employeeSelect').focus(); } catch (e) {}
      return;
    }

    /* ---------- 特殊会员：扣 1 次 ---------- */
    if (isSpecial(currentMember)) {
      var left = memberLeft(currentMember);
      if (left <= 0) {
        showModal('次数已耗尽',
          '会员 <b>' + esc(currentMember.name) + '</b> 的「' + esc(pkgLabel(currentMember)) + '」已经用完了（共 ' +
          memberTotal(currentMember) + ' 次）。<br><br>' +
          '要加次数：直接点扣次按钮右边的「续卡」按钮，充完马上就能继续划卡。',
          null, '知道了', true);
        return;
      }

      var opt = sel.selectedOptions[0];
      var svcName = opt ? (opt.dataset.name || '') : '';

      showModal('确认扣次数',
        '会员：<b>' + esc(currentMember.name) + '</b>　' + esc(currentMember.phone) + '<br>' +
        '套餐：<b>' + esc(pkgLabel(currentMember)) + '</b><br>' +
        '项目：<b>' + esc(svcName) + '</b><br>' +
        '本次扣除：<b>1 次</b><br>' +
        '扣后剩余：<b>' + (left - 1) + ' 次</b>' +
        staffLineHtml(currentConsumeAmount()),
        function () {
          api('/api/orders', {
            method: 'POST',
            body: JSON.stringify({
              memberId: currentMember.id,
              serviceCode: code,
              employeeId: Number($('employeeSelect').value) || 0,
              helperId: Number($('helperSelect').value) || 0
            })
          }).then(function (data) {
            toast('扣次成功，剩余 ' + data.timesAfter + ' 次', 'success');

            currentMember.used_times = memberUsed(currentMember) + 1;
            $('mBalance').textContent = '剩 ' + memberLeft(currentMember) + ' 次（已用 ' + memberUsed(currentMember) + ' / 共 ' + memberTotal(currentMember) + '）';
            updatePkgInfo();
            loadRecentOrders(currentMember);
            if (typeof loadSummary === 'function') loadSummary();
          }).catch(function (e) {
            toast(e.message, 'error');
          });
        }, '确认扣 1 次');
      return;
    }

    /* ---------- 普通会员：扣余额 ---------- */
    var amount;
    var svcName2;
    var payload;

    if (code === CUSTOM_CODE) {
      var raw = $('customAmount').value.trim();
      if (raw === '') { toast('请输入自定义金额', 'error'); $('customAmount').focus(); return; }

      var yuan = Number(raw);
      if (!isFinite(yuan)) { toast('请输入正确的金额', 'error'); $('customAmount').focus(); return; }

      amount = Math.round(yuan * 100);
      if (amount <= 0) { toast('自定义金额必须大于 0', 'error'); $('customAmount').focus(); return; }
      if (amount > MAX_CUSTOM_CENTS) {
        toast('单笔自定义金额不能超过 ' + (MAX_CUSTOM_CENTS / 100) + ' 元', 'error');
        $('customAmount').focus();
        return;
      }

      svcName2 = CUSTOM_NAME;
      payload = { memberId: currentMember.id, serviceCode: CUSTOM_CODE, amount: amount / 100 };
    } else {
      var opt2 = sel.selectedOptions[0];
      amount = Number(opt2.dataset.price || 0);
      svcName2 = opt2.dataset.name || '';
      payload = { memberId: currentMember.id, serviceCode: code };
    }

    payload.employeeId = Number($('employeeSelect').value) || 0;
    payload.helperId = Number($('helperSelect').value) || 0;

    if (currentMember.balance < amount) {
      showModal('余额不足',
        '会员当前余额：<b>' + fen2yuan(currentMember.balance) + ' 元</b><br>' +
        '本项目需要：<b>' + fen2yuan(amount) + ' 元</b><br>' +
        '余额不足，本次不能扣费，请先充值。',
        null, '知道了', true);
      return;
    }

    showModal('确认扣费',
      '会员：<b>' + esc(currentMember.name) + '</b>　' + esc(currentMember.phone) + '<br>' +
      '项目：<b>' + esc(svcName2) + '</b><br>' +
      '金额：<b>' + fen2yuan(amount) + ' 元</b><br>' +
      '扣费后余额：<b>' + fen2yuan(currentMember.balance - amount) + ' 元</b>' +
      staffLineHtml(amount),
      function () {
        api('/api/orders', {
          method: 'POST',
          body: JSON.stringify(payload)
        }).then(function (data) {
          toast('扣费成功，剩余 ' + fen2yuan(data.balanceAfter) + ' 元', 'success');
          currentMember.balance = data.balanceAfter;
          $('mBalance').textContent = fen2yuan(data.balanceAfter) + ' 元';
          $('customAmount').value = '';
          $('serviceSelect').value = '';
          onServiceChange();
          loadRecentOrders(currentMember);
          if (typeof loadSummary === 'function') loadSummary();
        }).catch(function (e) {
          if (String(e.message).indexOf('余额') >= 0) {
            showModal('余额不足', esc(e.message), null, '知道了', true);
          } else {
            toast(e.message, 'error');
          }
        });
      }, '确认扣费');
  });

  /* ================= 新增会员 ================= */
  $('addMemberBtn').addEventListener('click', function () {
    var name = $('addName').value.trim();
    var phone = $('addPhone').value.trim();
    var yuanStr = $('addBalance').value.trim();

    if (!name) { toast('请输入姓名', 'error'); return; }
    if (!/^\d{11}$/.test(phone)) { toast('请输入 11 位手机号', 'error'); return; }

    var yuan = yuanStr === '' ? 0 : Number(yuanStr);
    if (isNaN(yuan) || yuan < 0) { toast('余额格式不正确', 'error'); return; }

    /* 第一问：是否特殊会员 */
    showModal('是否为特殊会员？',
      '姓名：<b>' + esc(name) + '</b><br>' +
      '手机号：<b>' + esc(phone) + '</b>' +
      '<div class="tip" style="margin-top:12px;">' +
        '特殊会员 = 套餐次卡：<br>' +
        '· 理发套餐：100 元 6 次，只能做「洗剪吹 25 元」<br>' +
        '· 洗发套餐：100 元 10 次，只能做「洗吹 15 元」<br>' +
        '· 余额固定为 0，不显示余额，按次扣减' +
      '</div>' +
      '<button class="btn btn-primary btn-block" id="goSpecialBtn" style="margin-top:16px;">是，特殊会员（去选套餐）</button>' +
      '<div class="tip" style="margin-top:8px;">点下面的「否，普通会员」= 按余额扣费的普通会员</div>',
      function () {
        createNormalMember(name, phone, Math.round(yuan * 100));
      }, '否，普通会员');

    setTimeout(function () {
      var b = document.getElementById('goSpecialBtn');
      if (b) {
        b.addEventListener('click', function () {
          closeModal();
          askSpecialPackage(name, phone);
        });
      }
    }, 20);
  });

  function createNormalMember(name, phone, balanceFen) {
    api('/api/members', {
      method: 'POST',
      body: JSON.stringify({ name: name, phone: phone, balance: balanceFen, notes: addFormNotes(), memberType: 'normal', payMethod: addPayMethodValue() })
    }).then(function () {
      toast('普通会员添加成功', 'success');
      $('addName').value = '';
      if ($('addNotes')) $('addNotes').value = '';
      $('addPhone').value = '';
      $('addBalance').value = '';
      loadMembers(1);
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  /* 第二问：特殊会员套餐 */
  function askSpecialPackage(name, phone) {
    showModal('特殊会员 · 选择套餐',
      '<div class="form-item">' +
        '<label>套餐</label>' +
        '<select id="pkgType" class="input">' +
          '<option value="haircut">理发套餐（100 元 = 6 次，只能做「洗剪吹 25 元」）</option>' +
          '<option value="wash">洗发套餐（100 元 = 10 次，只能做「洗吹 15 元」）</option>' +
        '</select>' +
      '</div>' +
      '<div class="form-item">' +
        '<label>套餐金额（元，必须是 50 的倍数）</label>' +
        '<input id="pkgAmount" class="input" type="number" min="50" step="50" inputmode="numeric" placeholder="例如 100">' +
      '</div>' +
      '<div class="tip" id="pkgTimesTip">共 0 次</div>' +
      '<div class="form-item" style="margin-top:12px;">' +
        '<label>已使用次数（老会员转过来时填，会算进历史消耗业绩）</label>' +
        '<input id="pkgUsed" class="input" type="number" min="0" step="1" inputmode="numeric" value="0">' +
      '</div>' +
      '<div class="tip" id="pkgLeftTip">剩余次数 = 总次数 − 已使用次数</div>',
      function () {
        return submitSpecialMember(name, phone);
      }, '保存会员');

    setTimeout(function () {
      var typeEl = document.getElementById('pkgType');
      var amtEl = document.getElementById('pkgAmount');
      var usedEl = document.getElementById('pkgUsed');

      function refresh() {
        var code = typeEl ? typeEl.value : 'haircut';
        var yuan = Number(amtEl && amtEl.value);
        var total = totalTimesOf(code, yuan);
        var used = Number(usedEl && usedEl.value) || 0;
        var tipEl = document.getElementById('pkgTimesTip');
        var leftEl = document.getElementById('pkgLeftTip');

        if (tipEl) {
          tipEl.textContent = (yuan > 0 && yuan % 50 === 0 && total > 0)
            ? ('共 ' + total + ' 次' + (used > 0 ? ('，已用 ' + used + ' 次，剩余 ' + Math.max(0, total - used) + ' 次') : ''))
            : '共 0 次（金额必须是 50 的倍数）';
        }
        if (leftEl) {
          leftEl.textContent = '剩余次数 = 总次数 − 已使用次数 = ' + Math.max(0, total - used) + ' 次';
        }
      }

      if (typeEl) typeEl.addEventListener('change', refresh);
      if (amtEl) amtEl.addEventListener('input', refresh);
      if (usedEl) usedEl.addEventListener('input', refresh);
      refresh();
      if (amtEl) { try { amtEl.focus(); } catch (e) {} }
    }, 20);
  }

  function submitSpecialMember(name, phone) {
    var typeEl = document.getElementById('pkgType');
    var amtEl = document.getElementById('pkgAmount');
    var usedEl = document.getElementById('pkgUsed');

    var pkgCode = typeEl ? typeEl.value : 'haircut';
    var rawAmt = amtEl ? String(amtEl.value).trim() : '';

    if (rawAmt === '') { toast('请输入套餐金额', 'error'); return false; }
    var yuan = Number(rawAmt);
    if (!isFinite(yuan) || yuan <= 0) { toast('请输入正确的金额', 'error'); return false; }
    if (yuan < 50) { toast('套餐金额不能少于 50 元', 'error'); return false; }
    if (Math.round(yuan) !== yuan || yuan % 50 !== 0) { toast('金额必须是 50 的倍数', 'error'); return false; }

    var total = totalTimesOf(pkgCode, yuan);
    if (total < 1) { toast('金额必须是 50 的倍数', 'error'); return false; }

    var rawUsed = usedEl ? String(usedEl.value).trim() : '0';
    var used = rawUsed === '' ? 0 : Number(rawUsed);
    if (!isFinite(used) || Math.round(used) !== used || used < 0) {
      toast('已使用次数必须是不小于 0 的整数', 'error'); return false;
    }
    if (used > total) { toast('已使用次数不能超过总次数（' + total + ' 次）', 'error'); return false; }

    api('/api/members', {
      method: 'POST',
      body: JSON.stringify({
        name: name,
        phone: phone,
        notes: addFormNotes(),
        memberType: 'special',
        packageType: pkgCode,
        packageAmount: yuan,
        usedTimes: used,
        payMethod: addPayMethodValue(),
        sellerId: Number(($('addSeller') || {}).value) || 0
      })
    }).then(function (d) {
      var extra = d && d.sellerCommission
        ? '（' + d.sellerName + ' 售卡提成 ' + fen2yuan(d.sellerCommission) + ' 元）'
        : '';
      toast('特殊会员创建成功：共 ' + total + ' 次，剩余 ' + (total - used) + ' 次' + extra, 'success');
      $('addName').value = '';
      $('addPhone').value = '';
      $('addBalance').value = '';
      loadMembers(1);
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  /* ================= 批量导入 ================= */
  $('importBtn').addEventListener('click', function () {
    var text = $('importText').value.trim();
    var mode = $('importMode').value;
    if (!text) { toast('请粘贴会员数据', 'error'); return; }

    $('importBtn').disabled = true;

    api('/api/members/import', {
      method: 'POST',
      body: JSON.stringify({ text: text, mode: mode })
    }).then(function (r) {
      var html = '<div class="ok">共 ' + r.total + ' 条 ｜ 新增 ' + r.inserted +
                 ' ｜ 更新 ' + r.updated + ' ｜ 跳过 ' + r.skipped + ' ｜ 失败 ' + r.failed + '</div>';
      if (r.errors && r.errors.length) {
        html += '<div class="err">失败详情：<br>' + r.errors.map(esc).join('<br>') + '</div>';
      }
      $('importResult').innerHTML = html;
      toast('导入完成', 'success');
      loadMembers(1);
    }).catch(function (e) {
      toast(e.message, 'error');
    }).then(function () {
      $('importBtn').disabled = false;
    });
  });

  /* ================= 会员列表 ================= */
  function loadMembers(page) {
    memberPage = page || memberPage;
    loadMemberStats();
    ensureMemberHistoryHeader();
    var q = $('memberSearch').value.trim();
    var url = '/api/members?page=' + memberPage + '&pageSize=20' + (q ? '&q=' + encodeURIComponent(q) : '');

    api(url).then(function (d) {
      renderMembers(d.list || []);
      memberPages = d.pages || 1;
      $('memberPageInfo').textContent = '第 ' + d.page + ' / ' + d.pages + ' 页（共 ' + d.total + ' 人）';
      $('memberPrevPage').disabled = d.page <= 1;
      $('memberNextPage').disabled = d.page >= d.pages;
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  function pkgCellHtml(m) {
    if (!isSpecial(m)) return '<td class="num">—</td>';

    var total = memberTotal(m);
    var used = memberUsed(m);
    var left = Math.max(0, total - used);
    var text = pkgLabel(m) + ' · 剩 ' + left + ' 次';
    var color = left <= 0 ? '#d9534f' : '';

    return '<td>' +
      '<span' + (color ? ' style="color:' + color + ';"' : '') + '>' + esc(text) + '</span>' +
      '<div style="font-size:12px;color:#8b95a5;">已用 ' + used + ' / 共 ' + total + ' 次</div>' +
      specialBadge() +
    '</td>';
  }

  function renderMembers(list) {
    var tb = $('memberTbody');
    if (!list.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="9">暂无会员</td></tr>';
      return;
    }
    tb.innerHTML = '';
    list.forEach(function (m) {
      var special = isSpecial(m);
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + esc(m.name) +
          (m.notes ? '<div style="font-size:13px;color:#b26a00;margin-top:3px;max-width:170px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + esc(m.notes) + '">' + esc(m.notes) + '</div>' : '') +
        '</td>' +
        '<td>' + esc(m.phone) + '</td>' +
        '<td class="num">' + (special ? '—' : (fen2yuan(m.balance) + ' 元')) + '</td>' +
        pkgCellHtml(m) +
        '<td>' + esc(m.created_at || '') + '</td>' +
        '<td><button class="btn btn-ghost btn-sm js-recharge">' + (special ? '续卡' : '充值') + '</button></td>' +
        '<td><button class="btn btn-ghost btn-sm js-history">记录</button></td>' +
        '<td><button class="btn btn-ghost btn-sm js-edit">编辑</button></td>' +
        '<td><button class="btn btn-ghost btn-sm js-del">删除</button></td>';
      tr.querySelector('.js-recharge').addEventListener('click', function () { rechargeMember(m); });
      tr.querySelector('.js-history').addEventListener('click', function () { showMemberOrders(m); });
      tr.querySelector('.js-edit').addEventListener('click', function () { editMember(m); });
      tr.querySelector('.js-del').addEventListener('click', function () { deleteMember(m); });
      tb.appendChild(tr);
    });
  }

  function rechargeMember(m) {
    if (isSpecial(m)) { renewSpecialMember(m); return; }

    showModal('会员充值',
      '会员：<b>' + esc(m.name) + '</b>（' + esc(m.phone) + '）<br>' +
      '当前余额：<b>' + fen2yuan(m.balance) + ' 元</b>' +
      '<div class="form-item" style="margin-top:16px;">' +
        '<label>充值金额（元）</label>' +
        '<input id="rechargeAmount" class="input" type="number" min="0.01" step="0.01" placeholder="例如 200">' +
      '</div>' +
      payPickerHtml(),
      function () {
        var el = document.getElementById('rechargeAmount');
        var yuan = Number(el && el.value);
        if (!yuan || yuan <= 0) { toast('请输入正确的充值金额', 'error'); return false; }

        api('/api/members/' + m.id + '/recharge', {
          method: 'POST',
          body: JSON.stringify({ amount: Math.round(yuan * 100), payMethod: modalPayMethod() })
        }).then(function (r) {
          toast('充值成功，当前余额 ' + fen2yuan(r.balanceAfter) + ' 元', 'success');

          if (currentMember && Number(currentMember.id) === Number(m.id)) {
            currentMember.balance = r.balanceAfter;
            $('mBalance').textContent = fen2yuan(r.balanceAfter) + ' 元';
          }
          loadMembers(memberPage);
        }).catch(function (e) {
          toast(e.message, 'error');
        });
      }, '确认充值');

    setTimeout(function () {
      var el = document.getElementById('rechargeAmount');
      bindModalPayPicker();
      if (el) { try { el.focus(); } catch (e) {} }
    }, 60);
  }

  /* 表头补一列「记录」：表头在 index.html 里是写死的，不补会跟内容错位 */
  function ensureMemberHistoryHeader() {
    var tb = document.getElementById('memberTbody');
    if (!tb || !tb.parentNode) return;

    var table = tb.parentNode.tagName === 'TABLE'
      ? tb.parentNode
      : (tb.closest ? tb.closest('table') : null);
    if (!table) return;

    var headRow = table.querySelector ? table.querySelector('thead tr') : null;
    if (!headRow && table.rows && table.rows.length) headRow = table.rows[0];
    if (!headRow || !headRow.children) return;

    var cells = headRow.children;
    var i;
    for (i = 0; i < cells.length; i++) {
      if (String(cells[i].textContent).trim() === '记录') return;   // 已经补过
    }

    var editIdx = -1;
    for (i = 0; i < cells.length; i++) {
      if (String(cells[i].textContent).trim() === '编辑') { editIdx = i; break; }
    }
    if (editIdx < 0) return;

    var th = document.createElement('th');
    th.textContent = '记录';
    headRow.insertBefore(th, cells[editIdx]);
  }

  /* ---------- 会员统计卡片 + 导出（动态插入，不改 index.html） ---------- */
  function setText(id, text) {
    var el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function statCard(label, valueId, subId) {
    return '<div style="flex:1 1 150px;min-width:140px;padding:10px 14px;border:1px solid #e6e9ef;' +
             'border-radius:10px;background:#fff;">' +
             '<div style="font-size:12px;color:#8b95a5;">' + label + '</div>' +
             '<div id="' + valueId + '" style="font-size:20px;font-weight:600;margin-top:2px;">—</div>' +
             '<div id="' + subId + '" style="font-size:11px;color:#a5adba;margin-top:2px;">&nbsp;</div>' +
           '</div>';
  }

  /* ---------- 经营查询（按日期看办卡 / 充值 / 消费） ---------- */
  function memberReportHtml() {
    return '' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">' +
        '<div style="font-weight:600;font-size:14px;margin-right:4px;">经营查询</div>' +
        '<input id="repFrom" type="date" style="padding:6px 8px;border:1px solid #dfe3ea;border-radius:6px;font-family:inherit;">' +
        '<span style="color:#8b95a5;">至</span>' +
        '<input id="repTo" type="date" style="padding:6px 8px;border:1px solid #dfe3ea;border-radius:6px;font-family:inherit;">' +
        '<button class="btn btn-primary btn-sm" id="repQuery">查询</button>' +
        '<button class="btn btn-ghost btn-sm" data-rep="today">今天</button>' +
        '<button class="btn btn-ghost btn-sm" data-rep="yesterday">昨天</button>' +
        '<button class="btn btn-ghost btn-sm" data-rep="7">近 7 天</button>' +
        '<button class="btn btn-ghost btn-sm" data-rep="month">本月</button>' +
      '</div>' +
      '<div id="repResult" style="margin-top:12px;font-size:13px;color:#8b95a5;">查询中…</div>';
  }

  function repDateStr(d) {
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function bindMemberReport() {
    var fromEl = document.getElementById('repFrom');
    var toEl = document.getElementById('repTo');
    if (!fromEl || !toEl) return;

    var today = repDateStr(new Date());
    fromEl.value = today;
    toEl.value = today;

    document.getElementById('repQuery').addEventListener('click', function () {
      loadMemberReport(fromEl.value, toEl.value);
    });

    Array.prototype.forEach.call(document.querySelectorAll('#memberReport [data-rep]'), function (b) {
      b.addEventListener('click', function () {
        var kind = b.getAttribute('data-rep');
        var now = new Date();
        var from, to;

        if (kind === 'today') {
          from = to = repDateStr(now);
        } else if (kind === 'yesterday') {
          now.setDate(now.getDate() - 1);
          from = to = repDateStr(now);
        } else if (kind === '7') {
          to = repDateStr(now);
          now.setDate(now.getDate() - 6);
          from = repDateStr(now);
        } else {
          to = repDateStr(now);
          from = repDateStr(new Date(now.getFullYear(), now.getMonth(), 1));
        }

        fromEl.value = from;
        toEl.value = to;
        loadMemberReport(from, to);
      });
    });

    loadMemberReport(today, today);
  }

  function loadMemberReport(from, to) {
    var qs = [];
    if (from) qs.push('from=' + encodeURIComponent(from));
    if (to) qs.push('to=' + encodeURIComponent(to));

    var box = document.getElementById('repResult');
    if (box) box.innerHTML = '<span style="color:#8b95a5;font-size:13px;">查询中…</span>';

    api('/api/members/report' + (qs.length ? '?' + qs.join('&') : '')).then(function (d) {
      renderMemberReport(d);
    }).catch(function (e) {
      if (box) box.innerHTML = '<span style="color:#d9534f;font-size:13px;">' + esc(e.message) + '</span>';
    });
  }

  function renderMemberReport(d) {
    var box = document.getElementById('repResult');
    if (!box) return;

    function stat(label, main, sub, color) {
      return '<div style="flex:1 1 150px;min-width:140px;border:1px solid #eef1f5;border-radius:8px;padding:8px 12px;">' +
        '<div style="font-size:12px;color:#8b95a5;">' + label + '</div>' +
        '<div style="font-size:18px;font-weight:600;color:' + (color || '#222') + ';margin-top:2px;">' + main + '</div>' +
        '<div style="font-size:11px;color:#a5adba;margin-top:2px;">' + sub + '</div>' +
      '</div>';
    }

    var html =
      '<div style="display:flex;gap:10px;flex-wrap:wrap;">' +
        stat('办卡', d.newMemberCount + ' 人',
             '次卡 ' + d.newSpecialCount + ' · 储值 ' + d.newNormalCount, '#2d6cdf') +
        stat('充值', fen2yuan(d.rechargeAmount) + ' 元', d.rechargeCount + ' 笔', '#2d6cdf') +
        stat('消费', fen2yuan(d.consumeAmount) + ' 元',
             d.consumeCount + ' 笔' + (d.consumeTimes > 0 ? ' · 扣次 ' + d.consumeTimes + ' 次' : ''), '#d9534f') +
      '</div>';

    if (d.newMembers && d.newMembers.length) {
      html +=
        '<div style="margin-top:12px;font-size:13px;font-weight:600;">办卡名单</div>' +
        '<div style="max-height:200px;overflow:auto;border:1px solid #eef1f5;border-radius:8px;margin-top:6px;">' +
          '<table style="width:100%;border-collapse:collapse;font-size:12.5px;">' +
            '<thead><tr style="background:#fafbfc;">' +
              '<th style="text-align:left;padding:7px 8px;">时间</th>' +
              '<th style="text-align:left;padding:7px 8px;">姓名</th>' +
              '<th style="text-align:left;padding:7px 8px;">手机号</th>' +
              '<th style="text-align:left;padding:7px 8px;">类型</th>' +
            '</tr></thead><tbody>' +
            d.newMembers.map(function (m) {
              var sp = String(m.member_type) === 'special';
              var pkg = sp
                ? (m.package_type === 'wash' ? '洗发次卡' : '理发次卡')
                : '储值卡';
              return '<tr>' +
                '<td style="padding:7px 8px;color:#666;white-space:nowrap;">' + esc(m.created_at) + '</td>' +
                '<td style="padding:7px 8px;">' + esc(m.name) + '</td>' +
                '<td style="padding:7px 8px;color:#666;">' + esc(m.phone) + '</td>' +
                '<td style="padding:7px 8px;color:' + (sp ? '#2d6cdf' : '#2e9e5b') + ';">' + pkg + '</td>' +
              '</tr>';
            }).join('') +
          '</tbody></table>' +
        '</div>';
    } else {
      html += '<div style="margin-top:10px;font-size:13px;color:#8b95a5;">这段时间没有新办卡</div>';
    }

    html += '<div style="margin-top:8px;font-size:11px;color:#a5adba;">统计区间：' + esc(d.from) + ' ~ ' + esc(d.to) + '</div>';

    box.innerHTML = html;
  }

  /* ---------- 会员备注 ---------- */
  function addFormNotes() {
    var el = document.getElementById('addNotes');
    return el ? el.value.trim() : '';
  }

  function ensureAddNotesField() {
    if (document.getElementById('addNotes')) return;
    var anchor = document.getElementById('addPhone');
    if (!anchor) return;
    var item = anchor.parentNode;
    if (!item || !item.parentNode) return;

    var box = document.createElement('div');
    box.className = item.className || 'form-item';
    box.style.marginTop = '10px';
    box.innerHTML = '<label>备注（选填）</label>' +
      '<input id="addNotes" class="input" type="text" maxlength="200" placeholder="例如：头皮敏感，不用薄荷味洗发水">';
    item.parentNode.insertBefore(box, item.nextSibling);
  }

  function ensureMemberStatsBar() {
    if (document.getElementById('memberStatsBar')) return;

    var panel = document.getElementById('panel-members');
    if (!panel && $('memberSearch')) {
      var el = $('memberSearch');
      panel = el.closest ? el.closest('.tab-panel') : null;
    }
    if (!panel) return;

    var bar = document.createElement('div');
    bar.id = 'memberStatsBar';
    bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;align-items:stretch;margin-bottom:14px;';
    bar.innerHTML =
      statCard('会员总数', 'statTotal', 'statTotalSub') +
      statCard('储值会员', 'statNormal', 'statNormalSub') +
      statCard('次卡会员', 'statSpecial', 'statSpecialSub') +
      statCard('本月新增', 'statMonth', 'statMonthSub') +
      '<div style="display:flex;flex-direction:column;justify-content:center;gap:8px;flex:0 0 auto;">' +
        '<button class="btn btn-primary btn-sm" id="exportMembersBtn">导出会员</button>' +
        '<button class="btn btn-ghost btn-sm" id="exportOrdersBtn">导出流水</button>' +
      '</div>';

    panel.insertBefore(bar, panel.firstChild);

    /* 经营查询卡片：日期区间内看办卡 / 充值 / 消费 */
    var report = document.createElement('div');
    report.id = 'memberReport';
    report.style.cssText = 'border:1px solid #e6e9ef;border-radius:10px;background:#fff;padding:12px 14px;margin-bottom:14px;';
    report.innerHTML = memberReportHtml();
    panel.insertBefore(report, bar.nextSibling);

    bindMemberReport();

    document.getElementById('exportMembersBtn').addEventListener('click', function () {
      downloadCsv('/api/members/export/members', '会员备份_' + dateTag() + '.csv');
    });
    document.getElementById('exportOrdersBtn').addEventListener('click', function () {
      downloadCsv('/api/members/export/orders', '流水备份_' + dateTag() + '.csv');
    });
  }

  function dateTag() {
    var d = new Date();
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }

  function downloadCsv(path, filename) {
    var token = localStorage.getItem('token');
    if (!token) { location.href = 'login.html'; return; }

    fetch(path, { headers: { Authorization: 'Bearer ' + token } })
      .then(function (res) {
        if (res.status === 401) {
          localStorage.removeItem('token');
          localStorage.removeItem('user');
          location.href = 'login.html';
          throw new Error('登录已过期');
        }
        if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
        return res.text();
      })
      .then(function (text) {
        var blob = new Blob([text], { type: 'text/csv;charset=utf-8;' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        toast('已导出：' + filename, 'success');
      })
      .catch(function (e) { toast(e.message, 'error'); });
  }

  function loadMemberStats() {
    ensureMemberStatsBar();
    api('/api/members/stats').then(function (d) {
      setText('statTotal', d.total + ' 人');
      setText('statTotalSub', '储值 ' + d.normalCount + ' / 次卡 ' + d.specialCount);
      setText('statNormal', d.normalCount + ' 人');
      setText('statNormalSub', '余额合计 ' + fen2yuan(d.normalBalance) + ' 元');
      setText('statSpecial', d.specialCount + ' 人');
      setText('statSpecialSub', '剩余 ' + d.specialLeftTimes + ' 次');
      setText('statMonth', d.monthNew + ' 人');
      setText('statMonthSub', '本月办卡');
    }).catch(function () {});
  }

  /* ---------- 会员消费记录 ---------- */
  function showMemberOrders(m) {
    showModal('查询中…', '<div class="tip">正在加载「' + esc(m.name) + '」的记录…</div>', null, '关闭', true);

    api('/api/members/' + m.id + '/orders').then(function (d) {
      var list = d.list || [];
      var s = d.summary || {};
      var special = isSpecial(m);

      var head =
        '<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:6px;">' +
          '<div><b>' + esc(m.name) + '</b>　' + esc(m.phone) +
           (m.notes ? '<div style="font-size:12px;color:#b26a00;margin-top:2px;">备注：' + esc(m.notes) + '</div>' : '') + '</div>' +
          '<div>' + (special
            ? ('<b>' + esc(pkgLabel(m)) + '</b>　剩 <b>' + memberLeft(m) + '</b> 次（已用 ' + memberUsed(m) + ' / 共 ' + memberTotal(m) + '）')
            : ('余额 <b>' + fen2yuan(m.balance) + '</b> 元')) + '</div>' +
        '</div>';

      var sum =
        '<div style="margin:10px 0;padding:10px 12px;background:#f6f8fb;border-radius:8px;font-size:13px;line-height:1.9;">' +
          '消费 <b>' + (s.consumeCount || 0) + '</b> 笔' +
          ((s.consumeTimes || 0) > 0 ? ('（扣次 <b>' + s.consumeTimes + '</b> 次）') : '') +
          ((s.consumeAmount || 0) > 0 ? ('，扣款 <b>' + fen2yuan(s.consumeAmount) + '</b> 元') : '') +
          '<br>充值 <b>' + (s.rechargeCount || 0) + '</b> 笔，合计 <b>' + fen2yuan(s.rechargeAmount) + '</b> 元' +
          (s.firstAt ? ('<br><span style="color:#888;">从 ' + esc(s.firstAt) + ' 到 ' + esc(s.lastAt) + '</span>') : '') +
        '</div>';

      if (!list.length) {
        showModal('消费记录 · ' + m.name,
          head + sum + '<div class="tip" style="text-align:center;padding:16px 0;">该会员还没有任何流水记录</div>',
          null, '关闭', true);
        return;
      }

      var rows = list.map(function (o) {
        var isRecharge = o.record_type === 'recharge';
        var useTimes = Number(o.use_times || 0);
        var hasTimesAfter = (o.times_after !== null && o.times_after !== undefined && o.times_after !== '');

        var typeText = isRecharge ? '充值' : '消费';
        var typeColor = isRecharge ? '#2d6cdf' : '#d9534f';
        var amtText, restText;

        if (useTimes > 0) {
          amtText = '扣 ' + useTimes + ' 次';
          restText = '剩 ' + Number(o.times_after || 0) + ' 次';
        } else if (isRecharge && hasTimesAfter) {
          amtText = '+' + fen2yuan(o.amount) + ' 元';
          restText = '剩 ' + Number(o.times_after || 0) + ' 次';
        } else if (isRecharge) {
          amtText = '+' + fen2yuan(o.amount) + ' 元';
          restText = '余额 ' + fen2yuan(o.balance_after) + ' 元';
        } else {
          amtText = '−' + fen2yuan(o.amount) + ' 元';
          restText = '余额 ' + fen2yuan(o.balance_after) + ' 元';
        }

        return '<tr>' +
          '<td style="white-space:nowrap;">' + esc(o.created_at) + '</td>' +
          '<td>' + esc(o.service_name || '') + '</td>' +
          '<td style="color:' + typeColor + ';white-space:nowrap;">' + typeText + '</td>' +
          '<td style="text-align:right;white-space:nowrap;color:' + typeColor + ';">' + esc(amtText) + '</td>' +
          '<td style="text-align:right;white-space:nowrap;color:#666;">' + esc(restText) + '</td>' +
          '<td style="white-space:nowrap;color:#888;">' + esc(o.employee_name || '') + '</td>' +
        '</tr>';
      }).join('');

      var table =
        '<div style="max-height:46vh;overflow:auto;border:1px solid #e6e9ef;border-radius:8px;margin-top:4px;">' +
          '<table style="width:100%;border-collapse:collapse;font-size:12.5px;">' +
            '<thead><tr style="position:sticky;top:0;background:#fafbfc;">' +
              '<th style="text-align:left;padding:8px;border-bottom:1px solid #e6e9ef;">时间</th>' +
              '<th style="text-align:left;padding:8px;border-bottom:1px solid #e6e9ef;">项目</th>' +
              '<th style="text-align:left;padding:8px;border-bottom:1px solid #e6e9ef;">类型</th>' +
              '<th style="text-align:right;padding:8px;border-bottom:1px solid #e6e9ef;">金额</th>' +
              '<th style="text-align:right;padding:8px;border-bottom:1px solid #e6e9ef;">余额/次数</th>' +
              '<th style="text-align:left;padding:8px;border-bottom:1px solid #e6e9ef;">员工</th>' +
            '</tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
          '</table>' +
        '</div>' +
        (list.length >= 200 ? '<div class="tip" style="margin-top:6px;">仅显示最近 200 条</div>' : '');

      showModal('消费记录 · ' + m.name, head + sum + table, null, '关闭', true);
    }).catch(function (e) {
      showModal('加载失败', esc(e.message), null, '关闭', true);
    });
  }

  /* ---------- 次卡续卡（按套餐规则加次数） ---------- */
  function renewSpecialMember(m) {
    var pkg = pkgOf(m.package_type);
    var ruleText = pkg ? ('100 元 = ' + pkg.timesPer100 + ' 次') : '';
    var used = memberUsed(m);
    var total = memberTotal(m);

    showModal('续卡（加次数）',
      '会员：<b>' + esc(m.name) + '</b>（' + esc(m.phone) + '）<br>' +
      '套餐：<b>' + esc(pkgLabel(m)) + '</b>' +
        (ruleText ? '　<span style="color:#888;font-size:12px;">' + ruleText + '</span>' : '') + '<br>' +
      '当前剩余 <b>' + memberLeft(m) + '</b> 次（共 ' + total + ' 次，已用 ' + used + ' 次）' +
      '<div class="form-item" style="margin-top:16px;">' +
        '<label>续卡金额（元，必须是 50 的倍数）</label>' +
        '<input id="renewAmount" class="input" type="number" min="50" step="50" inputmode="numeric" placeholder="例如 100">' +
      '</div>' +
      '<div class="tip" id="renewTip">共 0 次（金额必须是 50 的倍数）</div>' +
      payPickerHtml() +
      sellerSelectHtml(),
      function () {
        var el = document.getElementById('renewAmount');
        var raw = el ? String(el.value).trim() : '';
        if (raw === '') { toast('请输入续卡金额', 'error'); return false; }

        var yuan = Number(raw);
        if (!isFinite(yuan) || yuan <= 0) { toast('请输入正确的金额', 'error'); return false; }
        if (yuan < 50) { toast('续卡金额不能少于 50 元', 'error'); return false; }
        if (Math.round(yuan) !== yuan || yuan % 50 !== 0) { toast('金额必须是 50 的倍数', 'error'); return false; }

        api('/api/members/' + m.id + '/recharge', {
          method: 'POST',
          body: JSON.stringify({ packageAmount: yuan, payMethod: modalPayMethod(), sellerId: modalSellerId() })
        }).then(function (r) {
          toast('续卡成功，增加 ' + r.addTimes + ' 次，剩余 ' + r.leftTimes + ' 次' +
            (r.sellerCommission ? '（' + r.sellerName + ' 售卡提成 ' + fen2yuan(r.sellerCommission) + ' 元）' : ''), 'success');

          if (currentMember && Number(currentMember.id) === Number(m.id)) {
            currentMember.total_times = r.totalTimes;
            currentMember.used_times = r.usedTimes;
            $('mBalance').textContent = '剩 ' + memberLeft(currentMember) + ' 次（已用 ' + memberUsed(currentMember) + ' / 共 ' + memberTotal(currentMember) + '）';
            updatePkgInfo();
          }
          loadMembers(memberPage);
        }).catch(function (e) {
          toast(e.message, 'error');
        });
      }, '确认续卡');

    setTimeout(function () {
      var el = document.getElementById('renewAmount');
      var tipEl = document.getElementById('renewTip');
      bindModalPayPicker();
      if (!el) return;

      function refresh() {
        var yuan = Number(el.value);
        var ok = isFinite(yuan) && yuan > 0 && Math.round(yuan) === yuan && yuan % 50 === 0;
        if (!tipEl) return;
        if (!ok) { tipEl.textContent = '共 0 次（金额必须是 50 的倍数）'; return; }
        var add = totalTimesOf(m.package_type, yuan);
        tipEl.textContent = '本次增加 ' + add + ' 次，续后共 ' + (total + add) + ' 次（已用 ' + used + '，剩 ' +
          Math.max(0, total + add - used) + ' 次）';
      }

      el.addEventListener('input', refresh);
      refresh();
      try { el.focus(); } catch (e) {}
    }, 20);
  }

  /* ---------- 修改会员（姓名 / 手机号 / 套餐 / 次数 / 转特殊会员） ---------- */
  function editMember(m) {
    var special = isSpecial(m);
    var bal = Number(m.balance || 0);

    var pkgOptions =
      '<option value="haircut"' + (String(m.package_type) === 'haircut' ? ' selected' : '') + '>理发套餐（6 次/100 元，只能做「洗剪吹」）</option>' +
      '<option value="wash"' + (String(m.package_type) === 'wash' ? ' selected' : '') + '>洗发套餐（10 次/100 元，只能做「洗吹」）</option>';

    var html = '';
    html += '<div class="form-item"><label>姓名</label>' +
            '<input id="editName" class="input" type="text" value="' + esc(m.name) + '"></div>';
    html += '<div class="form-item"><label>手机号</label>' +
            '<input id="editPhone" class="input" type="tel" inputmode="numeric" value="' + esc(m.phone) + '"></div>';
    html += '<div class="form-item"><label>备注（例如：头皮敏感、不用薄荷洗发水）</label>' +
            '<textarea id="editNotes" class="input" rows="2" maxlength="200" style="resize:vertical;font-family:inherit;">' + esc(m.notes || '') + '</textarea></div>';
    html += '<div class="form-item"><label>会员类型</label>' +
            '<select id="editType" class="input">' +
              '<option value="normal"' + (special ? '' : ' selected') + '>普通会员（按余额扣费）</option>' +
              '<option value="special"' + (special ? ' selected' : '') + '>特殊会员（套餐次卡）</option>' +
            '</select></div>';

    html += '<div id="editNormalBox"' + (special ? ' style="display:none;"' : '') + '>' +
              (bal > 0 ? '<div class="tip">当前余额：<b>' + fen2yuan(bal) + ' 元</b></div>' : '') +
            '</div>';

    html += '<div id="editSpecialBox"' + (special ? '' : ' style="display:none;"') + '>' +
              '<div class="form-item"><label>套餐</label>' +
                '<select id="editPkg" class="input">' + pkgOptions + '</select></div>' +
              '<div class="form-item"><label>总次数（要加次数就把这个改大）</label>' +
                '<input id="editTotal" class="input" type="number" min="1" step="1" inputmode="numeric" value="' + memberTotal(m) + '"></div>' +
              '<div class="form-item"><label>已使用次数</label>' +
                '<input id="editUsed" class="input" type="number" min="0" step="1" inputmode="numeric" value="' + memberUsed(m) + '"></div>' +
              '<div class="tip" id="editLeftTip">剩余次数：' + memberLeft(m) + ' 次</div>' +
            '</div>';

    html += '<div class="tip" id="editWarn" style="color:#d9534f;"></div>';
    html += '<div class="tip" style="margin-top:8px;">保存后，该会员历史流水里的姓名和手机号也会一起更新。</div>';

    showModal('修改会员信息', html, function () {
      return submitEditMember(m);
    }, '保存');

    setTimeout(function () {
      var typeEl = document.getElementById('editType');
      var warnEl = document.getElementById('editWarn');
      var totalEl = document.getElementById('editTotal');
      var usedEl = document.getElementById('editUsed');
      var leftEl = document.getElementById('editLeftTip');

      function refreshType() {
        var isSp = typeEl && typeEl.value === 'special';
        var boxN = document.getElementById('editNormalBox');
        var boxS = document.getElementById('editSpecialBox');
        if (boxN) boxN.style.display = isSp ? 'none' : '';
        if (boxS) boxS.style.display = isSp ? '' : 'none';

        if (warnEl) {
          if (isSp && !special && bal > 0) {
            warnEl.textContent = '⚠ 转为特殊会员后，原余额 ' + fen2yuan(bal) + ' 元会清零且不可恢复！';
          } else if (isSp) {
            warnEl.textContent = '特殊会员余额固定为 0，不显示余额。';
          } else {
            warnEl.textContent = '';
          }
        }
      }

      function refreshLeft() {
        var total = Number(totalEl && totalEl.value) || 0;
        var used = Number(usedEl && usedEl.value) || 0;
        if (leftEl) leftEl.textContent = '剩余次数：' + Math.max(0, total - used) + ' 次';
      }

      if (typeEl) typeEl.addEventListener('change', refreshType);
      if (totalEl) totalEl.addEventListener('input', refreshLeft);
      if (usedEl) usedEl.addEventListener('input', refreshLeft);
      refreshType();
      refreshLeft();
    }, 20);
  }

  function submitEditMember(m) {
    var nameEl = document.getElementById('editName');
    var phoneEl = document.getElementById('editPhone');
    var typeEl = document.getElementById('editType');

    var name = (nameEl && nameEl.value || '').trim();
    var phone = (phoneEl && phoneEl.value || '').trim();
    var memberType = typeEl ? typeEl.value : 'normal';

    if (!name) { toast('请输入姓名', 'error'); return false; }
    if (!/^\d{11}$/.test(phone)) { toast('请输入 11 位手机号', 'error'); return false; }

    var payload = { name: name, phone: phone, memberType: memberType };
    var _notesEl = document.getElementById('editNotes');
    if (_notesEl) payload.notes = _notesEl.value.trim();

    if (memberType === 'special') {
      var pkgEl = document.getElementById('editPkg');
      var totalEl = document.getElementById('editTotal');
      var usedEl = document.getElementById('editUsed');

      var total = parseInt(totalEl && totalEl.value, 10);
      var used = parseInt((usedEl && usedEl.value) || '0', 10);

      if (!isFinite(total) || total < 1) { toast('总次数必须是大于 0 的整数', 'error'); return false; }
      if (!isFinite(used) || used < 0) { toast('已使用次数必须是不小于 0 的整数', 'error'); return false; }
      if (used > total) { toast('已使用次数不能超过总次数（' + total + ' 次）', 'error'); return false; }

      payload.packageType = pkgEl ? pkgEl.value : 'haircut';
      payload.totalTimes = total;
      payload.usedTimes = used;
    }

    api('/api/members/' + m.id, {
      method: 'PUT',
      body: JSON.stringify(payload)
    }).then(function (d) {
      toast('会员信息已修改', 'success');

      if (currentMember && Number(currentMember.id) === Number(m.id)) {
        selectMember(d);
      }
      loadMembers(memberPage);
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  /* ---------- 删除会员（流水保留，不再需要二级密码） ---------- */
  function deleteMember(m) {
    var cnt = Number(m.order_count || 0);
    var bal = Number(m.balance || 0);

    var html =
      '确定要删除会员 <b>' + esc(m.name) + '</b>（' + esc(m.phone) + '）吗？';

    if (isSpecial(m)) {
      html += '<div style="margin-top:12px;">该会员是特殊会员：<b>' + esc(pkgLabel(m)) + '</b>，' +
              '剩余 <b>' + memberLeft(m) + ' / ' + memberTotal(m) + '</b> 次。</div>';
    } else {
      html += '<div style="margin-top:12px;">当前余额：<b>' + fen2yuan(bal) + ' 元</b></div>';
    }

    html += '<div>历史流水：<b>' + cnt + ' 条</b>（流水会保留，不会删除）</div>';

    if (!isSpecial(m) && bal > 0) {
      html += '<div style="margin-top:12px;color:#d9534f;">⚠ 该会员卡里还有 ' + fen2yuan(bal) +
              ' 元余额，删除后这笔钱不再计入「会员总余额」。</div>';
    }

    html += '<div style="margin-top:12px;">删除后会员资料无法恢复，历史流水仍可在「流水记录」里查到。</div>';

    showModal('是否删除？', html, function () {
      api('/api/members/' + m.id, { method: 'DELETE' })
        .then(function (r) {
          toast('会员已删除，' + (r.orderCount || 0) + ' 条流水已保留', 'success');
          loadMembers(memberPage);
        }).catch(function (e) {
          toast(e.message, 'error');
        });
    }, '确认删除');
  }

  $('memberSearchBtn').addEventListener('click', function () { loadMembers(1); });
  $('memberSearch').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') loadMembers(1);
  });
  var memberTimer = null;
  $('memberSearch').addEventListener('input', function () {
    clearTimeout(memberTimer);
    memberTimer = setTimeout(function () { loadMembers(1); }, 300);
  });
  $('memberRefreshBtn').addEventListener('click', function () { loadMembers(memberPage); });
  $('memberPrevPage').addEventListener('click', function () { if (memberPage > 1) loadMembers(memberPage - 1); });
  $('memberNextPage').addEventListener('click', function () { if (memberPage < memberPages) loadMembers(memberPage + 1); });

  /* ================= 流水 ================= */
  function loadSummary() {
    api('/api/orders/summary').then(function (d) {
      var memberConsume = Number(d.consumeTotal) || 0;
      var walkinTotal = Number(d.walkinTotal) || 0;

      $('sumConsume').textContent = fen2yuan(d.totalConsume || (memberConsume + walkinTotal)) + ' 元';
      $('sumRecharge').textContent = fen2yuan(d.rechargeTotal) + ' 元';
      $('sumCount').textContent = (d.totalConsumeCount || d.consumeCount || 0) + ' 笔';
      $('sumBalance').textContent = fen2yuan(d.totalBalance) + ' 元';

      if ($('sumConsumeSub')) {
        $('sumConsumeSub').textContent = '会员 ' + fen2yuan(memberConsume) +
          ' · 散客 ' + fen2yuan(walkinTotal) + '（' + (d.walkinCount || 0) + ' 笔）';
      }
      if ($('sumCommission')) {
        $('sumCommission').textContent = fen2yuan(d.totalCommission || 0) + ' 元';
      }

      var sub = document.getElementById('sumBalanceSub');
      if (!sub) {
        sub = document.createElement('div');
        sub.id = 'sumBalanceSub';
        sub.style.cssText = 'font-size:13px;color:#8b95a5;margin-top:5px;line-height:1.5;';
        var host = $('sumBalance').parentNode;
        if (host) host.appendChild(sub);
      }
      if (sub) {
        sub.textContent = '储值 ' + fen2yuan(d.normalBalance || 0) +
          ' · 次卡 ' + (d.specialLeftTimes || 0) + ' 次 = ' + fen2yuan(d.specialValue || 0);
      }
    }).catch(function () {});
  }

  function loadOrders(page) {
    orderPage = page || orderPage;
    var q = $('orderSearch').value.trim();
    var url = '/api/orders?page=' + orderPage + '&pageSize=20' + (q ? '&q=' + encodeURIComponent(q) : '');

    api(url).then(function (d) {
      renderOrders(d.list || []);
      orderPages = d.pages || 1;
      $('pageInfo').textContent = '第 ' + d.page + ' / ' + d.pages + ' 页';
      $('prevPage').disabled = d.page <= 1;
      $('nextPage').disabled = d.page >= d.pages;
    }).catch(function (e) {
      toast(e.message, 'error');
    });
  }

  function renderOrders(list) {
    var tb = $('orderTbody');
    if (!list.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="9">暂无流水记录</td></tr>';
      return;
    }
    tb.innerHTML = '';
    list.forEach(function (o) {
      var isWalkin = o.source === 'walkin';
      var isRecharge = o.record_type === 'recharge';
      var useTimes = Number(o.use_times || 0);

      var typeText = isWalkin ? '散客' : (isRecharge ? '充值' : '消费');
      var typeCls = isWalkin ? 'type-walkin' : (isRecharge ? 'type-recharge' : 'type-consume');
      var amtText;
      var balText;

      var hasTimesAfter = (o.times_after !== null && o.times_after !== undefined && o.times_after !== '');

      if (isWalkin) {
        amtText = '+' + fen2yuan(o.amount) + ' 元';
        balText = '—';
      } else if (useTimes > 0) {
        /* 次卡扣次：钱是之前办卡交的，这里不显示金额，避免顾客误以为被扣钱 */
        amtText = '扣 ' + useTimes + ' 次';
        balText = '剩 ' + Number(o.times_after || 0) + ' 次';
      } else if (isRecharge && hasTimesAfter) {
        /* 次卡续卡：收的是钱，加的是次数 */
        amtText = '+' + fen2yuan(o.amount) + ' 元';
        balText = '剩 ' + Number(o.times_after || 0) + ' 次';
      } else {
        amtText = (isRecharge ? '+' : '-') + fen2yuan(o.amount) + ' 元';
        balText = fen2yuan(o.balance_after) + ' 元';
      }

      var reverted = Number(o.status) === 1;
      var actionHtml;
      if (reverted) {
        actionHtml = '<span style="color:#9aa4b2;font-size:12px;">已撤销</span>';
      } else if (isWalkin) {
        actionHtml = '<button class="btn btn-ghost btn-sm js-wrevert" style="color:#d9534f;">撤销</button>';
      } else if (isRecharge) {
        actionHtml = '<button class="btn btn-ghost btn-sm js-date">改日期/收款</button>';
      } else {
        actionHtml = '<button class="btn btn-ghost btn-sm js-date">改日期</button>' +
          '<button class="btn btn-ghost btn-sm js-revert" style="margin-left:6px;color:#d9534f;">撤销</button>';
      }

      var tr = document.createElement('tr');
      if (reverted) tr.style.opacity = '0.5';

      /* 员工 / 提成 */
      var empCell;
      if (isWalkin) {
        var wEmpSum = Number(o.employee_commission || 0) + Number(o.helper_commission || 0);
        empCell = esc(o.employee_name || '未指定') +
          '<span style="color:#2f9e44;font-size:13px;"> ' + fen2yuan(wEmpSum) + '</span>';
      } else if (isRecharge) {
        var pmLabel = PAY_LABEL[o.pay_method] || '';
        empCell = pmLabel
          ? '<span style="color:#4c6ef5;font-size:13px;">' + pmLabel + '</span>'
          : '<span style="color:#9aa4b2;">—</span>';
        if (o.seller_name) {
          empCell += '<div style="font-size:13px;color:#888;">售卡 ' + esc(o.seller_name) +
            ' <span style="color:#2f9e44;">+' + fen2yuan(o.seller_commission) + '</span></div>';
        }
      } else if (o.employee_name) {
        var names = esc(o.employee_name) + (o.helper_name ? ' + ' + esc(o.helper_name) : '');
        var commSum = Number(o.employee_commission || 0) + Number(o.helper_commission || 0);
        empCell = names + '<span style="color:#2f9e44;font-size:13px;"> ' + fen2yuan(commSum) + '</span>';
      } else {
        empCell = '<span style="color:#9aa4b2;font-size:13px;">未指定</span>';
      }

      tr.innerHTML =
        '<td>' + esc(o.created_at) + '</td>' +
        '<td>' + esc(o.member_name) + (reverted ? ' <span style="color:#d9534f;font-size:11px;">[已撤销]</span>' : '') + '</td>' +
        '<td>' + esc(o.member_phone) + '</td>' +
        '<td>' + esc(o.service_name || '') +
          (isWalkin && o.pay_method ? ' <span style="color:#4c6ef5;font-size:13px;">' + (PAY_LABEL[o.pay_method] || '') + '</span>' : '') + '</td>' +
        '<td class="' + typeCls + '">' + typeText + '</td>' +
        '<td class="num ' + typeCls + '">' + esc(amtText) + '</td>' +
        '<td class="num">' + esc(balText) + '</td>' +
        '<td>' + empCell + '</td>' +
        '<td>' + actionHtml + '</td>';

      var dateBtn = tr.querySelector('.js-date');
      if (dateBtn) dateBtn.addEventListener('click', function () { changeOrderDate(o); });

      var revertBtn = tr.querySelector('.js-revert');
      if (revertBtn) revertBtn.addEventListener('click', function () { revertOrder(o); });

      var wRevertBtn = tr.querySelector('.js-wrevert');
      if (wRevertBtn) wRevertBtn.addEventListener('click', function () {
        revertWalkin({
          id: o.id,
          service_name: o.service_name,
          amount: o.amount,
          payMethodLabel: PAY_LABEL[o.pay_method] || '',
          created_at: o.created_at
        });
      });

      tb.appendChild(tr);
    });
  }

  /* ---------- 撤销一笔消费 ---------- */
  function revertOrder(o) {
    var desc = (Number(o.use_times) > 0)
      ? ('扣的 ' + o.use_times + ' 次')
      : (fen2yuan(o.amount) + ' 元');

    showModal('撤销这笔消费？',
      '会员：<b>' + esc(o.member_name) + '</b>　' + esc(o.member_phone) + '<br>' +
      '项目：<b>' + esc(o.service_name || '') + '</b><br>' +
      '时间：' + esc(o.created_at) + '<br><br>' +
      '撤销后会把 <b style="color:#d9534f;">' + desc + '</b> 退回到该会员卡里。',
      function () {
        api('/api/orders/' + o.id + '/revert', { method: 'POST' }).then(function (r) {
          var msg = r.restoredTimes > 0
            ? ('已撤销，退回 ' + r.restoredTimes + ' 次')
            : ('已撤销，退回 ' + fen2yuan(r.amount) + ' 元');
          toast(msg, 'success');
          if (typeof loadOrders === 'function') loadOrders(1);
          if (typeof loadSummary === 'function') loadSummary();
        }).catch(function (e) { toast(e.message, 'error'); });
      }, '确认撤销');
  }

  /* ---------- 修改日期时间（已取消二级密码） ---------- */
  function changeOrderDate(o) {
    var isRecharge = o.record_type === 'recharge';
    var localValue = String(o.created_at || '').replace(' ', 'T');
    var useTimes = Number(o.use_times || 0);

    showModal(isRecharge ? '修改日期 / 收款方式' : '修改消费日期',
      '会员：<b>' + esc(o.member_name) + '</b>（' + esc(o.member_phone) + '）<br>' +
      '项目：<b>' + esc(o.service_name || (isRecharge ? '充值' : '')) + '</b><br>' +
      '金额：<b>' + (useTimes > 0 ? ('扣 ' + useTimes + ' 次') : (fen2yuan(o.amount) + ' 元')) + '</b>' +
      '<div class="form-item" style="margin-top:16px;">' +
        '<label>新的日期时间（可精确到秒）</label>' +
        '<input id="orderDateTime" class="input" type="datetime-local" step="1" value="' + esc(localValue) + '">' +
      '</div>' +
      (isRecharge ? payPickerHtml(o.pay_method) : '') +
      '<div class="tip" style="margin-top:8px;">改日期会影响「今日消费 / 今日充值」的统计数字，改完不能撤销。</div>',
      function () {
        var dtEl = document.getElementById('orderDateTime');
        var dt = (dtEl && dtEl.value || '').trim();

        if (!dt) { toast('请选择新的日期时间', 'error'); return false; }

        // 有些浏览器不返回秒，补上
        if (dt.length === 16) dt += ':00';

        var payload = { createdAt: dt.replace('T', ' ') };
        if (isRecharge) payload.payMethod = modalPayMethod();

        api('/api/orders/' + o.id + '/datetime', {
          method: 'PUT',
          body: JSON.stringify(payload)
        }).then(function (r) {
          toast(isRecharge ? '已保存（' + (PAY_LABEL[payload.payMethod] || '') + '，' + r.newCreatedAt + '）' : '日期已改为 ' + r.newCreatedAt, 'success');
          loadSummary();
          loadOrders(orderPage);
        }).catch(function (e) {
          toast(e.message, 'error');
        });
      }, '确认修改');

    setTimeout(function () {
      if (isRecharge) bindModalPayPicker();
      var el = document.getElementById('orderDateTime');
      if (el) { try { el.focus(); } catch (e) {} }
    }, 30);
  }

  $('orderSearchBtn').addEventListener('click', function () { loadOrders(1); });
  $('orderSearch').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') loadOrders(1);
  });
  $('orderRefreshBtn').addEventListener('click', function () { loadSummary(); loadOrders(orderPage); });
  $('prevPage').addEventListener('click', function () { if (orderPage > 1) loadOrders(orderPage - 1); });
  $('nextPage').addEventListener('click', function () { if (orderPage < orderPages) loadOrders(orderPage + 1); });

  /* ================= 员工 & 提成（本次新增） ================= */
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function todayLocal() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function empById(id) {
    var n = Number(id) || 0;
    for (var i = 0; i < employees.length; i++) {
      if (Number(employees[i].id) === n) return employees[i];
    }
    return null;
  }

  function rateText(v) {
    var n = Number(v) || 0;
    return (Math.round(n * 10) / 10) + '%';
  }

  function loadEmployees() {
    return api('/api/employees').then(function (list) {
      employees = list || [];
      renderEmployeeOptions();
      renderEmpTbody();
      return employees;
    }).catch(function (e) { toast(e.message, 'error'); });
  }

  function fillEmployeeSelect(sel, placeholder, keepValue) {
    if (!sel) return;
    var old = keepValue ? sel.value : '';
    var active = employees.filter(function (e) { return Number(e.active) === 1; });

    sel.innerHTML = '<option value="">' + placeholder + '</option>';
    active.forEach(function (e) {
      var opt = document.createElement('option');
      opt.value = e.id;
      opt.dataset.primary = e.primary_rate;
      opt.dataset.helper = e.helper_rate;
      opt.textContent = e.name;
      sel.appendChild(opt);
    });

    if (old) {
      var has = active.some(function (e) { return String(e.id) === String(old); });
      sel.value = has ? old : '';
    }
  }

  function renderEmployeeOptions() {
    var empSel = $('employeeSelect');
    var helpSel = $('helperSelect');
    if (!empSel) return;

    fillEmployeeSelect(empSel, '请选择员工', true);
    fillEmployeeSelect(helpSel, '无', true);

    var active = employees.filter(function (e) { return Number(e.active) === 1; });
    if (!empSel.value && active.length) {
      var last = localStorage.getItem('lastEmployeeId') || '';
      var pick = null;
      for (var i = 0; i < active.length; i++) {
        if (String(active[i].id) === String(last)) { pick = active[i]; break; }
      }
      empSel.value = String((pick || active[0]).id);
    }
    if (empSel.value) localStorage.setItem('lastEmployeeId', empSel.value);
    if (helpSel.value && helpSel.value === empSel.value) helpSel.value = '';

    var wEmp = $('walkinEmployee');
    var wHelp = $('walkinHelper');
    if (wEmp) {
      fillEmployeeSelect(wEmp, '请选择员工', true);
      if (!wEmp.value) wEmp.value = empSel.value || (active[0] ? String(active[0].id) : '');
    }
    if (wHelp) {
      fillEmployeeSelect(wHelp, '无', true);
      if (wHelp.value && wHelp.value === wEmp.value) wHelp.value = '';
    }

    /* 新增会员时的办卡员工 */
    var addSeller = $('addSeller');
    if (addSeller) {
      fillEmployeeSelect(addSeller, '不选（不提成）', true);
      if (addSeller.value) localStorage.setItem('lastSellerId', addSeller.value);
    }

    updateConsumeBtn();
    refreshWalkinPreview();
  }

  /* 当前这一单的提成基数（分）：次卡按每次折合价，储值按项目价 / 自定义金额 */
  function currentConsumeAmount() {
    if (!currentMember) return 0;

    if (isSpecial(currentMember)) {
      var pkg = pkgOf(currentMember.package_type);
      if (!pkg) return 0;
      return pkg.timesPer100 ? Math.round(10000 / pkg.timesPer100) : 0;
    }

    var sel = $('serviceSelect');
    if (!sel || !sel.value) return 0;
    if (sel.value === CUSTOM_CODE) {
      var raw = String($('customAmount').value || '').trim();
      if (!raw) return 0;
      var yuan = Number(raw);
      return isFinite(yuan) && yuan > 0 ? Math.round(yuan * 100) : 0;
    }
    var opt = sel.selectedOptions[0];
    return opt ? Number(opt.dataset.price || 0) : 0;
  }

  function commParts(amountFen, empId, helpId) {
    var emp = empById(empId);
    if (!emp || !amountFen) return null;
    var help = empById(helpId);
    if (help && Number(help.id) === Number(emp.id)) help = null;

    var eC = Math.round(amountFen * (Number(emp.primary_rate) || 0) / 100);
    var hC = help ? Math.round(amountFen * (Number(help.helper_rate) || 0) / 100) : 0;
    return { emp: emp, help: help, eC: eC, hC: hC, total: eC + hC };
  }

  function renderCommPreview() {
    var el = $('commInfo');
    if (!el) return;
    if (!currentMember) { el.textContent = '-'; return; }
    var amount = currentConsumeAmount();
    if (!amount) { el.textContent = '选好项目 / 输入金额后显示'; return; }
    var p = commParts(amount, $('employeeSelect').value, $('helperSelect').value);
    if (!p) { el.textContent = '请选择服务员工'; return; }
    el.textContent = fen2yuan(p.total) + ' 元';
  }

  function staffLineHtml(amountFen) {
    var p = commParts(amountFen, $('employeeSelect').value, $('helperSelect').value);
    if (!p) return '';
    var html = '<br>员工：<b>' + esc(p.emp.name) + '</b> 提成 <b>' + fen2yuan(p.eC) + ' 元</b>';
    if (p.help) {
      html += '<br>助理：<b>' + esc(p.help.name) + '</b> 提成 <b>' + fen2yuan(p.hC) + ' 元</b>';
    }
    return html;
  }

  /* ---------- 散客收银 ---------- */
  var PAY_LABEL = { wechat: '微信', alipay: '支付宝', douyin: '抖音', meituan: '美团', cash: '现金' };
  var PAY_OPTS = [['wechat', '微信'], ['alipay', '支付宝'], ['douyin', '抖音'], ['meituan', '美团'], ['cash', '现金']];

  /* 弹窗里的收款方式按钮（充值与续卡用） */
  function payPickerHtml(selected) {
    var cur = selected || 'wechat';
    return '<div class="form-item" style="margin-top:16px;">' +
      '<label>收款方式</label>' +
      '<div class="pay-methods js-pay">' +
      PAY_OPTS.map(function (o) {
        return '<button type="button" class="pay-btn' + (o[0] === cur ? ' active' : '') +
          '" data-pay="' + o[0] + '">' + o[1] + '</button>';
      }).join('') +
      '</div></div>';
  }

  function bindModalPayPicker() {
    var wrap = document.querySelector('#modalBody .js-pay');
    if (!wrap) return;
    Array.prototype.forEach.call(wrap.querySelectorAll('.pay-btn'), function (b) {
      b.addEventListener('click', function () {
        Array.prototype.forEach.call(wrap.querySelectorAll('.pay-btn'), function (x) {
          x.classList.toggle('active', x === b);
        });
      });
    });
  }

  function modalPayMethod() {
    var active = document.querySelector('#modalBody .js-pay .pay-btn.active');
    return active ? active.dataset.pay : 'wechat';
  }

  /* 续卡时的「办卡员工」（卖卡提成） */
  function sellerSelectHtml() {
    var active = employees.filter(function (e) { return Number(e.active) === 1; });
    var last = localStorage.getItem('lastSellerId') || '';
    var opts = '<option value="">不选（不提成）</option>' + active.map(function (e) {
      return '<option value="' + e.id + '"' + (String(e.id) === String(last) ? ' selected' : '') + '>' +
        esc(e.name) + '（售卡 ' + rateText(e.sales_rate) + '）</option>';
    }).join('');

    return '<div class="form-item" style="margin-top:16px;">' +
      '<label>办卡员工（卖卡提成）</label>' +
      '<select id="modalSeller" class="input">' + opts + '</select></div>';
  }

  function modalSellerId() {
    var el = document.getElementById('modalSeller');
    var v = el ? (Number(el.value) || 0) : 0;
    if (v) localStorage.setItem('lastSellerId', String(v));
    return v;
  }

  function walkinAmountFen() {
    var sel = $('walkinService');
    if (!sel) return 0;
    if (sel.value === 'custom') {
      var raw = String($('walkinAmount').value || '').trim();
      if (!raw) return 0;
      var yuan = Number(raw);
      return isFinite(yuan) && yuan > 0 ? Math.round(yuan * 100) : 0;
    }
    var opt = sel.selectedOptions[0];
    return opt ? Number(opt.dataset.price || 0) : 0;
  }

  function refreshWalkinPreview() {
    var sel = $('walkinService');
    if (!sel) return;

    $('walkinAmountItem').style.display = sel.value === 'custom' ? '' : 'none';
    var fen = walkinAmountFen();
    $('walkinPrice').textContent = fen ? (fen2yuan(fen) + ' 元') : '请输入金额';

    var el = $('walkinComm');
    var btn = $('walkinBtn');
    if (!fen) { el.textContent = '-'; btn.disabled = true; return; }

    var p = commParts(fen, $('walkinEmployee').value, $('walkinHelper').value);
    if (!p) { el.textContent = '请选择服务员工'; btn.disabled = true; return; }

    btn.disabled = false;
    el.textContent = fen2yuan(p.total) + ' 元';
  }

  function doWalkin() {
    var sel = $('walkinService');
    var fen = walkinAmountFen();
    if (!fen) { toast('请输入收款金额', 'error'); return; }
    if (!$('walkinEmployee').value) { toast('请选择服务员工', 'error'); return; }

    var p = commParts(fen, $('walkinEmployee').value, $('walkinHelper').value);
    if (!p) { toast('请选择服务员工', 'error'); return; }

    var svcLabel = sel.value === 'custom' ? '散客消费（手动输入）' : sel.selectedOptions[0].textContent;
    var payLabel = PAY_LABEL[walkinPay] || '微信';

    showModal('确认收款',
      '项目：<b>' + esc(svcLabel) + '</b><br>' +
      '金额：<b>' + fen2yuan(fen) + ' 元</b><br>' +
      '支付方式：<b>' + payLabel + '</b><br>' +
      '服务员工：<b>' + esc(p.emp.name) + '</b> 提成 ' + fen2yuan(p.eC) + ' 元' +
      (p.help ? '<br>助理：<b>' + esc(p.help.name) + '</b> 提成 ' + fen2yuan(p.hC) + ' 元' : ''),
      function () {
        api('/api/walkins', {
          method: 'POST',
          body: JSON.stringify({
            serviceCode: sel.value,
            serviceName: sel.value === 'custom' ? '散客消费' : '',
            amount: fen / 100,
            payMethod: walkinPay,
            employeeId: Number($('walkinEmployee').value) || 0,
            helperId: Number($('walkinHelper').value) || 0
          })
        }).then(function () {
          toast('收款成功 ' + fen2yuan(fen) + ' 元（' + payLabel + '）', 'success');
          if (sel.value === 'custom') $('walkinAmount').value = '';
          refreshWalkinPreview();
          loadWalkins();
          loadSummary();
        }).catch(function (e) { toast(e.message, 'error'); });
      }, '确认收款');
  }

  function loadWalkins() {
    api('/api/walkins').then(renderWalkins).catch(function (e) { toast(e.message, 'error'); });
  }

  function renderWalkins(d) {
    var tb = $('walkinTbody');
    if (!tb) return;
    var list = (d && d.list) || [];

    if (!list.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="7">今天还没有散客收款</td></tr>';
    } else {
      tb.innerHTML = '';
      list.forEach(function (w) {
        var reverted = Number(w.status) === 1;
        var tr = document.createElement('tr');
        if (reverted) tr.style.opacity = '0.5';

        tr.innerHTML =
          '<td>' + esc(String(w.created_at || '').slice(5, 16)) + '</td>' +
          '<td>' + esc(w.service_name || '') + '</td>' +
          '<td class="num">' + fen2yuan(w.amount) + ' 元</td>' +
          '<td>' + esc(w.payMethodLabel || '') + '</td>' +
          '<td>' + esc(w.employee_name || '未指定') + '</td>' +
          '<td class="num">' + fen2yuan(Number(w.employee_commission || 0) + Number(w.helper_commission || 0)) + ' 元</td>' +
          '<td>' + (reverted
            ? '<span style="color:#9aa4b2;font-size:12px;">已撤销</span>'
            : '<button class="btn btn-ghost btn-sm js-wrevert" style="color:#d9534f;">撤销</button>') + '</td>';

        var btn = tr.querySelector('.js-wrevert');
        if (btn) btn.addEventListener('click', function () { revertWalkin(w); });
        tb.appendChild(tr);
      });
    }

    $('walkinTotal').textContent = '今日散客：' + (d.activeCount != null ? d.activeCount : d.total) + ' 笔 · 合计 ' +
      fen2yuan(d.amountTotal) + ' 元 · 提成 ' + fen2yuan(d.commissionTotal) + ' 元';
  }

  function revertWalkin(w) {
    showModal('撤销这笔散客收款？',
      '项目：<b>' + esc(w.service_name || '') + '</b><br>' +
      '金额：<b>' + fen2yuan(w.amount) + ' 元</b>（' + esc(w.payMethodLabel || '') + '）<br>' +
      '时间：' + esc(w.created_at) + '<br><br>' +
      '撤销后这笔钱和对应提成不再计入统计（会员卡不受影响）。',
      function () {
        api('/api/walkins/' + w.id + '/revert', { method: 'POST' }).then(function () {
          toast('已撤销', 'success');
          loadWalkins();
          loadSummary();
          loadOrders(1);
        }).catch(function (e) { toast(e.message, 'error'); });
      }, '确认撤销');
  }

  /* ---------- 员工提成统计 ---------- */
  function initCommDates() {
    var t = todayLocal();
    if (!$('commFrom').value) $('commFrom').value = t;
    if (!$('commTo').value) $('commTo').value = t;
  }

  function loadCommissions() {
    initCommDates();
    var from = $('commFrom').value || todayLocal();
    var to = $('commTo').value || from;

    api('/api/commissions?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to) + '&limit=300')
      .then(renderCommissions)
      .catch(function (e) { toast(e.message, 'error'); });
  }

  function renderCommissions(d) {
    var cards = $('commStaffCards');
    cards.innerHTML = '';

    (d.staff || []).forEach(function (s) {
      if (!s.primaryCount && !s.helperCount && !s.salesCount) return;
      var div = document.createElement('div');
      div.className = 'summary-item';
      div.innerHTML =
        '<span class="s-label">' + esc(s.name) + ' 提成</span>' +
        '<span class="s-value" style="color:#2f9e44;">' + fen2yuan(s.totalCommission) + ' 元</span>' +
        '<span class="s-sub">主做 ' + s.primaryCount + ' 单 ' + fen2yuan(s.primaryCommission) +
        '<br>助理 ' + s.helperCount + ' 单 ' + fen2yuan(s.helperCommission) +
        '<br>售卡 ' + (s.salesCount || 0) + ' 单 ' + fen2yuan(s.salesCommission || 0) + '</span>';
      cards.appendChild(div);
    });

    if (!cards.children.length) {
      cards.innerHTML = '<div class="tip">这段时间没有需要算提成的单子</div>';
    }

    var t = d.totals || {};
    var pay = t.payByMethod || {};
    $('commTotals').innerHTML =
      '营业额合计 <b>' + fen2yuan(t.revenue) + '</b> 元（' + (d.from === d.to ? d.from : d.from + ' ~ ' + d.to) + '）　' +
      '会员卡 ' + fen2yuan(pay.member) + ' · 微信 ' + fen2yuan(pay.wechat) +
      ' · 支付宝 ' + fen2yuan(pay.alipay) + ' · 现金 ' + fen2yuan(pay.cash) + '<br>' +
      '提成合计 <b style="color:#2f9e44;">' + fen2yuan(t.totalCommission) + '</b> 元' +
      (d.unassigned && d.unassigned.count
        ? '　·　未指定员工的旧单 ' + d.unassigned.count + ' 笔（' + fen2yuan(d.unassigned.amount) + ' 元，不计提成）'
        : '');

    var tb = $('commTbody');
    var list = d.details || [];
    if (!list.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="11">这段时间没有消费记录</td></tr>';
    } else {
      tb.innerHTML = '';
      list.forEach(function (r) {
        var srcText = r.source === 'walkin'
          ? '散客 ' + esc(r.payLabel || '')
          : (r.source === 'recharge' ? '办卡 ' + esc(r.payLabel || '') : '会员卡');
        var tr = document.createElement('tr');
        tr.innerHTML =
          '<td>' + esc(String(r.created_at || '').slice(5, 16)) + '</td>' +
          '<td>' + srcText + '</td>' +
          '<td>' + esc(r.customer || '') + '</td>' +
          '<td>' + esc(r.service_name || '') + '</td>' +
          '<td class="num">' + fen2yuan(r.amount) + ' 元</td>' +
          '<td>' + (r.employee_name || '—') + '</td>' +
          '<td class="num" style="color:#2f9e44;">' + (r.employee_name ? fen2yuan(r.employee_commission) : '—') + '</td>' +
          '<td>' + (r.helper_name ? esc(r.helper_name) : '—') + '</td>' +
          '<td class="num" style="color:#2f9e44;">' + (r.helper_name ? fen2yuan(r.helper_commission) : '—') + '</td>' +
          '<td>' + (r.seller_name ? esc(r.seller_name) : '—') + '</td>' +
          '<td class="num" style="color:#2f9e44;">' + (r.seller_commission ? fen2yuan(r.seller_commission) : '—') + '</td>';
        tb.appendChild(tr);
      });
    }

    $('commTip').textContent = '共 ' + (d.detailTotal || 0) + ' 笔，明细显示最近 ' + list.length + ' 条；完整明细点「导出 CSV」。';
  }

  /* ---------- 员工管理 ---------- */
  function renderEmpTbody() {
    var tb = $('empTbody');
    if (!tb) return;

    if (!employees.length) {
      tb.innerHTML = '<tr class="empty-row"><td colspan="7">还没有员工</td></tr>';
      return;
    }

    tb.innerHTML = '';
    employees.forEach(function (e) {
      var active = Number(e.active) === 1;
      var tr = document.createElement('tr');
      if (!active) tr.style.opacity = '0.55';

      tr.innerHTML =
        '<td>' + esc(e.name) + '</td>' +
        '<td>' + rateText(e.primary_rate) + '</td>' +
        '<td>' + rateText(e.helper_rate) + '</td>' +
        '<td>' + rateText(e.sales_rate) + '</td>' +
        '<td>' + (active ? '<span style="color:#2f9e44;">在职</span>' : '<span style="color:#9aa4b2;">已停用</span>') + '</td>' +
        '<td class="num">' + (Number(e.order_count || 0) + Number(e.walkin_count || 0)) + '</td>' +
        '<td>' +
          '<button class="btn btn-ghost btn-sm js-emp-edit">编辑</button>' +
          '<button class="btn btn-ghost btn-sm js-emp-toggle" style="margin-left:6px;">' + (active ? '停用' : '启用') + '</button>' +
          '<button class="btn btn-ghost btn-sm js-emp-del" style="margin-left:6px;color:#d9534f;">删除</button>' +
        '</td>';

      tr.querySelector('.js-emp-edit').addEventListener('click', function () { editEmployee(e); });
      tr.querySelector('.js-emp-toggle').addEventListener('click', function () { toggleEmployee(e); });
      tr.querySelector('.js-emp-del').addEventListener('click', function () { deleteEmployee(e); });
      tb.appendChild(tr);
    });
  }

  function addEmployee() {
    var name = $('empName').value.trim();
    if (!name) { toast('请输入员工姓名', 'error'); return; }

    api('/api/employees', {
      method: 'POST',
      body: JSON.stringify({
        name: name,
        primaryRate: $('empPrimary').value,
        helperRate: $('empHelper').value,
        salesRate: ($('empSales') || {}).value
      })
    }).then(function () {
      toast('已添加员工「' + name + '」', 'success');
      $('empName').value = '';
      loadEmployees();
    }).catch(function (e) { toast(e.message, 'error'); });
  }

  function editEmployee(e) {
    showModal('编辑员工',
      '<div class="form-item"><label>姓名</label>' +
        '<input id="empEditName" class="input" type="text" value="' + esc(e.name) + '"></div>' +
      '<div class="form-item"><label>主做提成比例（%）</label>' +
        '<input id="empEditPrimary" class="input" type="number" min="0" max="100" step="0.5" value="' + Number(e.primary_rate) + '"></div>' +
      '<div class="form-item"><label>助理提成比例（%）</label>' +
        '<input id="empEditHelper" class="input" type="number" min="0" max="100" step="0.5" value="' + Number(e.helper_rate) + '"></div>' +
      '<div class="form-item"><label>售卡提成比例（%，卖卡提成）</label>' +
        '<input id="empEditSales" class="input" type="number" min="0" max="100" step="0.5" value="' + (Number(e.sales_rate) || 0) + '"></div>' +
      '<div class="tip">改比例只影响之后新开的单子，历史提成不变。</div>',
      function () {
        var nm = document.getElementById('empEditName').value.trim();
        var p = Number(document.getElementById('empEditPrimary').value);
        var h = Number(document.getElementById('empEditHelper').value);
        var sr = Number(document.getElementById('empEditSales').value);

        if (!nm) { toast('请输入姓名', 'error'); return false; }
        if (!isFinite(p) || p < 0 || p > 100) { toast('主做比例必须在 0~100 之间', 'error'); return false; }
        if (!isFinite(h) || h < 0 || h > 100) { toast('助理比例必须在 0~100 之间', 'error'); return false; }
        if (!isFinite(sr) || sr < 0 || sr > 100) { toast('售卡比例必须在 0~100 之间', 'error'); return false; }

        api('/api/employees/' + e.id, {
          method: 'PUT',
          body: JSON.stringify({ name: nm, primaryRate: p, helperRate: h, salesRate: sr })
        }).then(function () {
          toast('已保存', 'success');
          loadEmployees();
          loadCommissions();
        }).catch(function (err) { toast(err.message, 'error'); });
      }, '保存');
  }

  function toggleEmployee(e) {
    var active = Number(e.active) === 1;
    showModal(active ? '停用员工？' : '启用员工？',
      '员工：<b>' + esc(e.name) + '</b><br>' +
      (active
        ? '停用后员工选择列表里就不会出现他，但历史提成记录全部保留。'
        : '启用后可以重新在扣费 / 散客收银里选择他。'),
      function () {
        api('/api/employees/' + e.id, {
          method: 'PUT',
          body: JSON.stringify({ active: active ? 0 : 1 })
        }).then(function () {
          toast(active ? '已停用' : '已启用', 'success');
          loadEmployees();
        }).catch(function (err) { toast(err.message, 'error'); });
      }, active ? '确认停用' : '确认启用');
  }

  function deleteEmployee(e) {
    showModal('删除员工？',
      '员工：<b>' + esc(e.name) + '</b><br>' +
      '如果该员工已经有单子，会自动改成「停用」并保留数据，不会丢失提成记录。',
      function () {
        api('/api/employees/' + e.id, { method: 'DELETE' }).then(function (r) {
          toast(r && r.deleted === false ? '已停用（数据保留）' : '已删除', 'success');
          loadEmployees();
        }).catch(function (err) { toast(err.message, 'error'); });
      }, '确认删除');
  }

  /* ---------- 新增会员时的收款方式 ---------- */
  function addPayMethodValue() {
    var el = $('addPayMethod');
    return el && el.value ? el.value : 'wechat';
  }

  /* ---------- 业绩查询 ---------- */
  var bizMonthsLoaded = false;

  function monthRange(ym) {
    var y = Number(ym.slice(0, 4));
    var m = Number(ym.slice(5, 7));
    var last = new Date(y, m, 0).getDate();
    return { from: ym + '-01', to: ym + '-' + pad2(last) };
  }

  function loadBizMonths() {
    return api('/api/reports/months').then(function (list) {
      var sel = $('bizMonth');
      if (!sel) return;
      sel.innerHTML = '<option value="">自定义日期</option>';
      (list || []).forEach(function (m) {
        var opt = document.createElement('option');
        opt.value = m.value;
        opt.textContent = m.label;
        sel.appendChild(opt);
      });
      bizMonthsLoaded = true;
      if (list && list.length) {
        sel.value = list[0].value;
        var r = monthRange(list[0].value);
        $('bizFrom').value = r.from;
        $('bizTo').value = r.to;
      }
    }).catch(function () {});
  }

  function bizRange() {
    var from = $('bizFrom').value || todayLocal();
    var to = $('bizTo').value || from;
    if (to < from) to = from;
    return { from: from, to: to };
  }

  function loadBusiness() {
    var r = bizRange();
    $('bizResult').innerHTML = '<div class="tip" style="margin-top:14px;">查询中…</div>';
    api('/api/reports/business?from=' + encodeURIComponent(r.from) + '&to=' + encodeURIComponent(r.to))
      .then(renderBusiness)
      .catch(function (e) {
        $('bizResult').innerHTML = '<div class="tip" style="margin-top:14px;">' + esc(e.message) + '</div>';
      });
  }

  function bizInit() {
    if (bizMonthsLoaded) { loadBusiness(); return; }
    loadBizMonths().then(function () {
      if (!$('bizFrom').value) $('bizFrom').value = todayLocal();
      if (!$('bizTo').value) $('bizTo').value = $('bizFrom').value;
      loadBusiness();
    });
  }

  function renderBusiness(d) {
    var box = $('bizResult');
    if (!box) return;

    function card(label, valueHtml, subHtml) {
      return '<div class="summary-item">' +
        '<span class="s-label">' + label + '</span>' +
        '<span class="s-value" style="font-size:24px;">' + valueHtml + '</span>' +
        (subHtml ? '<span class="s-sub">' + subHtml + '</span>' : '') +
        '</div>';
    }

    var channelCards = (d.channelList || []).filter(function (c) {
      return c.code !== 'unknown' || c.amount > 0;
    }).map(function (c) {
      return card(c.label, fen2yuan(c.amount) + ' 元', c.count + ' 笔');
    }).join('');

    box.innerHTML =
      '<div class="summary-row" style="margin-top:16px;">' +
        card('业绩合计', '<span style="color:#2f9e44;">' + fen2yuan(d.grandTotal) + ' 元</span>', '实收 + 消耗') +
        card('实收业绩', '<span style="color:#4c6ef5;">' + fen2yuan(d.businessTotal) + ' 元</span>',
          '办卡充值 ' + fen2yuan(d.rechargeTotal) + ' · 散客 ' + fen2yuan(d.walkinTotal)) +
        card('消耗业绩', fen2yuan(d.consumptionTotal) + ' 元',
          '扣卡 ' + fen2yuan(d.consumeTotal) +
          (d.historyUsedValue ? ' · 历史已用 ' + d.historyUsedTimes + ' 次 = ' + fen2yuan(d.historyUsedValue) : '')) +
        channelCards +
      '</div>' +
      '<div class="summary-line">' +
        '业绩合计 = <b>实收</b>（办卡充值 + 散客）+ <b>消耗</b>（会员卡已用次数 + 扣费）　·　' +
        '提成合计 <b style="color:#2f9e44;">' + fen2yuan(d.commissionTotal) + '</b> 元<br>' +
        '统计区间：<b>' + esc(d.from) + '</b> ~ <b>' + esc(d.to) + '</b>　·　' +
        '充值/办卡 ' + d.rechargeCount + ' 笔，散客 ' + d.walkinCount + ' 笔，会员卡消费 ' + d.consumeCount + ' 笔' +
      '</div>';
  }

  /* ---------- 新页面事件绑定 ---------- */
  (function bindStaffEvents() {
    if (!$('employeeSelect')) return;

    $('employeeSelect').addEventListener('change', function () {
      if (this.value) localStorage.setItem('lastEmployeeId', this.value);
      if ($('helperSelect').value === this.value) $('helperSelect').value = '';
      updateConsumeBtn();
    });

    $('helperSelect').addEventListener('change', function () {
      if (this.value && this.value === $('employeeSelect').value) {
        this.value = '';
        toast('助理不能和服务员工是同一个人', 'error');
      }
      renderCommPreview();
    });

    $('walkinService').addEventListener('change', refreshWalkinPreview);

    /* 没有对应项目时，一键切到「自定义金额」 */
    if ($('pickCustomBtn')) {
      $('pickCustomBtn').addEventListener('click', function () {
        $('serviceSelect').value = CUSTOM_CODE;
        onServiceChange();
        setTimeout(function () {
          var el = $('customAmount');
          if (el) { try { el.focus(); } catch (e) {} }
        }, 30);
      });
    }
    $('walkinAmount').addEventListener('input', refreshWalkinPreview);
    $('walkinBtn').addEventListener('click', doWalkin);

    $('walkinEmployee').addEventListener('change', function () {
      if ($('walkinHelper').value === this.value) $('walkinHelper').value = '';
      refreshWalkinPreview();
    });
    $('walkinHelper').addEventListener('change', function () {
      if (this.value && this.value === $('walkinEmployee').value) {
        this.value = '';
        toast('助理不能和服务员工是同一个人', 'error');
      }
      refreshWalkinPreview();
    });

    Array.prototype.forEach.call(document.querySelectorAll('#payMethods .pay-btn'), function (b) {
      b.addEventListener('click', function () {
        walkinPay = b.dataset.pay;
        Array.prototype.forEach.call(document.querySelectorAll('#payMethods .pay-btn'), function (x) {
          x.classList.toggle('active', x === b);
        });
      });
    });

    $('commQueryBtn').addEventListener('click', loadCommissions);    $('commExportBtn').addEventListener('click', function () {
      initCommDates();
      var from = $('commFrom').value || todayLocal();
      var to = $('commTo').value || from;
      downloadCsv('/api/commissions/export?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to),
        '提成_' + from.replace(/-/g, '') + '-' + to.replace(/-/g, '') + '.csv');
    });

    $('empAddBtn').addEventListener('click', addEmployee);
    $('empName').addEventListener('keydown', function (e) { if (e.key === 'Enter') addEmployee(); });

    /* 业绩查询 */
    $('bizMonth').addEventListener('change', function () {
      if (!this.value) return;
      var r = monthRange(this.value);
      $('bizFrom').value = r.from;
      $('bizTo').value = r.to;
      loadBusiness();
    });
    $('bizFrom').addEventListener('change', function () { $('bizMonth').value = ''; });
    $('bizTo').addEventListener('change', function () { $('bizMonth').value = ''; });
    $('bizQueryBtn').addEventListener('click', loadBusiness);
  })();

  /* ================= 启动 ================= */
  loadServices();
  loadMemberStats();
  ensureAddNotesField();
  loadEmployees();
})();
