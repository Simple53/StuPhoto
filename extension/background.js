const EMAP_ORIGIN = 'https://ehallapp.nnu.edu.cn';
const EMAP_APP_NAME = 'lwNjnuStuLeaveManagement';
const DEFAULT_ENTRY_URL = `${EMAP_ORIGIN}/qljfw/sys/${EMAP_APP_NAME}/index.do#/review`;

function normalizeEmapStatus(rawLabel, route = '', flowStatus = '', leaveStatusDisplay = '') {
  const s = String(rawLabel || '').trim();
  const isReturnRoute = route === '#/reviewxj';
  if (s.includes('已销假')) return '已销假';
  if (s.includes('待销假')) return '待销假';
  if (/(已驳回|未通过|已退回|已撤回|已追回|追回|驳回)/.test(s)) return '已驳回';
  if (s.includes('请假中') || s.includes('已离校')) return '请假中';
  if (isReturnRoute && (String(flowStatus) === '1' || s.includes('审核中') || s.includes('待办'))) return '待销假';
  if (/(审核中|待审批|待审核|待办)/.test(s)) return '待审批';
  if (/(已完成|已结束|已批准|已通过|审核通过)/.test(s) || s === '通过') {
    return String(leaveStatusDisplay).trim() === '是' ? '已销假' : '已批准';
  }
  if (String(leaveStatusDisplay).trim() === '是') return '已销假';
  return s || '校方状态未知';
}

