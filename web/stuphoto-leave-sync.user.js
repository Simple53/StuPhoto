// ==UserScript==
// @name         学情考核助手 (StuPhoto) - 请销假自动同步插件
// @namespace    https://github.com/Simple53/StuPhoto
// @version      1.0.0
// @description  绕过浏览器跨域限制，直接复用当前浏览器校方登录态，配合学情考核助手实现每 6 小时自动静默拉取全量请销假记录（无需黑框、无需复制表格）。
// @author       Simple53
// @match        https://simple53.github.io/StuPhoto/*
// @match        https://simple53.github.io/StuPhoto
// @match        http://127.0.0.1:*/*
// @match        http://localhost:*/*
// @connect      ehallapp.nnu.edu.cn
// @grant        GM_xmlhttpRequest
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
      leaveType: String(row.LEAVE_TYPE_DISPLAY || row.LEAVE_TYPE || '事假').trim() || '事假',
      startAt: String(row.LEAVE_TIME || '').trim(),
      endAt: String(row.RETURN_TIME || '').trim(),
      destination: dest,
      summary: String(row.REASON || '').trim(),
      source: 'emap-userscript'
    };
  }

  function postEmapForm(path, params) {
    return new Promise((resolve, reject) => {
      const body = new URLSearchParams(params).toString();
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
        ontimeout() {
          reject(new Error('请求校方系统超时，请检查校园网或 VPN 连接'));
        },
        onerror() {
          reject(new Error('无法连接校方系统，请确认网络可达 ehallapp.nnu.edu.cn'));
        }
      });
    });
  }

  async function fetchPaginated(path, baseParams, dataKey, maxPages = 5, pageSize = 100) {
    const allRows = [];
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const json = await postEmapForm(path, {
        ...baseParams,
        pageSize: String(pageSize),
        pageNumber: String(pageNum)
      });
      if (String(json?.code) !== '0') break;
      const block = json?.datas?.[dataKey] || {};
      const rows = Array.isArray(block.rows) ? block.rows : [];
      if (!rows.length) break;
      allRows.push(...rows);
      const totalSize = Number(block.totalSize || allRows.length);
      if (allRows.length >= totalSize || rows.length < pageSize) break;
    }
    return allRows;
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

  async function syncAllLeaves(studentIds = [], days = 90) {
    const t0 = Date.now();
    const cleanIds = Array.isArray(studentIds)
      ? Array.from(new Set(studentIds.map(s => String(s || '').trim()).filter(Boolean)))
      : [];
    const safeDays = Math.max(7, Math.min(Number(days) || 90, 365));
    const since = new Date(Date.now() - safeDays * 86400000).toISOString().slice(0, 10);

    // 先快速探测登录态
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

    const tasks = [
      () => fetchPaginated(
        '/qljfw/sys/emapflow/*default/index/queryUserTasks.do',
        {
          taskType: 'NOTEND',
          appName: EMAP_APP_NAME,
          module: 'modules',
          page: 'review',
          action: 'getReviewData',
          '*order': '-CREATED_AT'
        },
        'queryUserTasks',
        5
      ),
      () => fetchPaginated(
        '/qljfw/sys/emapflow/*default/index/queryUserTasks.do',
        {
          taskType: 'NOTEND',
          nodeId: 'usertask1,usertask2,usertask3,usertask4',
          appName: EMAP_APP_NAME,
          module: 'modules',
          page: 'reviewxj',
          action: 'getCancelReviewData',
          '*order': '-CREATED_AT'
        },
        'queryUserTasks',
        5
      )
    ];

    if (cleanIds.length > 0) {
      const batchSize = 50;
      for (let i = 0; i < cleanIds.length; i += batchSize) {
        const batch = cleanIds.slice(i, i + batchSize);
        const qs = JSON.stringify([
          {
            name: 'USER_ID',
            caption: '学号',
            linkOpt: 'AND',
            builderList: 'cbl_m_List',
            builder: 'm_value_equal',
            value: batch.join(',')
          },
          {
            name: 'RETURN_TIME',
            caption: '返校时间',
            linkOpt: 'AND',
            builderList: 'cbl_Other',
            builder: 'moreEqual',
            value: since
          }
        ]);
        tasks.push(() => fetchPaginated(
          '/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do',
          {
            taskType: 'ALL_TASK',
            nodeId: '',
            appName: EMAP_APP_NAME,
            page: 'query',
            action: 'getQueryData',
            '*order': '-CREATED_AT',
            querySetting: qs
          },
          'queryObserveUserTasks',
          3
        ));
      }
    } else {
      const qs = JSON.stringify([
        {
          name: 'RETURN_TIME',
          caption: '返校时间',
          linkOpt: 'AND',
          builderList: 'cbl_Other',
          builder: 'moreEqual',
          value: since
        }
      ]);
      tasks.push(() => fetchPaginated(
        '/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do',
        {
          taskType: 'ALL_TASK',
          nodeId: '',
          appName: EMAP_APP_NAME,
          page: 'query',
          action: 'getQueryData',
          '*order': '-CREATED_AT',
          querySetting: qs
        },
        'queryObserveUserTasks',
        3
      ));
    }

    const [reviewRows, returnRows, ...queryBatches] = await runPool(tasks, 4);
    const queryRows = queryBatches.flat();

    const merged = new Map();
    const layers = [
      [queryRows, '#/query'],
      [reviewRows, '#/review'],
      [returnRows, '#/reviewxj']
    ];
    for (const [rows, route] of layers) {
      for (const r of rows) {
        const norm = normalizeRow(r, route);
        if (norm) merged.set(norm.id, norm);
      }
    }

    const records = Array.from(merged.values()).sort((a, b) =>
      String(b.startAt || '').localeCompare(String(a.startAt || ''))
    );
    const elapsedSec = Math.round(((Date.now() - t0) / 1000) * 100) / 100;
    const now = new Date();
    const syncedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;

    return {
      records,
      meta: {
        reviewCount: reviewRows.length,
        returnCount: returnRows.length,
        queryCount: queryRows.length,
        totalMerged: records.length,
        filteredByRoster: cleanIds.length > 0,
        rosterSize: cleanIds.length,
        elapsedSec,
        syncedAt,
        pluginVersion: PLUGIN_VERSION
      }
    };
  }

  function announceReady() {
    window.postMessage(
      { type: 'STUPHOTO_PLUGIN_READY', version: PLUGIN_VERSION },
      '*'
    );
  }

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const data = ev.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'STUPHOTO_PLUGIN_PING') {
      announceReady();
      return;
    }

    if (data.type === 'STUPHOTO_SYNC_REQUEST') {
      const requestId = data.requestId;
      try {
        const result = await syncAllLeaves(data.studentIds || [], data.days || 90);
        window.postMessage(
          {
            type: 'STUPHOTO_SYNC_RESPONSE',
            requestId,
            ok: true,
            records: result.records,
            meta: result.meta
          },
          '*'
        );
      } catch (err) {
        window.postMessage(
          {
            type: 'STUPHOTO_SYNC_RESPONSE',
            requestId,
            ok: false,
            code: err.code || 'SYNC_ERROR',
            error: err.message || '同步失败'
          },
          '*'
        );
      }
    }
  });

  announceReady();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceReady);
  }
})();
