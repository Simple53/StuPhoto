// ==UserScript==
// @name         学情考核助手 (StuPhoto) - 请销假自动同步插件
// @namespace    https://github.com/Simple53/StuPhoto
// @version      1.1.1
// @description  绕过浏览器跨域限制，直接复用当前主浏览器校方登录态与扩展，自动翻页拉取请假审核与销假审核全部记录并同步至工作电脑主机（支持 GitHub 自动更新）。
// @author       Simple53
// @match        https://simple53.github.io/StuPhoto/*
// @match        https://simple53.github.io/StuPhoto
// @match        http://127.0.0.1:*/*
// @match        http://localhost:*/*
// @match        https://ehallapp.nnu.edu.cn/qljfw/sys/lwNjnuStuLeaveManagement/*
// @connect      ehallapp.nnu.edu.cn
// @connect      127.0.0.1
// @connect      localhost
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
// @grant        GM_info
// @run-at       document-start
// @updateURL    https://simple53.github.io/StuPhoto/stuphoto-leave-sync.user.js
// @downloadURL  https://simple53.github.io/StuPhoto/stuphoto-leave-sync.user.js
// ==/UserScript==
(function () {
  'use strict';
  const PLUGIN_VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) ? GM_info.script.version : '1.0.0';
  const EMAP_ORIGIN = 'https://ehallapp.nnu.edu.cn';
  const EMAP_APP_NAME = 'lwNjnuStuLeaveManagement';
  const EMAP_REFERER = `${EMAP_ORIGIN}/qljfw/sys/${EMAP_APP_NAME}/index.do`;
  function normalizeStatus(rawLabel, route = '', flowStatus = '', leaveStatusDisplay = '') {
    const s = String(rawLabel || '').trim();
    const isReturnRoute = route === '#/reviewxj';
    if (s.includes('已销假')) return '已销假';
    if (s.includes('待销假')) return '待销假';
    if (['已驳回', '未通过', '已退回', '已撤回', '已追回', '追回', '驳回'].some(k => s.includes(k))) return '已驳回';
    if (s.includes('请假中') || s.includes('已离校')) return '请假中';
    if (isReturnRoute && (String(flowStatus) === '1' || s.includes('审核中') || s.includes('待办'))) return '待销假';
    if (['审核中', '待审批', '待审核', '待办'].some(k => s.includes(k))) return '待审批';
    if (['已完成', '已结束', '已批准', '已通过', '审核通过'].some(k => s.includes(k)) || s === '通过') {
      return String(leaveStatusDisplay).trim() === '是' ? '已销假' : '已批准';
    }
    if (String(leaveStatusDisplay).trim() === '是') return '已销假';
    return s || '校方状态未知';
  }
  function normalizeRow(row, route = '') {
    const rawLabel = String(
      row.FLOWSTATUSNAME || row.FLOWSTATUS_DISPLAY || row.TASKSTATUSNAME || ''
    ).trim();
    if (rawLabel === '草稿') return null;
    const studentNum = String(row.XSBH || row.USER_ID || '').trim();
    if (!studentNum) return null;
    const status = normalizeStatus(
      rawLabel,
      route,
      String(row.FLOWSTATUS || ''),
      String(row.LEAVE_STATUS_DISPLAY || '')
    );
    let dest = String(row.OUT_PLACE || row.DESTINATION || '').trim();
    if (!dest) {
      dest = [
        row.DES_PROVINCE_DISPLAY,
        row.DES_CITY_DISPLAY,
        row.DES_COUNTY_DISPLAY,
        row.DES_DEATIL
      ].map(v => String(v || '').trim()).filter(Boolean).join('');
    }
    const wid = String(row.WID || `emap_${studentNum}_${row.LEAVE_TIME || ''}`).trim();
    return {
      id: wid,
      studentNumber: studentNum,
      studentName: String(row.USER_NAME || '').trim(),
      status,
      flowLabel: rawLabel,
      leaveType: String(row.LEAVE_TYPE_DISPLAY || row.LEAVE_TYPE || '事假').trim() || '事假',
      startAt: String(row.LEAVE_TIME || '').trim(),
      endAt: String(row.RETURN_TIME || '').trim(),
      leaveLen: String(row.LEAVE_LEN || '').trim(),
      createdAt: String(row.CREATED_AT || '').trim(),
      dormitory: String(row.DORMITORY || '').trim(),
      phone: String(row.PHONE_NUMBER || '').trim(),
      proveAttr: String(row.PROVE_ATTR || '').trim(),
      opAttr: String(row.OP_ATTR || '').trim(),
      taskId: String(row.TASKID || '').trim(),
      nodeId: String(row.NODEID || '').trim(),
      defKey: String(row.DEFKEY || 'lwNjnuStuLeaveManagement.MainFlow').trim(),
      flowStatus: String(row.FLOWSTATUS != null ? row.FLOWSTATUS : '').trim(),
      leaveLenJudge: String(row.LEAVE_LEN_JUDGE != null ? row.LEAVE_LEN_JUDGE : '').trim(),
      isPush: String(row.IS_PUSH != null ? row.IS_PUSH : '').trim(),
      zbwid: String(row.ZBWID || '').trim(),
      recordKind: route === '#/reviewxj' ? 'return' : 'leave',
      destination: dest,
      summary: String(row.REASON || '').trim(),
      source: 'emap-userscript'
    };
  }
  function postEmapForm(path, params) {
    const body = new URLSearchParams(params).toString();
    // 若当前就在校方同源页面内，直接走浏览器原生 fetch（100% 自动携带 HttpOnly Cookie，不受插件跨域拦截）
    if (location.origin === EMAP_ORIGIN) {
      return fetch(EMAP_ORIGIN + path, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'Accept': 'application/json, text/javascript, */*; q=0.01'
        },
        body
      }).then(async (resp) => {
        const finalUrl = String(resp.url || '');
        if (resp.status === 401 || resp.status === 403 || finalUrl.includes('authserver')) {
          const err = new Error('校方登录态已过期，请刷新页面重新登录');
          err.code = 'LOGIN_REQUIRED';
          throw err;
        }
        if (resp.status >= 400) throw new Error(`校方接口返回 HTTP ${resp.status}`);
        const text = await resp.text();
        try { return JSON.parse(text); } catch (e) {
          const err = new Error('校方返回非 JSON（登录已失效或页面尚未就绪）');
          err.code = 'LOGIN_REQUIRED';
          throw err;
        }
      });
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: EMAP_ORIGIN + path,
        data: body,
        timeout: 25000,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'Accept': 'application/json, text/javascript, */*; q=0.01',
          'Origin': EMAP_ORIGIN,
          'Referer': EMAP_REFERER
        },
        onload(resp) {
          const finalUrl = String(resp.finalUrl || '');
          const text = String(resp.responseText || '');
          if (resp.status === 401 || resp.status === 403 || finalUrl.includes('authserver')) {
            const err = new Error('校方登录态已过期，请先打开校方页完成一次登录');
            err.code = 'LOGIN_REQUIRED';
            return reject(err);
          }
          if (resp.status >= 400) {
            return reject(new Error(`校方接口返回 HTTP ${resp.status}`));
          }
          try {
            const json = JSON.parse(text);
            resolve(json);
          } catch (e) {
            const err = new Error('校方登录态未就绪或已过期，请先在浏览器登录一次校方系统');
            err.code = 'LOGIN_REQUIRED';
            reject(err);
          }
        },
        ontimeout() { reject(new Error('请求校方系统超时，请检查校园网或 VPN 连接')); },
        onerror() { reject(new Error('无法连接校方系统，请确认网络可达 ehallapp.nnu.edu.cn')); }
      });
    });
  }
  async function postEmapFormWithRetry(path, params, onLog = null, retries = 3) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await postEmapForm(path, params);
      } catch (e) {
        const msg = String(e?.message || '');
        const isTransient = /HTTP (412|429|502|503|504)|超时/.test(msg);
        if (e?.code === 'LOGIN_REQUIRED' || !isTransient || attempt >= retries) throw e;
        const waitMs = 900 * (attempt + 1);
        try { if (onLog) onLog(`触发校方限流/临时错误 (${msg})，等待 ${Math.round(waitMs / 1000 * 10) / 10}s 后重试 (${attempt + 1}/${retries})...`); } catch (_) {}
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  async function fetchPaginated(label, path, baseParams, dataKey, maxPages = 25, pageSize = 2000, onLog = null) {
    const emit = (msg) => { try { if (onLog) onLog(msg); } catch (e) {} };
    const candidates = [pageSize, 500, 100].filter((v, i, a) => v <= pageSize && a.indexOf(v) === i);
    for (const ps of candidates) {
      let firstJson;
      const t1 = Date.now();
      emit(`[${label}] 请求第 1 页 (pageSize=${ps})...`);
      try {
        firstJson = await postEmapFormWithRetry(path, { ...baseParams, pageSize: String(ps), pageNumber: '1' }, emit, 3);
      } catch (e) {
        if (e && e.code === 'LOGIN_REQUIRED') throw e;
        emit(`[${label}] 第 1 页 (pageSize=${ps}) 失败：${e.message || e}，尝试更小分页...`);
        if (ps === 100) throw e;
        continue;
      }
      if (String(firstJson?.code) !== '0') {
        emit(`[${label}] 第 1 页 (pageSize=${ps}) 返回 code=${firstJson?.code}，尝试更小分页...`);
        continue;
      }
      const firstBlock = firstJson?.datas?.[dataKey] || {};
      const firstRows = Array.isArray(firstBlock.rows) ? firstBlock.rows : [];
      const totalSize = Number(firstBlock.totalSize || firstRows.length);
      if (!firstRows.length && totalSize > 0) {
        emit(`[${label}] 第 1 页空数据但 totalSize=${totalSize}，切换小分页重试...`);
        continue;
      }
      const allRows = [...firstRows];
      const effPs = firstRows.length || ps;
      const totalPages = Math.min(maxPages, Math.max(1, Math.ceil(totalSize / Math.max(1, effPs))));
      emit(`[${label}] 第 1/${totalPages} 页完成：${firstRows.length} 条 / 总计 ${totalSize} 条 (${Date.now() - t1}ms)`);
      if (allRows.length >= totalSize || firstRows.length < ps || totalPages <= 1) return allRows;
      // 其余分页限速并发（并发=3），避免触发校方 HTTP 412 防火墙限流
      const restPages = [];
      for (let p = 2; p <= totalPages; p++) restPages.push(p);
      emit(`[${label}] 启动拉取剩余 ${restPages.length} 页 (并发=3)...`);
      let done = 1;
      const pageTasks = restPages.map((pageNum) => async () => {
        const tp = Date.now();
        await new Promise(r => setTimeout(r, 120));
        const json = await postEmapFormWithRetry(path, { ...baseParams, pageSize: String(ps), pageNumber: String(pageNum) }, emit, 3);
        const rows = (String(json?.code) === '0' && Array.isArray(json?.datas?.[dataKey]?.rows)) ? json.datas[dataKey].rows : [];
        done++;
        emit(`[${label}] 第 ${pageNum}/${totalPages} 页完成 (${rows.length} 条, ${Date.now() - tp}ms, 进度 ${done}/${totalPages})`);
        return rows;
      });
      const restRows = await runPool(pageTasks, 3);
      for (const arr of restRows) allRows.push(...arr);
      emit(`[${label}] 全部完成，累计 ${allRows.length} 条`);
      return allRows;
    }
    return [];
  }
  async function runPool(tasks, concurrency = 4) {
    const results = new Array(tasks.length);
    let cursor = 0;
    async function worker() {
      while (cursor < tasks.length) {
        const idx = cursor++;
        results[idx] = await tasks[idx]();
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
    return results;
  }
  async function syncAllLeaves(studentIds = [], days = 90, onLog = null) {
    const t0 = Date.now();
    const emit = (msg) => {
      try {
        console.log(`[StuPhoto v${PLUGIN_VERSION}] ${msg}`);
        if (onLog) onLog(msg);
      } catch (e) {}
    };
    const cleanIds = Array.isArray(studentIds)
      ? Array.from(new Set(studentIds.map(s => String(s || '').trim()).filter(Boolean)))
      : [];
    emit(`开始同步（脚本 v${PLUGIN_VERSION}，探测登录态...）`);
    const probe = await postEmapForm('/qljfw/sys/emapflow/*default/index/queryUserTasks.do', {
      taskType: 'NOTEND',
      appName: EMAP_APP_NAME,
      module: 'modules',
      page: 'review',
      action: 'getReviewData',
      '*order': '-CREATED_AT',
      pageSize: '1',
      pageNumber: '1'
    });
    if (String(probe?.code) !== '0') {
      const err = new Error('校方登录态未就绪，请先打开校方页完成一次登录');
      err.code = 'LOGIN_REQUIRED';
      throw err;
    }
    emit(`登录态有效 (${Date.now() - t0}ms)，并发拉取 4 个分类（请假待办 / 请假已办 / 销假待办 / 销假已办）...`);
    const tasks = [
      () => fetchPaginated('请假待办', '/qljfw/sys/emapflow/*default/index/queryUserTasks.do', { taskType: 'NOTEND', appName: EMAP_APP_NAME, module: 'modules', page: 'review', action: 'getReviewData', '*order': '-CREATED_AT' }, 'queryUserTasks', 25, 2000, emit),
      () => fetchPaginated('请假已办', '/qljfw/sys/emapflow/*default/index/queryUserTasks.do', { taskType: 'ENDED', appName: EMAP_APP_NAME, module: 'modules', page: 'review', action: 'getReviewData', '*order': '-CREATED_AT' }, 'queryUserTasks', 25, 2000, emit),
      () => fetchPaginated('销假待办', '/qljfw/sys/emapflow/*default/index/queryUserTasks.do', { taskType: 'NOTEND', nodeId: 'usertask1,usertask2,usertask3,usertask4', appName: EMAP_APP_NAME, module: 'modules', page: 'reviewxj', action: 'getCancelReviewData', '*order': '-CREATED_AT' }, 'queryUserTasks', 25, 2000, emit),
      () => fetchPaginated('销假已办', '/qljfw/sys/emapflow/*default/index/queryUserTasks.do', { taskType: 'ENDED', nodeId: 'usertask1,usertask2,usertask3,usertask4', appName: EMAP_APP_NAME, module: 'modules', page: 'reviewxj', action: 'getCancelReviewData', '*order': '-CREATED_AT' }, 'queryUserTasks', 25, 2000, emit)
    ];
    const [ltRows, ldRows, rtRows, rdRows] = await runPool(tasks, 2);
    emit(`正在合并去重（请假待办 ${ltRows.length} · 请假已办 ${ldRows.length} · 销假待办 ${rtRows.length} · 销假已办 ${rdRows.length}）...`);
    const merged = new Map();
    const layers = [[ldRows, '#/review', '请假已办'], [rdRows, '#/reviewxj', '销假已办'], [ltRows, '#/review', '请假待办'], [rtRows, '#/reviewxj', '销假待办']];
    for (const [rows, route, bucket] of layers) {
      for (const r of rows) {
        const norm = normalizeRow(r, route);
        if (!norm) continue;
        const key = `${norm.id}_${norm.recordKind}`;
        merged.set(key, { ...norm, id: key, rawWid: norm.id, taskBucket: bucket });
      }
    }
    const records = Array.from(merged.values()).sort((a, b) => {
      const ta = String(a.taskBucket || '').includes('待办') ? 1 : 0;
      const tb = String(b.taskBucket || '').includes('待办') ? 1 : 0;
      if (ta !== tb) return tb - ta;
      return String(b.createdAt || b.startAt || '').localeCompare(String(a.createdAt || a.startAt || ''));
    });
    const elapsedSec = Math.round(((Date.now() - t0) / 1000) * 100) / 100;
    const now = new Date();
    const syncedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    emit(`拉取完成：共 ${records.length} 条记录，耗时 ${elapsedSec}s`);
    return {
      records,
      meta: {
        leaveTodoCount: ltRows.length,
        leaveDoneCount: ldRows.length,
        returnTodoCount: rtRows.length,
        returnDoneCount: rdRows.length,
        reviewCount: ltRows.length + ldRows.length,
        returnCount: rtRows.length + rdRows.length,
        queryCount: 0,
        totalMerged: records.length,
        filteredByRoster: cleanIds.length > 0,
        rosterSize: cleanIds.length,
        elapsedSec,
        syncedAt,
        pluginVersion: PLUGIN_VERSION
      }
    };
  }
  function gmJsonRequest(method, url, headers = {}, body = undefined, timeout = 8000) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, headers, data: body, timeout,
        onload(resp) {
          try { resolve({ ok: resp.status >= 200 && resp.status < 300, status: resp.status, data: JSON.parse(resp.responseText || '{}') }); }
          catch (e) { resolve({ ok: false, status: resp.status, data: {} }); }
        },
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout'))
      });
    });
  }
  function readAllEmapCookies() {
    return new Promise((resolve) => {
      if (typeof GM_cookie !== 'undefined' && typeof GM_cookie.list === 'function') {
        try {
          GM_cookie.list({ url: EMAP_ORIGIN + '/qljfw/' }, (cookies, err) => {
            if (!err && Array.isArray(cookies) && cookies.length) {
              return resolve(cookies.map(c => `${c.name}=${c.value}`).join('; '));
            }
            resolve(document.cookie || '');
          });
          return;
        } catch (e) {}
      }
      resolve(document.cookie || '');
    });
  }
  async function pushResultToLocalHost(result, cookieStr = '') {
    try {
      const boot = await gmJsonRequest('GET', 'http://127.0.0.1:4176/bootstrap', {}, undefined, 2500);
      if (!boot.ok || !boot.data || !boot.data.token) {
        return { ok: false, reason: '本机同步主机未启动 (127.0.0.1:4176)' };
      }
      const res = await gmJsonRequest(
        'POST',
        'http://127.0.0.1:4176/api/leaves/push-cache',
        { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + boot.data.token },
        JSON.stringify({ records: result.records, meta: result.meta, cookie: cookieStr }),
        12000
      );
      if (!res.ok) {
        const hint = res.status === 404
          ? '本机同步主机版本过旧 (HTTP 404)，请关闭旧黑框后重启「启动请销假自动同步.bat」'
          : (res.data?.error || `主机返回 HTTP ${res.status}`);
        return { ok: false, reason: hint };
      }
      return { ok: true, hostLoggedIn: Boolean(res.data?.loggedIn) };
    } catch (e) {
      return { ok: false, reason: '未检测到本机同步主机 (127.0.0.1:4176)' };
    }
  }
  function showCornerNotice(text) {
    try {
      const id = 'stuphoto-sync-pill';
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;padding:8px 14px;border-radius:8px;background:#1e293b;color:#ffffff;font-size:12.5px;font-family:system-ui,-apple-system,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.18);transition:opacity 300ms ease;';
        document.body.appendChild(el);
      }
      el.textContent = text;
      el.style.opacity = '1';
      setTimeout(() => { if (el) el.style.opacity = '0'; }, 3600);
    } catch (e) {}
  }
  async function listAttachmentsViaGm(tokens = []) {
    const out = [];
    const seen = new Set();
    for (const rawTk of tokens) {
      const tk = String(rawTk || '').trim();
      if (!tk) continue;
      try {
        const res = await postEmapForm('/qljfw/sys/emapcomponent/file/getUploadedAttachment.do', { fileToken: tk });
        let arr = res?.items || res?.datas || res?.data || [];
        if (arr && !Array.isArray(arr)) arr = arr.rows || arr.items || [];
        for (const it of (Array.isArray(arr) ? arr : [])) {
          let fid = String(it.fileId || it.wid || it.id || '').trim();
          if (!fid) {
            const m = String(it.fileUrl || it.url || '').match(/getAttachmentFile\/([^/.?]+)\.do/);
            if (m) fid = m[1];
          }
          if (!fid || seen.has(fid)) continue;
          seen.add(fid);
          const name = String(it.name || it.fileName || `${fid}.jpg`).trim();
          out.push({ fileId: fid, name, token: tk, isImage: /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) });
        }
      } catch (e) {
        if (e && e.code === 'LOGIN_REQUIRED') throw e;
      }
    }
    return out;
  }
  function fetchAttachmentDataUrlViaGm(fileId) {
    return new Promise((resolve, reject) => {
      const fid = String(fileId || '').replace(/[^A-Za-z0-9_\-]/g, '');
      if (!fid) return reject(new Error('附件 ID 无效'));
      GM_xmlhttpRequest({
        method: 'GET',
        url: `${EMAP_ORIGIN}/qljfw/sys/emapcomponent/file/getAttachmentFile/${fid}.do?callerApp=${EMAP_APP_NAME}`,
        responseType: 'blob',
        timeout: 25000,
        headers: { 'Referer': EMAP_REFERER },
        onload(resp) {
          if (resp.status >= 400 || String(resp.finalUrl || '').includes('authserver')) {
            const err = new Error('校方登录态已过期');
            err.code = 'LOGIN_REQUIRED';
            return reject(err);
          }
          const blob = resp.response;
          if (!blob) return reject(new Error('附件内容为空'));
          const reader = new FileReader();
          reader.onloadend = () => resolve({ dataUrl: String(reader.result || ''), mime: blob.type || 'application/octet-stream' });
          reader.onerror = () => reject(new Error('读取附件失败'));
          reader.readAsDataURL(blob);
        },
        onerror: () => reject(new Error('附件下载失败')),
        ontimeout: () => reject(new Error('附件下载超时'))
      });
    });
  }
  if (location.hostname === 'ehallapp.nnu.edu.cn') {
    const mountEmapSyncPill = () => {
      if (document.getElementById('stuphoto-sync-pill')) return;
      const wrap = document.createElement('div');
      wrap.id = 'stuphoto-sync-pill';
      wrap.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;max-width:340px;padding:9px 13px;border-radius:8px;background:#0f172a;color:#ffffff;font-size:12px;line-height:1.45;cursor:pointer;font-family:system-ui,-apple-system,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.22);';
      wrap.textContent = `StuPhoto v${PLUGIN_VERSION} 准备同步...`;
      let running = false;
      const runSync = async () => {
        if (running) return false;
        running = true;
        wrap.style.background = '#1e293b';
        wrap.textContent = 'StuPhoto：正在翻页拉取请假与销假记录...';
        try {
          const result = await syncAllLeaves([], 90, (msg) => {
            wrap.textContent = msg;
          });
          wrap.textContent = `已拉取 ${result.records.length} 条（请假 ${result.meta.reviewCount} / 销假 ${result.meta.returnCount}），正在推送本机主机...`;
          const ck = await readAllEmapCookies();
          const pushRes = await pushResultToLocalHost(result, ck);
          if (pushRes.ok) {
            wrap.style.background = '#065f46';
            wrap.textContent = `✓ 已同步 ${result.records.length} 条（请假 ${result.meta.reviewCount} · 销假 ${result.meta.returnCount}）${pushRes.hostLoggedIn ? ' · 主机会话已续期' : ' · 主机缓存已更新'}（点击重推）`;
          } else {
            wrap.style.background = '#1e40af';
            wrap.textContent = `✓ 已读取 ${result.records.length} 条（${pushRes.reason}，回 GitHub 网页可直接同步）`;
          }
          return true;
        } catch (e) {
          wrap.style.background = '#991b1b';
          wrap.textContent = `同步失败：${e?.message || '未知错误'}（点击重试）`;
          return false;
        } finally {
          running = false;
        }
      };
      wrap.onclick = () => runSync();
      document.body.appendChild(wrap);
      setTimeout(async () => {
        const ok = await runSync();
        if (!ok) setTimeout(() => runSync(), 5000);
      }, 1500);
    };
    if (document.readyState === 'complete') mountEmapSyncPill();
    else window.addEventListener('load', mountEmapSyncPill);
    return;
  }
  function announceReady() {
    window.postMessage({ type: 'STUPHOTO_PLUGIN_READY', version: PLUGIN_VERSION }, '*');
  }
  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'STUPHOTO_PLUGIN_PING') { announceReady(); return; }
    if (data.type === 'STUPHOTO_SYNC_REQUEST') {
      const requestId = data.requestId;
      try {
        const result = await syncAllLeaves(data.studentIds || [], data.days || 90, (msg) => {
          window.postMessage({ type: 'STUPHOTO_SYNC_PROGRESS', requestId, message: msg }, '*');
        });
        pushResultToLocalHost(result, '').catch(() => {});
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: true, records: result.records, meta: result.meta }, '*');
      } catch (err) {
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: false, code: err.code || 'SYNC_ERROR', error: err.message || '同步失败' }, '*');
      }
      return;
    }
    if (data.type === 'STUPHOTO_ATT_LIST_REQUEST') {
      const requestId = data.requestId;
      try {
        const items = await listAttachmentsViaGm(data.tokens || []);
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: true, items }, '*');
      } catch (err) {
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: false, code: err.code || 'ATT_ERROR', error: err.message || '附件列表获取失败' }, '*');
      }
      return;
    }
    if (data.type === 'STUPHOTO_ATT_FILE_REQUEST') {
      const requestId = data.requestId;
      try {
        const file = await fetchAttachmentDataUrlViaGm(data.fileId);
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: true, ...file }, '*');
      } catch (err) {
        window.postMessage({ type: 'STUPHOTO_SYNC_RESPONSE', requestId, ok: false, code: err.code || 'ATT_ERROR', error: err.message || '附件加载失败' }, '*');
      }
    }
  });
  announceReady();
  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', announceReady); }
})();