function normalizeEmapRow(row, route = '') {
  const rawLabel = String(
    row.FLOWSTATUSNAME || row.FLOWSTATUS_DISPLAY || row.TASKSTATUSNAME || ''
  ).trim();
  if (rawLabel === '草稿') return null;

  const studentNumber = String(row.XSBH || row.USER_ID || '').trim();
  if (!studentNumber) return null;

  const status = normalizeEmapStatus(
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
  const id = String(row.WID || `emap_${studentNumber}_${row.LEAVE_TIME || ''}`).trim();
  return {
    id,
    studentNumber,
    studentName: String(row.USER_NAME || '').trim(),
    status,
    leaveType: String(row.LEAVE_TYPE_DISPLAY || row.LEAVE_TYPE || '事假').trim() || '事假',
    startAt: String(row.LEAVE_TIME || '').trim(),
    endAt: String(row.RETURN_TIME || '').trim(),
    destination: dest,
    summary: String(row.REASON || '').trim(),
    source: 'emap-ext'
  };
}

async function postEmapForm(path, params) {
  const resp = await fetch(EMAP_ORIGIN + path, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json, text/javascript, */*; q=0.01'
    },
    body: new URLSearchParams(params).toString()
  });
  const ctype = resp.headers.get('content-type') || '';
  if (resp.status === 401 || resp.status === 403 || (resp.url && resp.url.includes('authserver')) || !ctype.toLowerCase().includes('json')) {
    const err = new Error('LOGIN_REQUIRED');
    err.code = 'LOGIN_REQUIRED';
    throw err;
  }
  if (!resp.ok) {
    throw new Error(`校方接口返回 HTTP ${resp.status}`);
  }
  return await resp.json();
}

async function probeLoggedIn() {
  try {
    const res = await postEmapForm('/qljfw/sys/emapflow/*default/index/queryUserTasks.do', {
      taskType: 'NOTEND',
      appName: EMAP_APP_NAME,
      module: 'modules',
      page: 'review',
      action: 'getReviewData',
      '*order': '-CREATED_AT',
      pageSize: '1',
      pageNumber: '1'
    });
    return String(res?.code) === '0';
  } catch (e) {
    return false;
  }
}

async function fetchPaginated(path, baseParams, dataKey, maxPages = 5, pageSize = 100) {
  const allRows = [];
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    const res = await postEmapForm(path, {
      ...baseParams,
      pageSize: String(pageSize),
      pageNumber: String(pageNum)
    });
    if (String(res?.code) !== '0') break;
    const block = res?.datas?.[dataKey] || {};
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
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

async function syncAllLeaves(studentIds = [], days = 90) {
  const loggedIn = await probeLoggedIn();
  if (!loggedIn) {
    const err = new Error('浏览器尚未登录校方请销假系统，请先点击「打开校方登录」');
    err.code = 'LOGIN_REQUIRED';
    throw err;
  }

  const t0 = Date.now();
  const cleanIds = Array.isArray(studentIds)
    ? studentIds.map(s => String(s || '').trim()).filter(Boolean)
    : [];
  const d = new Date(Date.now() - Math.max(7, Math.min(Number(days) || 90, 365)) * 86400000);
  const since = d.toISOString().slice(0, 10);

  const tasks = [
    () => fetchPaginated('/qljfw/sys/emapflow/*default/index/queryUserTasks.do', {
      taskType: 'NOTEND',
      appName: EMAP_APP_NAME,
      module: 'modules',
      page: 'review',
      action: 'getReviewData',
      '*order': '-CREATED_AT'
    }, 'queryUserTasks', 5),
    () => fetchPaginated('/qljfw/sys/emapflow/*default/index/queryUserTasks.do', {
      taskType: 'NOTEND',
      nodeId: 'usertask1,usertask2,usertask3,usertask4',
      appName: EMAP_APP_NAME,
      module: 'modules',
      page: 'reviewxj',
      action: 'getCancelReviewData',
      '*order': '-CREATED_AT'
    }, 'queryUserTasks', 5)
  ];

  if (cleanIds.length) {
    for (let i = 0; i < cleanIds.length; i += 50) {
      const batch = cleanIds.slice(i, i + 50);
      const qs = JSON.stringify([
        { name: 'USER_ID', caption: '学号', linkOpt: 'AND', builderList: 'cbl_m_List', builder: 'm_value_equal', value: batch.join(',') },
        { name: 'RETURN_TIME', caption: '返校时间', linkOpt: 'AND', builderList: 'cbl_Other', builder: 'moreEqual', value: since }
      ]);
      tasks.push(() => fetchPaginated('/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do', {
        taskType: 'ALL_TASK',
        nodeId: '',
        appName: EMAP_APP_NAME,
        page: 'query',
        action: 'getQueryData',
        '*order': '-CREATED_AT',
        querySetting: qs
      }, 'queryObserveUserTasks', 3));
    }
  } else {
    const qs = JSON.stringify([
      { name: 'RETURN_TIME', caption: '返校时间', linkOpt: 'AND', builderList: 'cbl_Other', builder: 'moreEqual', value: since }
    ]);
    tasks.push(() => fetchPaginated('/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do', {
      taskType: 'ALL_TASK',
      nodeId: '',
      appName: EMAP_APP_NAME,
      page: 'query',
      action: 'getQueryData',
      '*order': '-CREATED_AT',
      querySetting: qs
    }, 'queryObserveUserTasks', 3));
  }

  const results = await runPool(tasks, 4);
  const reviewRows = results[0] || [];
  const returnRows = results[1] || [];
  const queryRows = results.slice(2).flat();

  const merged = new Map();
  for (const [rows, route] of [[queryRows, '#/query'], [reviewRows, '#/review'], [returnRows, '#/reviewxj']]) {
    for (const r of rows) {
      const norm = normalizeEmapRow(r, route);
      if (norm) merged.set(norm.id, norm);
    }
  }

  const records = Array.from(merged.values()).sort((a, b) => String(b.startAt || '').localeCompare(String(a.startAt || '')));
  const now = new Date();
  const syncedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  return {
    records,
    meta: {
      reviewCount: reviewRows.length,
      returnCount: returnRows.length,
      queryCount: queryRows.length,
      totalMerged: records.length,
      elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
      syncedAt
    }
  };
}

async function clearSchoolCookies() {
  const cookies = await chrome.cookies.getAll({ domain: 'ehallapp.nnu.edu.cn' });
  for (const c of cookies) {
    const scheme = c.secure ? 'https://' : 'http://';
    const host = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
    await chrome.cookies.remove({ url: `${scheme}${host}${c.path || '/'}`, name: c.name }).catch(() => {});
  }
  return { cleared: cookies.length };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      const action = msg?.action;
      const payload = msg?.payload || {};
      if (action === 'CHECK_STATUS') {
        const loggedIn = await probeLoggedIn();
        sendResponse({ ok: true, data: { online: true, loggedIn, extVersion: '1.0.0' } });
        return;
      }
      if (action === 'OPEN_LOGIN') {
        const target = typeof payload.entryUrl === 'string' && payload.entryUrl.startsWith('https://')
          ? payload.entryUrl
          : DEFAULT_ENTRY_URL;
        await chrome.tabs.create({ url: target, active: true });
        sendResponse({ ok: true, data: { opened: true } });
        return;
      }
      if (action === 'SYNC_LEAVES') {
        const res = await syncAllLeaves(payload.studentIds || [], payload.days || 90);
        sendResponse({ ok: true, data: res });
        return;
      }
      if (action === 'CLEAR_SESSION') {
        const res = await clearSchoolCookies();
        sendResponse({ ok: true, data: res });
        return;
      }
      sendResponse({ ok: false, error: '未知操作' });
    } catch (e) {
      sendResponse({
        ok: false,
        code: e?.code || undefined,
        error: e?.message || '同步失败'
      });
    }
  })();
  return true;
});
