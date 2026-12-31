/* ==========================================================
   学情考核助手 (StuPhoto) - 核心逻辑引擎
   纯本地离线 · 零后端 · 零 AI · 零数据上传
   ========================================================== */
(function () {
  'use strict';
  const APP_VERSION = '0.0.4';
  const BUILD_REVISION = '0.0.4-r14';
  const GITHUB_REPO = 'Simple53/StuPhoto';
  const DEFAULT_NNU_EMAP_URL = 'https://ehallapp.nnu.edu.cn/qljfw/sys/lwNjnuStuLeaveManagement/index.do#/review';
  const STORAGE_KEY_LEAVE_AUTH_ENC = 'StuPhoto_leave_auth_enc_v1';
  const AUTH_KEY_IDB_NAME = 'StuPhotoAuthKeyStore';
  const STORAGE_KEY_CONFIG = 'StuPhoto_config_v1';
  const STORAGE_KEY_USER = 'StuPhoto_userStore_v1';
  const STORAGE_KEY_SESSION_DRAFT = 'StuPhoto_activeSessionDraft_v1';
  const STORAGE_KEY_LAST_UPDATE_CHECK = 'StuPhoto_lastUpdateCheckAt';
  const IDB_NAME = 'StuPhotoDB';
  const IDB_VERSION = 1;
  const STANDARD_FIELDS = [
    { key: 'name', label: '姓名', defaultOn: true, optional: false, binary: false },
    { key: 'studentId', label: '学号', defaultOn: false, optional: false, binary: false },
    { key: 'gender', label: '性别', defaultOn: false, optional: true, binary: true, choices: ['男', '女'] },
    { key: 'major', label: '专业', defaultOn: true, optional: true, binary: false },
    { key: 'nativePlace', label: '籍贯（省份）', defaultOn: true, optional: true, binary: false },
    { key: 'hukou', label: '户口（省份）', defaultOn: true, optional: true, binary: false },
    { key: 'isKeyConcern', label: '是否重点关注', defaultOn: true, optional: true, binary: true, choices: ['是', '否'] },
    { key: 'isFinanciallyNeedy', label: '是否困难生', defaultOn: true, optional: true, binary: true, choices: ['是', '否'] },
    { key: 'phone', label: '手机号', defaultOn: false, optional: true, binary: false }
  ];
  const DEFAULT_QUIZ_FIELDS = STANDARD_FIELDS.filter(f => f.defaultOn).map(f => f.key);
  const CHINA_PROVINCES = [
    '北京', '天津', '上海', '重庆',
    '河北', '山西', '辽宁', '吉林', '黑龙江',
    '江苏', '浙江', '安徽', '福建', '江西', '山东',
    '河南', '湖北', '湖南', '广东', '海南',
    '四川', '贵州', '云南', '陕西', '甘肃', '青海', '台湾',
    '内蒙古', '广西', '西藏', '宁夏', '新疆', '香港', '澳门'
  ];
  let dbInstance = null;
  let allStudents = [];
  let studentById = new Map();
  let packMeta = { packName: '', importedAt: '', count: 0, availableFields: [], customFields: [] };
  let appConfig = {
    theme: 'light',
    preferredMode: 'quiz',       // 'quiz' | 'flash' | 'write'
    practiceBatch: 20,           // 首页每次练习人数（0=全部）
    practiceOrder: 'random',     // 'random' | 'sequential'
    quizSubmitMode: 'perItem',   // 'perItem' | 'round'
    reinforceScroll: false,      // 反复强化：选答案后是否自动跳回顶部照片
    useSimulatedNames: true,     // 加入相似模拟假姓名增加难度
    quizFields: [...DEFAULT_QUIZ_FIELDS],
    flashFields: null,           // null = 全部可用字段；数组 = 用户自定义的背题显示字段
    autoSubmitQuiz: false,
    wrongReviewMode: 'normal',   // 'normal' | 'errorRate' | 'ebbinghaus'
    favReviewMode: 'normal',     // 'normal' | 'ebbinghaus'
    reviewStudyMode: 'quiz',     // 'quiz' | 'flash' | 'write'
    wrongBatchSize: 20,
    favBatchSize: 20,
    examCount: 20,
    dailyAutoBackup: true,
    autoCheckUpdate: true,
    settingsSubTab: 'practice',
    leaveGateway: { baseUrl: '', listPath: '/leaves' }
  };
  let userStore = createEmptyUserStore();
  let leaveRecords = [];          // 持久化在 IndexedDB kv('leaveRecords')
  let presenceOverrides = {};     // 手动覆盖学生在校状态，持久化在 IndexedDB kv('presenceOverrides')，不被同步覆盖
  let leaveSessionToken = '';     // 内存态网关 Token（可由 AES-GCM 加密持久化）
  let leaveEmapEntryUrl = DEFAULT_NNU_EMAP_URL;
  let leaveAuthSavedAt = '';
  let leaveConnectMode = 'emap';  // 'emap' | 'gateway'
  let leaveSubView = 'presence';  // 'presence' | 'records'
  let leaveFilterKey = 'ALL';     // 'ALL' | '逾期待核' | '待核销' | '请假中' | '假期内' | '需核实' | '在校'
  let leaveLastSyncText = '';
  let currentBottomTab = 'home';
  let currentWrongSubTab = 'all'; // 'all' | 'fav'
  let clearDataStep = 0;
  let latestReleaseInfo = null;
  let lastExamWrongIds = [];
  let quickCsvFile = null;
  let quickPhotoFiles = [];
  let quickZipFiles = [];
  let currentDetailStudentId = null;
  let pendingPackImport = null;
  let calendarViewYear = new Date().getFullYear();
  let calendarViewMonth = new Date().getMonth(); // 0-11
  let calendarSelectedDate = todayStr();
  let activeSession = null;
  let quizTimerHandle = null;
  let touchStartX = 0;
  let touchStartY = 0;
  function createEmptyUserStore() {
    return {
      roundIndex: 1,
      roundPracticed: {},        // sid -> { ok, ts }
      studentStats: {},          // sid -> { attempts, correct, wrong, lastAt, fieldStats: { k: { attempts, correct } } }
      fieldTotals: {},           // fieldKey -> { attempts, correct }
      wrongSet: {},              // sid -> { addedAt, wrongCount }
      favorites: {},             // sid -> ts
      ebbinghausWrong: {},       // sid -> { reviewCount, lastReviewAt, firstWrongAt }
      ebbinghausFav: {},         // sid -> { reviewCount, lastReviewAt }
      unfinishedSessions: {},    // sessKey -> { ids, index, studyMode }
      examHistory: [],           // [{ id, title, ts, total, correct, rate, durationSec, fieldRates, wrongIds }]
      checkins: [],              // ['YYYY-MM-DD', ...]
      dailyCounts: {}            // 'YYYY-MM-DD' -> number（当日识记/答题人次）
    };
  }
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  let toastTimer = null;
  function showToast(msg, duration = 2200) {
    const el = document.getElementById('toastBox');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), duration);
  }
  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('active');
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('active');
  }
  function getAllFieldDefs() {
    const extras = Array.isArray(packMeta.customFields)
      ? packMeta.customFields.map(c => ({ key: c.key, label: c.label, defaultOn: false, optional: true, binary: false }))
      : [];
    return [...STANDARD_FIELDS, ...extras];
  }
  function getFieldLabel(key) {
    const f = getAllFieldDefs().find(x => x.key === key);
    return f ? f.label : key;
  }
  function hasFieldInBank(fieldKey) {
    if (!allStudents.length) return true;
    const metaFields = Array.isArray(packMeta.availableFields) ? packMeta.availableFields : [];
    if (metaFields.length > 0 && metaFields.includes(fieldKey)) { if (allStudents.some(s => String(s[fieldKey] || '').trim() !== '')) return true; }
    return allStudents.some(s => String(s[fieldKey] || '').trim() !== '');
  }
  function getEffectiveQuizFields(student = null) {
    const allDefs = getAllFieldDefs();
    let selected = Array.isArray(appConfig.quizFields) && appConfig.quizFields.length
      ? appConfig.quizFields
      : DEFAULT_QUIZ_FIELDS;
    selected = selected.filter(k => allDefs.some(f => f.key === k));
    if (student) {
      selected = selected.filter(k => String(student[k] || '').trim() !== '');
    } else if (allStudents.length > 0) { selected = selected.filter(k => hasFieldInBank(k)); }
    if (!selected.length) selected = ['name'];
    return selected;
  }
  function getEffectiveFlashFields(student = null) {
    const allDefs = getAllFieldDefs();
    let selected = Array.isArray(appConfig.flashFields) && appConfig.flashFields.length
      ? appConfig.flashFields
      : allDefs.map(f => f.key);
    selected = selected.filter(k => allDefs.some(f => f.key === k));
    if (student) {
      selected = selected.filter(k => String(student[k] || '').trim() !== '');
    } else if (allStudents.length > 0) { selected = selected.filter(k => hasFieldInBank(k)); }
    if (!selected.length) selected = ['name'];
    return selected;
  }
  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (dbInstance) return resolve(dbInstance);
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('students')) {
          db.createObjectStore('students', { keyPath: 'studentId' });
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
      };
      req.onsuccess = (e) => { dbInstance = e.target.result; resolve(dbInstance); };
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGetKv(key) {
    const db = await openDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => resolve(null);
    });
  }
  async function idbSetKv(key, value) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put({ key, value });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbLoadAllStudents() {
    const db = await openDatabase();
    return new Promise((resolve) => {
      const tx = db.transaction('students', 'readonly');
      const req = tx.objectStore('students').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }
  async function idbSaveStudents(studentsList, mode = 'replace') {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('students', 'readwrite');
      const store = tx.objectStore('students');
      if (mode === 'replace') { store.clear(); }
      studentsList.forEach(s => {
        if (s && s.studentId) { store.put(s); }
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbClearStudents() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['students', 'kv'], 'readwrite');
      tx.objectStore('students').clear();
      tx.objectStore('kv').delete('packMeta');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  function loadLocalStorageState() {
    try {
      const rawCfg = localStorage.getItem(STORAGE_KEY_CONFIG);
      if (rawCfg) {
        appConfig = Object.assign({}, appConfig, JSON.parse(rawCfg));
      }
    } catch (e) {}
    try {
      const rawUser = localStorage.getItem(STORAGE_KEY_USER);
      if (rawUser) { userStore = Object.assign(createEmptyUserStore(), JSON.parse(rawUser)); }
    } catch (e) {}
  }
  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(appConfig));
    } catch (e) {}
  }
  function saveUserStore() {
    try {
      localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(userStore));
    } catch (e) {}
    scheduleDailyAutoBackup();
  }
  function hasAnyUserProgress(store = userStore) {
    if (!store) return false;
    return (
      Object.keys(store.studentStats || {}).length > 0 ||
      Object.keys(store.wrongSet || {}).length > 0 ||
      Object.keys(store.favorites || {}).length > 0 ||
      (store.examHistory || []).length > 0 ||
      (store.checkins || []).length > 0
    );
  }
  function applyTheme(theme) {
    appConfig.theme = theme || 'light';
    document.body.classList.remove('theme-eye', 'theme-dark');
    if (appConfig.theme === 'eye') document.body.classList.add('theme-eye');
    if (appConfig.theme === 'dark') document.body.classList.add('theme-dark');
    const iconHref = appConfig.theme === 'dark' ? '#icon-moon' : (appConfig.theme === 'eye' ? '#icon-eye' : '#icon-sun');
    ['homeThemeIcon', 'quizThemeIcon'].forEach(id => {
      const useEl = document.querySelector(`#${id} use`);
      if (useEl) useEl.setAttribute('href', iconHref);
    });
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', appConfig.theme === 'dark' ? '#0b1120' : (appConfig.theme === 'eye' ? '#15803d' : '#2563eb'));
    }
    ['light', 'eye', 'dark'].forEach(t => {
      const btn = document.getElementById(`btnTheme${t[0].toUpperCase() + t.slice(1)}`);
      if (btn) btn.classList.toggle('primary', appConfig.theme === t);
    });
    saveConfig();
  }
  function cycleThemeMode() {
    const order = ['light', 'eye', 'dark'];
    const idx = order.indexOf(appConfig.theme);
    const next = order[(idx + 1) % order.length];
    applyTheme(next);
    const labelMap = { light: '日间蓝主题', eye: '护眼绿主题', dark: '深色主题' };
    showToast(`已切换至${labelMap[next]}`);
  }
  function getEbbinghausIntervalMs(reviewCount = 0) {
    const hoursTable = [12, 24, 48, 96, 168];
    const idx = Math.max(0, Math.min(hoursTable.length - 1, Number(reviewCount) || 0));
    return hoursTable[idx] * 3600 * 1000;
  }
  function getStudentLastTouchAt(sid, kind) {
    const eb = kind === 'fav' ? userStore.ebbinghausFav[sid] : userStore.ebbinghausWrong[sid];
    const st = userStore.studentStats[sid];
    return Math.max(
      Number(eb?.lastReviewAt || 0),
      Number(eb?.firstWrongAt || 0),
      Number(st?.lastAt || 0)
    );
  }
  function isStudentEbbinghausDue(sid, kind, nowTs = Date.now()) {
    const eb = kind === 'fav' ? userStore.ebbinghausFav[sid] : userStore.ebbinghausWrong[sid];
    const lastTouch = getStudentLastTouchAt(sid, kind);
    const intervalMs = getEbbinghausIntervalMs(eb?.reviewCount || 0);
    if (kind === 'fav') {
      if (lastTouch === 0) return true;
      return (nowTs - lastTouch) >= intervalMs;
    }
    if (!eb) return true;
    if (lastTouch === 0) return true;
    return (nowTs - lastTouch) >= intervalMs;
  }
  function getStudentErrorMetrics(sid) {
    const st = userStore.studentStats[sid] || {};
    const attempts = Number(st.attempts || 0);
    const wrong = Number(st.wrong || 0);
    const errorRate = attempts > 0 ? wrong / attempts : 0;
    return { attempts, wrong, errorRate };
  }
  function recordStudentOutcome(sid, isAllCorrect, fieldResults = null, contextKind = 'normal') {
    const now = Date.now();
    if (!userStore.studentStats[sid]) {
      userStore.studentStats[sid] = { attempts: 0, correct: 0, wrong: 0, lastAt: 0, fieldStats: {} };
    }
    const st = userStore.studentStats[sid];
    st.attempts += 1;
    if (isAllCorrect) st.correct += 1;
    else st.wrong += 1;
    st.lastAt = now;
    if (fieldResults) {
      Object.entries(fieldResults).forEach(([fk, ok]) => {
        if (!st.fieldStats[fk]) st.fieldStats[fk] = { attempts: 0, correct: 0 };
        st.fieldStats[fk].attempts += 1;
        if (ok) st.fieldStats[fk].correct += 1;
        if (!userStore.fieldTotals[fk]) userStore.fieldTotals[fk] = { attempts: 0, correct: 0 };
        userStore.fieldTotals[fk].attempts += 1;
        if (ok) userStore.fieldTotals[fk].correct += 1;
      });
    }
    userStore.roundPracticed[sid] = { ok: isAllCorrect, ts: now };
    if (!isAllCorrect) {
      const prev = userStore.wrongSet[sid] || { addedAt: now, wrongCount: 0 };
      userStore.wrongSet[sid] = { addedAt: prev.addedAt || now, wrongCount: prev.wrongCount + 1 };
      const prevEb = userStore.ebbinghausWrong[sid];
      userStore.ebbinghausWrong[sid] = { reviewCount: 0, lastReviewAt: 0, firstWrongAt: prevEb?.firstWrongAt || now };
    } else {
      if (userStore.wrongSet[sid]) {
        const eb = userStore.ebbinghausWrong[sid] || { reviewCount: 0, firstWrongAt: now };
        eb.reviewCount = Math.min(5, (eb.reviewCount || 0) + 1);
        eb.lastReviewAt = now;
        userStore.ebbinghausWrong[sid] = eb;
      }
      if (userStore.favorites[sid]) {
        const eb = userStore.ebbinghausFav[sid] || { reviewCount: 0 };
        eb.reviewCount = Math.min(5, (eb.reviewCount || 0) + 1);
        eb.lastReviewAt = now;
        userStore.ebbinghausFav[sid] = eb;
      }
    }
    autoRecordTodayCheckin();
    saveUserStore();
  }
  function autoRecordTodayCheckin(incrementCount = 1) {
    const today = todayStr();
    if (!userStore.checkins.includes(today)) { userStore.checkins.push(today); }
    if (!userStore.dailyCounts) userStore.dailyCounts = {};
    if (incrementCount > 0) { userStore.dailyCounts[today] = (Number(userStore.dailyCounts[today]) || 0) + incrementCount; }
  }
  function switchBottomTab(tab) {
    currentBottomTab = tab;
    const map = {
      home: ['paneHome', 'tabBtnHome'],
      wrong: ['paneWrong', 'tabBtnWrong'],
      exam: ['paneExam', 'tabBtnExam'],
      leave: ['paneLeave', 'tabBtnLeave'],
      stats: ['paneStats', 'tabBtnStats'],
      settings: ['paneSettings', 'tabBtnSettings']
    };
    Object.values(map).forEach(([paneId, btnId]) => {
      document.getElementById(paneId)?.classList.remove('active');
      document.getElementById(btnId)?.classList.remove('active');
    });
    const target = map[tab];
    if (target) {
      document.getElementById(target[0])?.classList.add('active');
      document.getElementById(target[1])?.classList.add('active');
    }
    const isSettings = tab === 'settings';
    document.querySelector('.app-viewport')?.classList.toggle('wide-settings', isSettings);
    document.getElementById('bottomTabbar')?.classList.toggle('wide-settings', isSettings);
    if (isSettings) { document.getElementById('paneSettings')?.classList.remove('mobile-detail-open'); }
    if (tab === 'home') renderHomePane();
    else if (tab === 'wrong') renderWrongPane();
    else if (tab === 'exam') renderExamPane();
    else if (tab === 'leave') renderLeavePane();
    else if (tab === 'stats') renderStatsPane();
    else if (tab === 'settings') renderSettingsPane();
    updatePracticeSettingBar();
  }
  function jumpToFavTab() {
    currentWrongSubTab = 'fav';
    switchBottomTab('wrong');
  }
  function renderHomePane() {
    const hasData = allStudents.length > 0;
    document.getElementById('homeEmptyGuide').style.display = hasData ? 'none' : 'flex';
    document.getElementById('homeMainCard').style.display = hasData ? 'flex' : 'none';
    document.getElementById('homeQuickHeader').style.display = hasData ? 'flex' : 'none';
    document.getElementById('homeQuickModules').style.display = hasData ? 'grid' : 'none';
    const newRoundFooter = document.getElementById('homeNewRoundFooter');
    if (newRoundFooter) newRoundFooter.style.display = hasData ? 'block' : 'none';
    const checkedToday = userStore.checkins.includes(todayStr());
    const dot = document.getElementById('checkinRedDot');
    if (dot) dot.style.display = checkedToday ? 'none' : 'block';
    const total = allStudents.length;
    const practicedIds = Object.keys(userStore.roundPracticed || {}).filter(id => studentById.has(id));
    let totalAtt = 0, totalCor = 0;
    allStudents.forEach(s => {
      const st = userStore.studentStats[s.studentId];
      if (st) {
        totalAtt += st.attempts || 0;
        totalCor += st.correct || 0;
      }
    });
    const accText = totalAtt > 0 ? `${Math.round((totalCor / totalAtt) * 100)}%` : '--';
    const wrongDue = Object.keys(userStore.wrongSet || {}).filter(id => studentById.has(id) && isStudentEbbinghausDue(id, 'all')).length;
    document.getElementById('homeStatTotal').textContent = String(total);
    document.getElementById('homeStatPracticed').textContent = String(practicedIds.length);
    document.getElementById('homeStatAccuracy').textContent = accText;
    document.getElementById('homeStatDue').textContent = String(wrongDue);
    renderAutoSaveResumeBanner();
    updatePracticeSettingBar();
    if (!hasData) return;
    const pct = total ? Math.round((practicedIds.length / total) * 100) : 0;
    document.getElementById('homeRoundBadge').textContent = `第 ${userStore.roundIndex || 1} 轮`;
    document.getElementById('homeMainProgressDesc').textContent = `本轮已练 ${practicedIds.length}/${total} 人 · ${appConfig.practiceOrder === 'sequential' ? '顺序出题' : '随机乱序'}`;
    document.getElementById('homeMainRateBadge').textContent = totalAtt > 0 ? `正确率 ${accText}` : '待开始';
    document.getElementById('homeMainProgressBar').style.width = `${pct}%`;
    const tiles = [
      {
        title: '随机练习',
        sub: `随机抽取 · ${MODE_NAMES[normalizeMode(appConfig.preferredMode)]}`,
        action: "startMainPractice(true)"
      },
      {
        title: '错题抗遗忘',
        sub: wrongDue > 0 ? `今日到期 ${wrongDue} 人待巩固` : `累计错题 ${Object.keys(userStore.wrongSet || {}).length} 人`,
        action: "switchBottomTab('wrong')"
      },
      { title: '限时抽测', sub: '100% 空白盲测 · 考完出分', action: "switchBottomTab('exam')" },
      { title: '请销假 · 在校状态', sub: getLeaveHomeQuickSummary(), action: "switchBottomTab('leave')" }
    ];
    if (hasFieldInBank('isKeyConcern')) {
      const cnt = allStudents.filter(s => s.isKeyConcern === '是').length;
      if (cnt > 0) tiles.push({ title: '重点关注专场', sub: `专项识记 · ${cnt} 人`, action: "startQuickDeck('KEY')" });
    }
    if (hasFieldInBank('isFinanciallyNeedy')) {
      const cnt = allStudents.filter(s => s.isFinanciallyNeedy === '是').length;
      if (cnt > 0) tiles.push({ title: '困难生专场', sub: `专项识记 · ${cnt} 人`, action: "startQuickDeck('NEEDY')" });
    }
    if (tiles.length % 2 === 1) {
      tiles.push({ title: '学情统计', sub: '查看预估分与打卡热力图', action: "switchBottomTab('stats')" });
    }
    document.getElementById('homeQuickModules').innerHTML = tiles.map(t => `<div class="quick-action-tile" onclick="${t.action}"><div class="quick-action-title">${escapeHtml(t.title)}</div><div class="quick-action-sub">${escapeHtml(t.sub)}</div></div>`).join('');
  }
  const MODE_NAMES = { quiz: '做题模式', flash: '背题模式', write: '手写模式' };
  const MODE_DESCS = { quiz: '看照片，按考核项逐题选择正确信息。', flash: '看照片，点击遮罩逐项翻开信息，并做记忆自评。', write: '看照片手写姓名，可提示拼音防生僻字，核对答案后自评对错。' };
  function normalizeMode(m) { return (m === 'flash' || m === 'write') ? m : 'quiz'; }
  function updatePracticeSettingBar() {
    const bar = document.getElementById('practiceSettingBar');
    if (!bar) return;
    const visible = currentBottomTab === 'home' && allStudents.length > 0;
    bar.classList.toggle('show', visible);
    const batch = Number(appConfig.practiceBatch);
    const batchTxt = batch > 0 ? `每次 ${batch} 人` : '每次全部';
    const orderTxt = appConfig.practiceOrder === 'sequential' ? '顺序' : '乱序';
    const subTxt = appConfig.quizSubmitMode === 'round' ? '一轮交卷' : '逐人提交';
    document.getElementById('practiceSettingSummary').innerHTML =
      `<strong>${MODE_NAMES[normalizeMode(appConfig.preferredMode)]}</strong> · ${batchTxt} · ${orderTxt}<br>考核 ${getEffectiveQuizFields().length} 项 · ${subTxt}`;
  }
  function renderPracticeSettingsModal() {
    const mode = normalizeMode(appConfig.preferredMode);
    ['Quiz', 'Flash', 'Write'].forEach(k => { document.getElementById('pmode' + k)?.classList.toggle('active', mode === k.toLowerCase()); });
    document.getElementById('pmodeDesc').textContent = MODE_DESCS[mode];
    const batch = Number(appConfig.practiceBatch);
    document.querySelectorAll('#practiceBatchPills .count-pill').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-batch')) === batch);
    });
    const inp = document.getElementById('practiceCustomBatch');
    if (inp) inp.value = [0, 10, 15, 20, 30, 50].includes(batch) ? '' : String(batch);
    const isSeq = appConfig.practiceOrder === 'sequential';
    document.getElementById('pOrderRandom')?.classList.toggle('active', !isSeq);
    document.getElementById('pOrderSeq')?.classList.toggle('active', isSeq);
    const isRound = appConfig.quizSubmitMode === 'round';
    document.getElementById('pSubmitPer')?.classList.toggle('active', !isRound);
    document.getElementById('pSubmitRound')?.classList.toggle('active', isRound);
    const rein = document.getElementById('pToggleReinforce');
    if (rein) rein.checked = !!appConfig.reinforceScroll;
    const sim = document.getElementById('pToggleSimNames');
    if (sim) sim.checked = appConfig.useSimulatedNames !== false;
    renderFieldCheckGrid('practiceFieldCheckGrid');
    renderFlashFieldCheckGrid();
  }
  function setPracticeOrder(order) {
    appConfig.practiceOrder = order === 'sequential' ? 'sequential' : 'random';
    saveConfig();
    renderPracticeSettingsModal();
    updatePracticeSettingBar();
    renderHomePane();
  }
  function setQuizSubmitMode(mode) {
    appConfig.quizSubmitMode = mode === 'round' ? 'round' : 'perItem';
    saveConfig();
    renderPracticeSettingsModal();
    updatePracticeSettingBar();
  }
  function toggleReinforceScroll(val) {
    appConfig.reinforceScroll = !!val;
    saveConfig();
  }
  function toggleSimNames(val) {
    appConfig.useSimulatedNames = !!val;
    saveConfig();
  }
  function renderFlashFieldCheckGrid() {
    const grid = document.getElementById('flashFieldCheckGrid');
    if (!grid) return;
    const activeSet = new Set(getEffectiveFlashFields());
    grid.innerHTML = getAllFieldDefs().map(f => {
      const available = !allStudents.length || hasFieldInBank(f.key);
      const checked = activeSet.has(f.key) && available;
      return `<label class="field-check-item ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''}"><input type="checkbox" ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''} onchange="toggleFlashDisplayField('${f.key}', this.checked)"><span>${escapeHtml(f.label)}${!available ? ' (无数据)' : ''}</span></label>`;
    }).join('');
  }
  function toggleFlashDisplayField(fieldKey, isChecked) {
    let list = Array.isArray(appConfig.flashFields) && appConfig.flashFields.length
      ? appConfig.flashFields.slice()
      : getAllFieldDefs().filter(f => !allStudents.length || hasFieldInBank(f.key)).map(f => f.key);
    if (isChecked) {
      if (!list.includes(fieldKey)) list.push(fieldKey);
    } else {
      if (list.length <= 1) {
        showToast('背题模式至少需保留 1 项显示内容');
        renderFlashFieldCheckGrid();
        return;
      }
      list = list.filter(k => k !== fieldKey);
    }
    appConfig.flashFields = list;
    saveConfig();
    renderFlashFieldCheckGrid();
  }
  function resetDefaultFlashFields() {
    appConfig.flashFields = null;
    saveConfig();
    renderFlashFieldCheckGrid();
    showToast('已恢复背题模式显示全部可用项目');
  }
  function openPracticeSettings() {
    renderPracticeSettingsModal();
    openModal('practiceSettingsModal');
  }
  function setPreferredStudyMode(mode) {
    appConfig.preferredMode = normalizeMode(mode);
    saveConfig();
    renderPracticeSettingsModal();
    updatePracticeSettingBar();
  }
  function setPracticeBatch(val) {
    const n = parseInt(val, 10);
    if (isNaN(n) || n < 0) return;
    appConfig.practiceBatch = n;
    saveConfig();
    renderPracticeSettingsModal();
    updatePracticeSettingBar();
  }
  function applyPracticeBatch(ids) {
    const n = Number(appConfig.practiceBatch);
    return (n > 0 && ids.length > n) ? ids.slice(0, n) : ids;
  }
  function refreshReviewRounds() {
    const prefix = currentWrongSubTab === 'fav' ? 'fav_' : 'all_';
    let n = 0;
    Object.keys(userStore.unfinishedSessions).forEach(k => {
      if (k.startsWith(prefix)) { delete userStore.unfinishedSessions[k]; n++; }
    });
    saveUserStore();
    renderWrongPane();
    showToast(n ? `已刷新：清除 ${n} 个复习断点，下轮将重新抽取` : '当前没有断点，已为最新一轮');
  }
  function handleDailyCheckin() {
    const today = todayStr();
    if (userStore.checkins.includes(today)) {
      showToast(`今日已打卡，累计已坚持 ${userStore.checkins.length} 天`);
    } else {
      userStore.checkins.push(today);
      saveUserStore();
      renderHomePane();
      if (currentBottomTab === 'stats') renderStatsPane();
      showToast(`今日打卡成功！已累计坚持 ${userStore.checkins.length} 天`);
    }
  }
  function expandInlineSearch() {
    document.getElementById('inlineSearchBar').classList.add('expanded');
    setTimeout(() => document.getElementById('inlineSearchInput')?.focus(), 120);
  }
  function collapseInlineSearch() {
    document.getElementById('inlineSearchBar').classList.remove('expanded');
    document.getElementById('inlineSearchResultsPanel').style.display = 'none';
    const inp = document.getElementById('inlineSearchInput');
    if (inp) inp.value = '';
  }
  function handleInlineSearch(rawVal) {
    const raw = String(rawVal || '').trim().toLowerCase();
    const panel = document.getElementById('inlineSearchResultsPanel');
    const listEl = document.getElementById('inlineSearchResultsList');
    const countEl = document.getElementById('inlineSearchCountText');
    if (!raw) {
      panel.style.display = 'none';
      return;
    }
    const tokens = raw.split(/[\s,，、;；]+/).filter(Boolean);
    const hits = allStudents.filter(s => {
      const parts = [];
      Object.entries(s).forEach(([k, v]) => {
        if (k === 'photo' || v == null) return;
        const str = String(v);
        parts.push(str);
        const compact = str.replace(/[\s\-_()（）]+/g, '');
        if (compact !== str) parts.push(compact);
      });
      const blob = parts.join(' ').toLowerCase();
      return tokens.every(tok => blob.includes(tok) || blob.includes(tok.replace(/[\s\-_]+/g, '')));
    }).slice(0, 30);
    panel.style.display = 'block';
    countEl.textContent = `找到 ${hits.length} 名学生${hits.length === 30 ? '（仅显示前30位）' : ''}`;
    if (!hits.length) {
      listEl.innerHTML = `<div style="text-align:center;padding:18px;font-size:12.5px;color:var(--text-muted);">未匹配到相关学生</div>`;
      return;
    }
    listEl.innerHTML = hits.map(s => {
      const p = computeStudentPresence(s.studentId);
      const subParts = [s.major, s.phone ? `手机:${s.phone}` : '', s.nativePlace ? `籍贯:${s.nativePlace}` : ''].filter(Boolean);
      return `<div class="search-result-item" onclick="openStudentDetailModal('${escapeHtml(s.studentId)}')"> ${s.photo ?`<img class="search-avatar-thumb" src="${s.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`} <div style="flex:1;min-width:0;"><div style="display:flex;align-items:center;gap:6px;"><span class="status-dot ${p.cls}" title="${escapeHtml(p.label)}"></span><span style="font-size:14px;font-weight:800;color:var(--text-main);">${escapeHtml(s.name)}</span><span style="font-size:11.5px;font-weight:600;color:var(--text-sub);">${escapeHtml(s.studentId)}</span></div><div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(subParts.join(' · ') || '点击查看全部信息')}</div></div><span class="status-pill-badge ${p.cls}"><span class="status-dot ${p.cls}" style="width:6px;height:6px;"></span>${escapeHtml(p.label)}</span></div>`;
    }).join('');
  }
  function openStudentDetailModal(sid) {
    const student = studentById.get(sid);
    if (!student) return;
    currentDetailStudentId = sid;
    const p = computeStudentPresence(sid);
    document.getElementById('studentDetailModalTitle').innerHTML =
      `<span style="display:inline-flex;align-items:center;gap:7px;"><span class="status-dot lg ${p.cls}" title="${escapeHtml(p.label)}"></span><span>${escapeHtml(student.name)} · 完整信息</span></span>`;
    const photoHtml = student.photo
      ? `<img src="${student.photo}" alt="学生照片" onclick="openPhotoZoom('${escapeHtml(sid)}')" style="width:140px;height:178px;object-fit:cover;border-radius:10px;border:1.5px solid var(--border);cursor:zoom-in;">`
      : `<div style="width:140px;height:178px;border-radius:10px;border:1.5px solid var(--border);background:var(--bg);display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--text-muted);">暂无照片</div>`;
    const presenceExtra = p.record
      ? `<div style="font-size:11.5px;color:var(--text-sub);margin-top:3px;">${escapeHtml(formatLeaveRange(p.record))}${p.record.destination ? ` · ${escapeHtml(p.record.destination)}` : ''}${p.record.summary ? ` · ${escapeHtml(p.record.summary)}` : ''}</div>`
      : '';
    const ov = presenceOverrides[sid] || null;
    const overrideOpts = [
      ['AUTO', '自动判断（同步）'],
      ['在校', '手动：在校'],
      ['离校', '手动：离校'],
      ['待批假', '手动：待批假'],
      ['待核销', '手动：待核销'],
      ['逾期待批', '手动：逾期待批'],
      ['逾期待核', '手动：逾期待核']
    ];
    const overrideSelHtml = `<select class="flat-select" style="width:auto;padding:4px 8px;font-size:11.5px;flex-shrink:0;" onchange="setManualStudentPresence('${escapeHtml(sid)}', this.value)">${overrideOpts.map(([val, lbl]) => `<option value="${val}"${(ov ? ov.label : 'AUTO') === val ? ' selected' : ''}>${lbl}</option>`).join('')}</select>`;
    const presenceRowHtml = `<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:9px 8px;border-radius:9px;background:var(--bg);border:1px solid var(--border);margin-bottom:6px;"><div style="min-width:0;flex:1;"><div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;"><span style="font-size:12.5px;font-weight:700;color:var(--text-sub);">当前在校状态</span><span class="status-pill-badge ${p.cls}"><span class="status-dot ${p.cls}" style="width:7px;height:7px;"></span>${escapeHtml(p.label)}${ov ? ' · 手动' : ''}</span></div> ${presenceExtra} </div><div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">${overrideSelHtml}${p.record && p.record.status !== '已销假' && p.record.status !== '已驳回' ? `<button class="flat-btn sm soft" style="flex-shrink:0;" onclick="quickCloseLeave('${escapeHtml(p.record.id)}', true)">确认销假</button>` : ''}</div></div>`;
    const knownKeys = new Set();
    const rows = [];
    getAllFieldDefs().forEach(f => {
      knownKeys.add(f.key);
      const val = String(student[f.key] || '').trim();
      if (!val) return;
      const isWarn = (f.key === 'isKeyConcern' || f.key === 'isFinanciallyNeedy') && val === '是';
      rows.push({ label: f.label, val, isWarn });
    });
    if (student.pinyin) {
      rows.splice(1, 0, { label: '姓名拼音', val: student.pinyin, isWarn: false });
    }
    Object.entries(student).forEach(([k, v]) => {
      if (k === 'photo' || k === 'pinyin' || knownKeys.has(k)) return;
      const val = String(v || '').trim();
      if (val) rows.push({ label: k, val, isWarn: false });
    });
    const rowsHtml = rows.map(r => {
      const safeLabel = escapeHtml(r.label).replace(/'/g, "\\'");
      const safeVal = escapeHtml(r.val).replace(/'/g, "\\'");
      return `<div class="copyable-field-row" onclick="copyFieldValue('${safeLabel}', '${safeVal}')" title="点击或长按复制"><span style="color:var(--text-sub);font-weight:700;flex-shrink:0;">${escapeHtml(r.label)}</span><span class="copyable-field-val" style="${r.isWarn ? 'color:var(--wrong);background:var(--wrong-bg);padding:2px 8px;border-radius:5px;' : 'color:var(--text-main);'}">${escapeHtml(r.val)}</span></div>`;
    }).join('');
    const stuLeaves = leaveRecords.filter(r => r.studentNumber === sid).slice(0, 8);
    const leavesHtml = stuLeaves.length
      ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);"><div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">历史请销假记录（共 ${leaveRecords.filter(r => r.studentNumber === sid).length} 条，点击查看详情与附件）</div> ${stuLeaves.map(r => { const stMeta = getLeaveStatusStyle(r); const kindLbl = r.recordKind === 'return' ? '销假' : '请假'; return`<div onclick="openLeaveRecordDetail('${escapeHtml(r.id)}')" style="cursor:pointer;font-size:12px;padding:8px 2px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;"><div style="min-width:0;flex:1;"><div style="font-weight:600;color:var(--text-main);">${kindLbl} · ${escapeHtml(formatLeaveRange(r))}${(r.proveAttr || r.opAttr) ? ' · 含附件' : ''}</div><div style="color:var(--text-sub);margin-top:2px;">${escapeHtml(r.leaveType || '请假')}${r.destination ? ` · ${escapeHtml(r.destination)}` : ''}${r.summary ? ` · ${escapeHtml(r.summary)}` : ''}</div></div><span class="status-pill-badge ${stMeta.cls}"><span class="status-dot ${stMeta.cls}" style="width:6px;height:6px;"></span>${escapeHtml(r.status)}</span></div>`; }).join('')} </div>`
      : '';
    document.getElementById('studentDetailModalBody').innerHTML = `<div style="display:flex;justify-content:center;margin-bottom:8px;">${photoHtml}</div> ${presenceRowHtml} <div style="text-align:center;font-size:11px;color:var(--text-muted);margin-bottom:6px;">提示：点击或长按任意字段均可复制内容</div><div>${rowsHtml}</div> ${leavesHtml}`;
    const favBtn = document.getElementById('btnDetailToggleFav');
    if (favBtn) favBtn.textContent = userStore.favorites[sid] ? '取消收藏' : '收藏学生';
    openModal('studentDetailModal');
  }
  function copyFieldValue(label, val) {
    const text = String(val || '');
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        showToast(`已复制${label}：${text}`);
      }).catch(() => fallbackCopyText(label, text));
    } else { fallbackCopyText(label, text); }
  }
  function fallbackCopyText(label, text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(`已复制${label}：${text}`);
    } catch (e) {
      showToast(`请长按选中复制：${text}`);
    }
  }
  function toggleFavoriteFromDetail() {
    if (!currentDetailStudentId) return;
    const sid = currentDetailStudentId;
    if (userStore.favorites[sid]) {
      delete userStore.favorites[sid];
      delete userStore.ebbinghausFav[sid];
      showToast('已取消收藏');
    } else {
      userStore.favorites[sid] = Date.now();
      userStore.ebbinghausFav[sid] = { reviewCount: 0, lastReviewAt: 0 };
      showToast('已加入我的收藏');
    }
    saveUserStore();
    const favBtn = document.getElementById('btnDetailToggleFav');
    if (favBtn) favBtn.textContent = userStore.favorites[sid] ? '取消收藏' : '收藏学生';
  }
  function openSingleStudentFlash(sid) {
    const st = studentById.get(sid);
    if (!st) return;
    collapseInlineSearch();
    launchSession({
      title: `学生档案：${st.name}`,
      ids: [sid],
      studyMode: 'flash',
      isExam: false,
      sessKey: null
    });
  }
  function orderStudentsForPractice(list, forceRandom = false) {
    const useRandom = forceRandom || appConfig.practiceOrder !== 'sequential';
    if (useRandom) {
      const unpracticed = shuffle(list.filter(s => !userStore.roundPracticed[s.studentId]));
      const practiced = shuffle(list.filter(s => !!userStore.roundPracticed[s.studentId]));
      return forceRandom ? shuffle(list) : [...unpracticed, ...practiced];
    }
    return list.slice().sort((a, b) => {
      const da = userStore.roundPracticed[a.studentId] ? 1 : 0;
      const db = userStore.roundPracticed[b.studentId] ? 1 : 0;
      if (da !== db) return da - db;
      return String(a.studentId).localeCompare(String(b.studentId), 'zh-CN');
    });
  }
  function startMainPractice(forceRandom = false) {
    if (!allStudents.length) return showToast('请先导入学生数据包');
    const ordered = orderStudentsForPractice(allStudents, forceRandom);
    launchSession({
      title: forceRandom ? '随机练习' : `学情考核 · 第 ${userStore.roundIndex || 1} 轮`,
      ids: applyPracticeBatch(ordered.map(s => s.studentId)),
      studyMode: appConfig.preferredMode,
      isExam: false,
      batchSubmit: appConfig.preferredMode === 'quiz' && appConfig.quizSubmitMode === 'round',
      sessKey: null
    });
  }
  function startQuickDeck(filter) {
    if (!allStudents.length) return showToast('请先导入学生数据包');
    let list = [];
    let title = '学情考核';
    if (filter === 'KEY') {
      list = allStudents.filter(s => s.isKeyConcern === '是');
      title = '重点关注学生';
    } else if (filter === 'NEEDY') {
      list = allStudents.filter(s => s.isFinanciallyNeedy === '是');
      title = '困难生专场';
    } else { list = allStudents; title = '随机练习'; }
    if (!list.length) return showToast('该分类下暂无学生');
    const ordered = orderStudentsForPractice(list, filter !== 'KEY' && filter !== 'NEEDY');
    launchSession({
      title,
      ids: applyPracticeBatch(ordered.map(s => s.studentId)),
      studyMode: appConfig.preferredMode,
      isExam: false,
      batchSubmit: appConfig.preferredMode === 'quiz' && appConfig.quizSubmitMode === 'round',
      sessKey: null
    });
  }
  function saveAutoSessionDraft() {
    if (!activeSession || !activeSession.ids || !activeSession.ids.length) return;
    try {
      const compactStates = {};
      Object.entries(activeSession.itemStates || {}).forEach(([sid, st]) => {
        compactStates[sid] = {
          revealed: st.revealed || {},
          questions: st.questions || [],
          selected: st.selected || {},
          submitted: !!st.submitted,
          isAllCorrect: st.isAllCorrect,
          ebRated: st.ebRated,
          hw: st.hw ? { strokes: [], revealed: !!st.hw.revealed, hinted: !!st.hw.hinted, rated: st.hw.rated } : undefined
        };
      });
      const draft = {
        savedAt: Date.now(),
        title: activeSession.title,
        ids: activeSession.ids,
        index: activeSession.index,
        studyMode: activeSession.studyMode,
        isExam: !!activeSession.isExam,
        batchSubmit: !!activeSession.batchSubmit,
        sessKey: activeSession.sessKey || null,
        reviewKind: activeSession.reviewKind || null,
        elapsedSec: activeSession.elapsedSec || 0,
        itemStates: compactStates
      };
      localStorage.setItem(STORAGE_KEY_SESSION_DRAFT, JSON.stringify(draft));
    } catch (e) {}
  }
  function clearAutoSessionDraft() {
    try { localStorage.removeItem(STORAGE_KEY_SESSION_DRAFT); } catch (e) {}
  }
  function readAutoSessionDraft() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_SESSION_DRAFT);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d || !Array.isArray(d.ids) || !d.ids.length) return null;
      const validIds = d.ids.filter(id => studentById.has(id));
      if (!validIds.length) return null;
      d.ids = validIds;
      return d;
    } catch (e) { return null; }
  }
  function renderAutoSaveResumeBanner() {
    const el = document.getElementById('homeResumeSessionNotice');
    const txt = document.getElementById('homeResumeSessionText');
    if (!el || !txt) return;
    const draft = readAutoSessionDraft();
    if (!draft) {
      el.style.display = 'none';
      return;
    }
    txt.textContent = `自动保存：「${draft.title}」第 ${(draft.index || 0) + 1}/${draft.ids.length} 位`;
    el.style.display = 'flex';
  }
  function resumeAutoSavedSession() {
    const draft = readAutoSessionDraft();
    if (!draft) return showToast('未找到可恢复的练习进度');
    activeSession = {
      title: draft.title,
      ids: draft.ids,
      index: Math.max(0, Math.min(draft.ids.length - 1, draft.index || 0)),
      studyMode: draft.studyMode || 'quiz',
      isExam: !!draft.isExam,
      batchSubmit: !!draft.batchSubmit,
      sessKey: draft.sessKey || null,
      reviewKind: draft.reviewKind || null,
      startedAt: Date.now() - (draft.elapsedSec || 0) * 1000,
      elapsedSec: draft.elapsedSec || 0,
      itemStates: draft.itemStates || {}
    };
    document.getElementById('quizView').classList.add('active');
    document.getElementById('btnToggleQuizModeInView').style.display = activeSession.isExam ? 'none' : 'inline-flex';
    startQuizTimer();
    renderCurrentQuizItem(false);
    showToast('已恢复上次自动保存的练习进度');
  }
  function discardAutoSavedSession() {
    clearAutoSessionDraft();
    renderAutoSaveResumeBanner();
    showToast('已丢弃上次未完成的练习草稿');
  }
  const SIMILAR_CHAR_POOL_MALE = ['辰', '晨', '宇', '轩', '远', '泽', '然', '浩', '明', '景', '瑞', '博', '阳', '航', '哲', '彦', '铭', '逸', '川', '林', '霖', '杰', '俊', '涛', '辉'];
  const SIMILAR_CHAR_POOL_FEMALE = ['清', '晴', '婉', '晚', '语', '雨', '宁', '安', '溪', '汐', '秋', '初', '瑶', '涵', '悦', '怡', '婷', '琳', '敏', '静', '雅', '雯', '嘉', '欣', '琪'];
  const SIMILAR_SURNAME_MAP = {
    '林': ['李', '刘', '陆'], '李': ['林', '黎', '刘'], '王': ['汪', '黄', '吴'], '张': ['章', '赵', '郑'],
    '陈': ['程', '沈', '成'], '程': ['陈', '成', '郑'], '周': ['朱', '邹', '赵'], '苏': ['徐', '孙', '舒'],
    '许': ['徐', '薛', '胡'], '徐': ['许', '苏', '余'], '顾': ['郭', '高', '胡'], '沈': ['陈', '孙', '宋'],
    '唐': ['汤', '陶', '谭'], '陆': ['卢', '鲁', '吕'], '叶': ['严', '杨', '余'], '江': ['姜', '蒋', '汪'],
    '姜': ['江', '蒋', '张'], '韩': ['何', '胡', '黄'], '温': ['文', '闻', '魏'], '秦': ['钱', '齐', '祁'],
    '白': ['柏', '包', '毕'], '谢': ['薛', '夏', '肖'], '宋': ['孙', '沈', '苏'], '夏': ['谢', '肖', '向'],
    '傅': ['付', '方', '冯'], '宁': ['倪', '聂', '牛'], '裴': ['彭', '潘', '庞'], '喻': ['余', '于', '俞']
  };
  function generateSimilarFakeNames(student, existingNamesSet, needCount = 1) {
    const realName = String(student.name || '').trim();
    if (realName.length < 2) return [];
    const surname = realName[0];
    const given = realName.slice(1);
    const charPool = student.gender === '女' ? SIMILAR_CHAR_POOL_FEMALE : SIMILAR_CHAR_POOL_MALE;
    const altSurnames = SIMILAR_SURNAME_MAP[surname] || ['张', '王', '李', '陈', '刘'];
    const candidates = [];
    shuffle(charPool).slice(0, 6).forEach(ch => {
      if (given.length === 2 && ch !== given[1]) {
        candidates.push(surname + given[0] + ch);
        candidates.push(surname + ch + given[1]);
      } else if (given.length === 1 && ch !== given[0]) { candidates.push(surname + ch); }
    });
    if (given.length === 2 && given[0] !== given[1]) { candidates.push(surname + given[1] + given[0]); }
    altSurnames.forEach(s => candidates.push(s + given));
    const picked = [];
    for (const c of shuffle(candidates)) {
      if (c && c !== realName && !existingNamesSet.has(c) && !picked.includes(c)) {
        picked.push(c);
        if (picked.length >= needCount) break;
      }
    }
    return picked;
  }
  function generateQuizQuestionsForStudent(student, fields) {
    const allDefs = getAllFieldDefs();
    const allRealNames = new Set(allStudents.map(s => s.name).filter(Boolean));
    return fields.map(fieldKey => {
      const fMeta = allDefs.find(x => x.key === fieldKey);
      const correctVal = String(student[fieldKey] || '').trim();
      let options = [];
      if (fMeta && fMeta.binary) {
        options = fMeta.choices.slice();
      } else if (fieldKey === 'name') {
        const sameGenderMajor = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal && s.gender === student.gender && s.major === student.major).map(s => s.name);
        const sameGender = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal && s.gender === student.gender).map(s => s.name);
        const others = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal).map(s => s.name);
        const realPool = Array.from(new Set([...shuffle(sameGenderMajor), ...shuffle(sameGender), ...shuffle(others)]));
        let distractors = [];
        if (appConfig.useSimulatedNames !== false) {
          const fakeCount = realPool.length >= 2 ? (Math.random() < 0.55 ? 1 : 2) : Math.max(1, 3 - realPool.length);
          const fakes = generateSimilarFakeNames(student, allRealNames, fakeCount);
          distractors = [...fakes, ...realPool.slice(0, Math.max(0, 3 - fakes.length))];
        } else { distractors = realPool.slice(0, 3); }
        options = shuffle([correctVal, ...Array.from(new Set(distractors)).slice(0, 3)]);
      } else if (fieldKey === 'studentId') {
        const sameMajor = allStudents.filter(s => s.studentId !== student.studentId && s.major === student.major).map(s => s.studentId);
        const others = allStudents.filter(s => s.studentId !== student.studentId).map(s => s.studentId);
        const pool = Array.from(new Set([...shuffle(sameMajor), ...shuffle(others)])).slice(0, 3);
        while (pool.length < 3) {
          const fake = mutateStudentId(correctVal, pool.length + 1);
          if (fake !== correctVal && !pool.includes(fake)) pool.push(fake);
        }
        options = shuffle([correctVal, ...pool.slice(0, 3)]);
      } else if (fieldKey === 'major') {
        const majors = Array.from(new Set(allStudents.map(s => s.major).filter(m => m && m !== correctVal)));
        options = shuffle([correctVal, ...shuffle(majors).slice(0, 3)]);
      } else if (fieldKey === 'nativePlace' || fieldKey === 'hukou') {
        const bankProvs = Array.from(new Set(allStudents.map(s => s[fieldKey]).filter(p => p && p !== correctVal)));
        const fallbackProvs = CHINA_PROVINCES.filter(p => p !== correctVal && !bankProvs.includes(p));
        const pool = [...shuffle(bankProvs), ...shuffle(fallbackProvs)].slice(0, 3);
        options = shuffle([correctVal, ...pool]);
      } else {
        const vals = Array.from(new Set(allStudents.map(s => String(s[fieldKey] || '').trim()).filter(v => v && v !== correctVal)));
        options = shuffle([correctVal, ...shuffle(vals).slice(0, 3)]);
      }
      return { fieldKey, label: fMeta ? fMeta.label : fieldKey, correctVal, options, binary: !!(fMeta && fMeta.binary) };
    });
  }
  function mutateStudentId(sid, salt) {
    if (/^\d+$/.test(sid) && sid.length >= 4) {
      const base = parseInt(sid.slice(-3), 10);
      const next = (base + salt * 7 + Math.floor(Math.random() * 19) + 1) % 1000;
      return sid.slice(0, -3) + String(next).padStart(3, '0');
    }
    return `${sid}_${salt}`;
  }
  function isDeferredSubmitSession() {
    return !!(activeSession && (activeSession.isExam || (activeSession.studyMode === 'quiz' && activeSession.batchSubmit)));
  }
  function launchSession({ title, ids, studyMode, isExam, batchSubmit = false, sessKey, startIndex = 0, reviewKind = null }) {
    const validIds = ids.filter(id => studentById.has(id));
    if (!validIds.length) return showToast('没有可练习的学生记录');
    activeSession = {
      title,
      ids: validIds,
      index: Math.max(0, Math.min(validIds.length - 1, startIndex)),
      studyMode: isExam ? 'quiz' : (studyMode || 'quiz'),
      isExam: !!isExam,
      batchSubmit: !!(isExam || batchSubmit),
      sessKey: sessKey || null,
      reviewKind: reviewKind || null,
      startedAt: Date.now(),
      elapsedSec: 0,
      itemStates: {}
    };
    document.getElementById('quizView').classList.add('active');
    document.getElementById('btnToggleQuizModeInView').style.display = isExam ? 'none' : 'inline-flex';
    startQuizTimer();
    renderCurrentQuizItem(false);
    saveAutoSessionDraft();
  }
  function getOrCreateItemState(sid) {
    if (!activeSession.itemStates[sid]) {
      const student = studentById.get(sid);
      const fields = getEffectiveQuizFields(student);
      activeSession.itemStates[sid] = {
        revealed: {},
        questions: generateQuizQuestionsForStudent(student, fields),
        selected: {},
        submitted: false,
        isAllCorrect: null,
        ebRated: null
      };
    }
    return activeSession.itemStates[sid];
  }
  function startQuizTimer() {
    clearInterval(quizTimerHandle);
    const el = document.getElementById('quizTimer');
    if (el) el.textContent = '00:00';
    quizTimerHandle = setInterval(() => {
      if (!activeSession) return;
      activeSession.elapsedSec = Math.floor((Date.now() - activeSession.startedAt) / 1000);
      if (el) el.textContent = formatDuration(activeSession.elapsedSec);
    }, 1000);
  }
  function exitQuizToHome(clearDraft = false) {
    clearInterval(quizTimerHandle);
    if (activeSession) {
      if (clearDraft) {
        clearAutoSessionDraft();
      } else { saveAutoSessionDraft(); }
      if (activeSession.sessKey && !activeSession.isExam) {
        userStore.unfinishedSessions[activeSession.sessKey] = {
          ids: activeSession.ids,
          index: activeSession.index,
          studyMode: activeSession.studyMode
        };
        saveUserStore();
      }
    }
    activeSession = null;
    document.getElementById('quizView').classList.remove('active');
    switchBottomTab(currentBottomTab);
  }
  function toggleCurrentStudyMode() {
    if (!activeSession || activeSession.isExam) return;
    const order = ['quiz', 'flash', 'write'];
    activeSession.studyMode = order[(order.indexOf(activeSession.studyMode) + 1) % order.length];
    renderCurrentQuizItem();
    showToast(`已切换为：${MODE_NAMES[activeSession.studyMode]}`);
  }
  function toggleFavoriteCurrent() {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    if (userStore.favorites[sid]) {
      delete userStore.favorites[sid];
      delete userStore.ebbinghausFav[sid];
      showToast('已取消收藏');
    } else {
      userStore.favorites[sid] = Date.now();
      userStore.ebbinghausFav[sid] = { reviewCount: 0, lastReviewAt: 0 };
      showToast('已加入我的收藏');
    }
    saveUserStore();
    updateFavStarButton(sid);
  }
  function updateFavStarButton(sid) {
    const btn = document.getElementById('favStarBtn');
    if (!btn) return;
    const isFav = !!userStore.favorites[sid];
    btn.classList.toggle('starred', isFav);
    const useEl = btn.querySelector('use');
    if (useEl) useEl.setAttribute('href', isFav ? '#icon-star-fill' : '#icon-star');
  }
  function renderCurrentQuizItem(preserveScroll = false) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const student = studentById.get(sid);
    if (!student) return;
    const body = document.getElementById('quizScrollBody');
    const prevScrollTop = body ? body.scrollTop : 0;
    const st = getOrCreateItemState(sid);
    const total = activeSession.ids.length;
    const idx = activeSession.index;
    const deferred = isDeferredSubmitSession();
    document.getElementById('quizProgressBadge').textContent = `${idx + 1}/${total}`;
    document.getElementById('quizModeToggleLabel').textContent = { quiz: '切背题', flash: '切手写', write: '切做题' }[activeSession.studyMode] || '切模式';
    updateFavStarButton(sid);
    const nextBtn = document.getElementById('quizNextBtn');
    const bottomHint = document.getElementById('quizBottomHint');
    if (deferred && idx === total - 1) {
      nextBtn.textContent = '交卷评分';
    } else if (idx === total - 1) {
      nextBtn.textContent = '完成本组';
    } else { nextBtn.textContent = '下一位'; }
    bottomHint.textContent = activeSession.title;
    const photoHtml = student.photo
      ? `<img src="${student.photo}" alt="学生照片" onclick="openPhotoZoom('${escapeHtml(sid)}')">`
      : `<div class="student-photo-placeholder">暂无照片<br>（学号：${escapeHtml(student.studentId)}）</div>`;
    const wrongBadge = userStore.wrongSet[sid]
      ? `<span class="tag-chip danger">错题 · 错${userStore.wrongSet[sid].wrongCount}次</span>`
      : '';
    const modeHintText = activeSession.studyMode === 'flash'
      ? '背题模式 · 点击下方遮罩翻看信息'
      : (activeSession.studyMode === 'write'
        ? '手写模式 · 看照片手写姓名'
        : (deferred ? '一轮统一交卷 · 完成本轮后统一批改' : '做题模式 · 根据照片选出正确信息'));
    let contentHtml = `<div class="student-photo-stage"><div class="student-photo-frame">${photoHtml}</div><div class="photo-hint-bar"><span>${modeHintText}</span> ${wrongBadge} </div></div>`;
    if (activeSession.studyMode === 'flash') {
      contentHtml += renderFlashcardBody(student, st);
    } else if (activeSession.studyMode === 'write') {
      contentHtml += renderWriteBody(student, st);
    } else { contentHtml += renderQuizQuestionsBody(student, st); }
    body.innerHTML = contentHtml;
    if (preserveScroll) {
      body.scrollTop = prevScrollTop;
    } else { body.scrollTop = 0; }
    if (activeSession.studyMode === 'write') initHandwriteCanvas();
    saveAutoSessionDraft();
    if (activeSession.sessKey && !activeSession.isExam) {
      userStore.unfinishedSessions[activeSession.sessKey] = {
        ids: activeSession.ids,
        index: activeSession.index,
        studyMode: activeSession.studyMode
      };
      saveUserStore();
    }
  }
  function renderFlashcardBody(student, st) {
    const allowedKeys = new Set(getEffectiveFlashFields(student));
    const visibleFields = getAllFieldDefs().filter(f => allowedKeys.has(f.key));
    const rowsHtml = visibleFields.map(f => {
      const val = String(student[f.key] || '').trim() || '未填写';
      const isShown = !!st.revealed[f.key];
      const isWarn = (f.key === 'isKeyConcern' || f.key === 'isFinanciallyNeedy') && val === '是';
      return `<div class="flash-info-row ${isShown ? 'revealed' : ''}" onclick="toggleFlashField('${f.key}')"><span class="flash-info-label">${escapeHtml(f.label)}</span> ${isShown ?`<span class="flash-info-value ${isWarn ? 'highlight-warn' : ''}">${escapeHtml(val)}</span>`
            : `<span class="flash-info-mask">点击显示</span>`} </div>`;
    }).join('');
    const allShown = visibleFields.every(f => st.revealed[f.key]);
    const ebInfo = userStore.ebbinghausWrong[student.studentId] || userStore.ebbinghausFav[student.studentId];
    const ebStage = ebInfo ? `已巩固 ${ebInfo.reviewCount || 0} 轮` : '首次识记';
    return `<div class="flash-info-list">${rowsHtml}</div><div class="flash-toolbar"><button class="flat-btn sm" style="flex:1;" onclick="setAllFlashFields(${!allShown})">${allShown ? '全部隐藏' : '一键全部显示'}</button></div><div class="eb-feedback-box"><div class="eb-feedback-title"><span>记忆自评（联动错题本与艾宾浩斯遗忘曲线）</span><span style="color:var(--primary);">${ebStage}</span></div><div class="eb-btn-grid"><button class="eb-rate-btn forget" onclick="rateFlashMemory('forget')">忘记${st.ebRated === 'forget' ? ' ✓' : ''}</button><button class="eb-rate-btn fuzzy" onclick="rateFlashMemory('fuzzy')">模糊${st.ebRated === 'fuzzy' ? ' ✓' : ''}</button><button class="eb-rate-btn remember" onclick="rateFlashMemory('remember')">记得${st.ebRated === 'remember' ? ' ✓' : ''}</button></div></div>`;
  }
  function toggleFlashField(fieldKey) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    st.revealed[fieldKey] = !st.revealed[fieldKey];
    renderCurrentQuizItem(true);
  }
  function setAllFlashFields(show) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    getAllFieldDefs().forEach(f => { st.revealed[f.key] = !!show; });
    renderCurrentQuizItem(true);
  }
  function rateFlashMemory(level) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    st.ebRated = level;
    if (level === 'remember') {
      st.isAllCorrect = true;
      recordStudentOutcome(sid, true, null, activeSession.reviewKind || 'flash');
      showToast('已标记【记得】，推进艾宾浩斯复习周期');
    } else if (level === 'fuzzy') {
      st.isAllCorrect = false;
      recordStudentOutcome(sid, false, null, activeSession.reviewKind || 'flash');
      showToast('已标记【模糊】，已加入错题本待强化');
    } else {
      st.isAllCorrect = false;
      recordStudentOutcome(sid, false, null, activeSession.reviewKind || 'flash');
      showToast('已标记【忘记】，已加入错题本并重置冷却期');
    }
    if (activeSession.index < activeSession.ids.length - 1) {
      setTimeout(() => navigateQuiz(1), 240);
    } else { renderCurrentQuizItem(); }
  }
  function getHwState(st) {
    if (!st.hw) st.hw = { strokes: [], revealed: false, hinted: false, rated: null };
    return st.hw;
  }
  function renderWriteBody(student, st) {
    const hw = getHwState(st);
    const nameLen = String(student.name || '').length;
    const pinyinBox = (hw.hinted || hw.revealed) && student.pinyin
      ? `<div class="hw-pinyin-box">${escapeHtml(student.pinyin)}</div>` : '';
    let tail = '';
    if (!hw.revealed) {
      tail = `<button class="flat-btn primary" style="width:100%;margin-top:12px;" onclick="revealHandwriteAnswer()">写完了，查看答案</button>`;
    } else {
      tail = `<div class="hw-answer-box">${escapeHtml(student.name)}</div>`;
      if (!hw.rated) {
        tail += `<div style="font-size:12px;color:var(--text-sub);margin:10px 0 6px;font-weight:700;text-align:center;">对照你写的字，请自评（写错/错别字也算错）</div><div class="eb-btn-grid" style="grid-template-columns:1fr 1fr;"><button class="eb-rate-btn forget" onclick="rateHandwrite(false)">写错了</button><button class="eb-rate-btn remember" onclick="rateHandwrite(true)">写对了</button></div>`;
      } else {
        tail += `<div style="margin-top:10px;padding:10px 12px;border-radius:10px;font-size:13px;font-weight:800;${hw.rated === 'ok' ? 'background:var(--correct-bg);color:var(--correct);' : 'background:var(--wrong-bg);color:var(--wrong);'}">${hw.rated === 'ok' ? '写对了！已记录本次识记成果。' : '已记入错题本与艾宾浩斯复习队列。'}</div>` + renderFullProfileCard(student);
      }
    }
    return `<div class="hw-guide-row"><span>请在下方手写该学生的姓名（共 ${nameLen} 个字）</span></div><div class="hw-canvas-wrap"><canvas id="hwCanvas"></canvas></div><div style="font-size:11px;color:var(--text-muted);text-align:center;margin-top:5px;">提示：单指书写姓名，双指上下滑动可滚动页面</div><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:8px;"><button class="flat-btn sm" onclick="undoHandwriteStroke()">撤销</button><button class="flat-btn sm" onclick="clearHandwrite()">清空</button><button class="flat-btn sm soft" onclick="toggleHandwritePinyin()">${hw.hinted ? '隐藏拼音' : '提示拼音'}</button></div> ${pinyinBox} ${tail}`;
  }
  function redrawHandwrite(canvas, strokes) {
    const ctx = canvas.getContext('2d');
    const dpr = canvas._dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const w = canvas.width / dpr, h = canvas.height / dpr;
    const cs = getComputedStyle(document.body);
    ctx.strokeStyle = cs.getPropertyValue('--border').trim() || '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = cs.getPropertyValue('--text-main').trim() || '#1e293b';
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokes.forEach(s => {
      if (!s.length) return;
      ctx.beginPath();
      ctx.moveTo(s[0].x, s[0].y);
      if (s.length === 1) ctx.lineTo(s[0].x + 0.1, s[0].y + 0.1);
      for (let i = 1; i < s.length; i++) ctx.lineTo(s[i].x, s[i].y);
      ctx.stroke();
    });
  }
  function initHandwriteCanvas() {
    const canvas = document.getElementById('hwCanvas');
    if (!canvas || !activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const hw = getHwState(getOrCreateItemState(sid));
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas._dpr = dpr;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    redrawHandwrite(canvas, hw.strokes);
    let current = null;
    let isTwoFingerScrolling = false;
    let lastTwoFingerMidY = 0;
    let mouseDrawing = false;
    const getCanvasPos = (clientX, clientY) => {
      const r = canvas.getBoundingClientRect();
      return { x: clientX - r.left, y: clientY - r.top };
    };
    const getTouchMidY = (touches) => (touches[0].clientY + touches[1].clientY) / 2;
    canvas.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (e.touches.length >= 2) {
        if (current && current.length <= 5 && hw.strokes[hw.strokes.length - 1] === current) {
          hw.strokes.pop();
          redrawHandwrite(canvas, hw.strokes);
        }
        current = null;
        isTwoFingerScrolling = true;
        lastTwoFingerMidY = getTouchMidY(e.touches);
        return;
      }
      if (e.touches.length === 1) {
        isTwoFingerScrolling = false;
        const t = e.touches[0];
        current = [getCanvasPos(t.clientX, t.clientY)];
        hw.strokes.push(current);
        redrawHandwrite(canvas, hw.strokes);
      }
    }, { passive: false });
    canvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (e.touches.length >= 2) {
        const midY = getTouchMidY(e.touches);
        if (!isTwoFingerScrolling) {
          isTwoFingerScrolling = true;
          lastTwoFingerMidY = midY;
          return;
        }
        const dy = midY - lastTwoFingerMidY;
        lastTwoFingerMidY = midY;
        const scrollBody = document.getElementById('quizScrollBody');
        if (scrollBody && Math.abs(dy) > 0.2) { scrollBody.scrollTop -= dy; }
        return;
      }
      if (isTwoFingerScrolling || !current || e.touches.length !== 1) return;
      const t = e.touches[0];
      current.push(getCanvasPos(t.clientX, t.clientY));
      redrawHandwrite(canvas, hw.strokes);
    }, { passive: false });
    const onTouchEnd = (e) => { if (e.touches.length < 2) isTwoFingerScrolling = false; if (e.touches.length === 0) current = null; };
    canvas.addEventListener('touchend', onTouchEnd, { passive: true });
    canvas.addEventListener('touchcancel', onTouchEnd, { passive: true });
    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      mouseDrawing = true;
      current = [getCanvasPos(e.clientX, e.clientY)];
      hw.strokes.push(current);
      redrawHandwrite(canvas, hw.strokes);
    });
    canvas.addEventListener('mousemove', (e) => {
      if (!mouseDrawing || !current) return;
      current.push(getCanvasPos(e.clientX, e.clientY));
      redrawHandwrite(canvas, hw.strokes);
    });
    const onMouseEnd = () => { mouseDrawing = false; current = null; };
    canvas.addEventListener('mouseup', onMouseEnd);
    canvas.addEventListener('mouseleave', onMouseEnd);
  }
  function undoHandwriteStroke() {
    if (!activeSession) return;
    const hw = getHwState(getOrCreateItemState(activeSession.ids[activeSession.index]));
    hw.strokes.pop();
    const c = document.getElementById('hwCanvas');
    if (c) redrawHandwrite(c, hw.strokes);
  }
  function clearHandwrite() {
    if (!activeSession) return;
    const hw = getHwState(getOrCreateItemState(activeSession.ids[activeSession.index]));
    hw.strokes = [];
    const c = document.getElementById('hwCanvas');
    if (c) redrawHandwrite(c, hw.strokes);
  }
  function toggleHandwritePinyin() {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const student = studentById.get(sid);
    if (!student.pinyin) { return showToast('该学生暂无拼音，请用最新版打包脚本重新生成数据包', 3000); }
    const hw = getHwState(getOrCreateItemState(sid));
    hw.hinted = !hw.hinted;
    renderCurrentQuizItem();
  }
  function revealHandwriteAnswer() {
    if (!activeSession) return;
    const hw = getHwState(getOrCreateItemState(activeSession.ids[activeSession.index]));
    hw.revealed = true;
    renderCurrentQuizItem();
  }
  function rateHandwrite(ok) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    const hw = getHwState(st);
    if (hw.rated) return;
    hw.rated = ok ? 'ok' : 'bad';
    st.isAllCorrect = !!ok;
    recordStudentOutcome(sid, !!ok, { name: !!ok }, activeSession.reviewKind || 'write');
    renderCurrentQuizItem();
  }
  function renderQuizQuestionsBody(student, st) {
    const letters = ['A', 'B', 'C', 'D'];
    const deferred = isDeferredSubmitSession();
    const qsHtml = st.questions.map((q, qIdx) => {
      const picked = st.selected[q.fieldKey];
      let cardCls = '';
      let statusTag = '';
      if (st.submitted && !deferred) {
        const ok = picked === q.correctVal;
        cardCls = ok ? 'is-correct' : 'is-wrong';
        statusTag = ok
          ? `<span class="tag-chip correct">正确</span>`
          : `<span class="tag-chip danger">答案：${escapeHtml(q.correctVal)}</span>`;
      }
      const optsHtml = q.options.map((opt, oIdx) => {
        let btnCls = '';
        if (st.submitted && !deferred) {
          if (opt === q.correctVal) btnCls = 'correct';
          else if (opt === picked && opt !== q.correctVal) btnCls = 'wrong';
        } else if (picked === opt) { btnCls = 'selected'; }
        return `<button class="opt-btn ${btnCls}" onclick="selectQuizOption('${q.fieldKey}', '${escapeHtml(opt).replace(/'/g, "\\'")}')"><span class="opt-letter">${letters[oIdx] || oIdx + 1}</span><span>${escapeHtml(opt)}</span></button>`;
      }).join('');
      const singleCol = q.options.some(o => o.length > 9);
      return `<div class="subq-card ${cardCls}"><div class="subq-header"><span class="subq-title">${qIdx + 1}. 请选择该学生的【${escapeHtml(q.label)}】</span> ${statusTag} </div><div class="subq-options-grid ${singleCol ? 'cols-1' : ''}">${optsHtml}</div></div>`;
    }).join('');
    const answeredCount = Object.keys(st.selected).length;
    const totalSubQ = st.questions.length;
    let actionArea = '';
    if (!deferred) {
      if (!st.submitted) {
        actionArea = `<button class="flat-btn primary" style="width:100%;margin-top:14px;" onclick="submitCurrentQuizItem()"> 提交本题批改（已选 ${answeredCount}/${totalSubQ} 项） </button>`;
      } else {
        const summaryBanner = st.isAllCorrect
          ? `<div style="margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--correct-bg);color:var(--correct);font-size:13px;font-weight:800;">全部答对！已记录本次识记成果。</div>`
          : `<div style="margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--wrong-bg);color:var(--wrong);font-size:13px;font-weight:800;">存在答错项，该学生已自动收录至错题本与艾宾浩斯复习队列。</div>`;
        actionArea = summaryBanner + renderFullProfileCard(student);
      }
    } else {
      actionArea = `<div style="margin-top:12px;font-size:12px;color:var(--text-sub);text-align:center;"> 本位学生已选 ${answeredCount}/${totalSubQ} 项（本轮交卷后统一批改，可随时在右上角答题卡直接交卷） </div>`;
    }
    return `<div class="subq-list">${qsHtml}</div>${actionArea}`;
  }
  function renderFullProfileCard(student) {
    const kvs = getAllFieldDefs()
      .filter(f => String(student[f.key] || '').trim() !== '')
      .map(f => `<div><span class="profile-kv-label">${escapeHtml(f.label)}：</span><span class="profile-kv-val">${escapeHtml(student[f.key] || '未填写')}</span></div>`).join('');
    return `<div class="full-profile-card"><div style="font-size:13px;font-weight:800;color:var(--primary);">完整学情档案核对</div><div class="full-profile-grid">${kvs}</div></div>`;
  }
  function selectQuizOption(fieldKey, value) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    const deferred = isDeferredSubmitSession();
    if (st.submitted && !deferred) return;
    st.selected[fieldKey] = value;
    if (!deferred && appConfig.autoSubmitQuiz) {
      const allPicked = st.questions.every(q => st.selected[q.fieldKey] !== undefined);
      if (allPicked) {
        submitCurrentQuizItem();
        return;
      }
    }
    renderCurrentQuizItem(true);
    if (appConfig.reinforceScroll) {
      const body = document.getElementById('quizScrollBody');
      if (body) body.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }
  function submitCurrentQuizItem() {
    if (!activeSession || isDeferredSubmitSession()) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    if (st.submitted) return;
    const missing = st.questions.filter(q => st.selected[q.fieldKey] === undefined);
    if (missing.length > 0) {
      showToast(`还有 ${missing.length} 项未选择（如：${missing[0].label}）`);
      return;
    }
    const fieldResults = {};
    let allOk = true;
    st.questions.forEach(q => { const ok = st.selected[q.fieldKey] === q.correctVal; fieldResults[q.fieldKey] = ok; if (!ok) allOk = false; });
    st.submitted = true;
    st.isAllCorrect = allOk;
    recordStudentOutcome(sid, allOk, fieldResults, activeSession.reviewKind || 'quiz');
    renderCurrentQuizItem(true);
  }
  function navigateQuiz(delta) {
    if (!activeSession) return;
    const nextIdx = activeSession.index + delta;
    if (nextIdx < 0) return showToast('已经是第一位学生');
    if (nextIdx >= activeSession.ids.length) {
      handleQuizNextAction();
      return;
    }
    activeSession.index = nextIdx;
    renderCurrentQuizItem(false);
  }
  function countUnansweredInSession() {
    if (!activeSession) return { unansweredStudents: 0, partialStudents: 0 };
    let unansweredStudents = 0;
    let partialStudents = 0;
    activeSession.ids.forEach(sid => {
      const st = activeSession.itemStates[sid];
      if (activeSession.studyMode === 'quiz') {
        if (!st || !st.questions || !st.questions.length) {
          unansweredStudents++;
          return;
        }
        const picked = Object.keys(st.selected || {}).length;
        if (picked === 0) unansweredStudents++;
        else if (picked < st.questions.length) partialStudents++;
      } else if (activeSession.studyMode === 'flash') {
        if (!st || !st.ebRated) unansweredStudents++;
      } else if (activeSession.studyMode === 'write') { if (!st || !st.hw || !st.hw.rated) unansweredStudents++; }
    });
    return { unansweredStudents, partialStudents };
  }
  function handleQuizNextAction() {
    if (!activeSession) return;
    const isLast = activeSession.index >= activeSession.ids.length - 1;
    if (!isLast) {
      activeSession.index += 1;
      renderCurrentQuizItem(false);
      return;
    }
    if (isDeferredSubmitSession()) {
      const { unansweredStudents, partialStudents } = countUnansweredInSession();
      const totalMissing = unansweredStudents + partialStudents;
      if (totalMissing > 0) {
        if (!confirm(`检测到还有 ${totalMissing} 位学生未作答或存在漏选题，确定现在交卷评分吗？`)) return;
      }
      finishBatchSession();
      return;
    }
    if (activeSession.sessKey) {
      delete userStore.unfinishedSessions[activeSession.sessKey];
      saveUserStore();
    }
    showToast('本组练习已全部完成！');
    exitQuizToHome(true);
  }
  function openPhotoZoom(sid) {
    const st = studentById.get(sid);
    if (!st || !st.photo) return;
    document.getElementById('photoZoomImg').src = st.photo;
    openModal('photoZoomModal');
  }
  function openSheetDrawer() {
    if (!activeSession) return;
    const deferred = isDeferredSubmitSession();
    document.getElementById('sheetDrawerTitle').textContent = `学生题卡（共 ${activeSession.ids.length} 位）`;
    const grid = document.getElementById('sheetGridContainer');
    grid.innerHTML = activeSession.ids.map((sid, idx) => {
      const st = activeSession.itemStates[sid];
      let cls = '';
      if (idx === activeSession.index) cls = 'current';
      else if (deferred) {
        const pickedAll = st && st.questions && st.questions.every(q => st.selected[q.fieldKey] !== undefined);
        if (pickedAll) cls = 'done-ok';
      } else if (st && st.isAllCorrect === true) {
        cls = 'done-ok';
      } else if (st && st.isAllCorrect === false) { cls = 'done-err'; }
      return `<div class="sheet-cell ${cls}" onclick="jumpToQuizIndex(${idx})">${idx + 1}</div>`;
    }).join('');
    const { unansweredStudents, partialStudents } = countUnansweredInSession();
    const totalMissing = unansweredStudents + partialStudents;
    const hintEl = document.getElementById('sheetUnansweredHint');
    if (hintEl) {
      if (totalMissing > 0) {
        hintEl.style.display = 'block';
        hintEl.textContent = `提醒：当前还有 ${unansweredStudents} 位未答${partialStudents > 0 ? `、${partialStudents} 位漏答部分小题` : ''}。`;
      } else { hintEl.style.display = 'none'; }
    }
    const submitBtn = document.getElementById('btnSheetSubmitExam');
    if (submitBtn) { submitBtn.textContent = deferred ? '直接交卷评分' : '结束并交卷'; }
    openModal('sheetDrawerModal');
  }
  function submitFromSheetDrawer() {
    if (!activeSession) return;
    const { unansweredStudents, partialStudents } = countUnansweredInSession();
    const totalMissing = unansweredStudents + partialStudents;
    if (totalMissing > 0) {
      const msg = `还有 ${unansweredStudents} 位学生未作答${partialStudents > 0 ? `、${partialStudents} 位存在漏选题` : ''}，确定直接交卷吗？`;
      if (!confirm(msg)) return;
    }
    closeModal('sheetDrawerModal');
    if (isDeferredSubmitSession()) {
      finishBatchSession();
    } else {
      if (activeSession.sessKey) {
        delete userStore.unfinishedSessions[activeSession.sessKey];
        saveUserStore();
      }
      showToast('已结束本组练习并保存全部已作答记录');
      exitQuizToHome(true);
    }
  }
  function jumpToQuizIndex(idx) {
    if (!activeSession) return;
    activeSession.index = idx;
    closeModal('sheetDrawerModal');
    renderCurrentQuizItem();
  }
  function switchWrongSubTab(tab) {
    currentWrongSubTab = tab === 'fav' ? 'fav' : 'all';
    renderWrongPane();
  }
  function setReviewStrategy(strategy) {
    if (currentWrongSubTab === 'fav') {
      appConfig.favReviewMode = strategy === 'ebbinghaus' ? 'ebbinghaus' : 'normal';
    } else { appConfig.wrongReviewMode = strategy; }
    saveConfig();
    renderWrongPane();
  }
  function setReviewStudyMode(mode) {
    appConfig.reviewStudyMode = normalizeMode(mode);
    saveConfig();
    renderWrongPane();
  }
  function setReviewBatchSize(n) {
    if (currentWrongSubTab === 'fav') appConfig.favBatchSize = Number(n);
    else appConfig.wrongBatchSize = Number(n);
    saveConfig();
    renderWrongPane();
  }
  function setCustomBatchSize(val) {
    const n = parseInt(val, 10);
    if (!isNaN(n) && n > 0) { setReviewBatchSize(n); }
  }
  function getPoolByKind(kind) {
    const mapObj = kind === 'fav' ? (userStore.favorites || {}) : (userStore.wrongSet || {});
    return Object.keys(mapObj).map(id => studentById.get(id)).filter(Boolean);
  }
  function sortAndSlicePool(list, kind, strategy, batchSize) {
    const nowTs = Date.now();
    let pool = list.slice();
    if (strategy === 'ebbinghaus') {
      pool = pool.filter(s => isStudentEbbinghausDue(s.studentId, kind, nowTs));
      pool.sort((a, b) => getStudentLastTouchAt(a.studentId, kind) - getStudentLastTouchAt(b.studentId, kind));
    } else if (strategy === 'errorRate' && kind !== 'fav') {
      pool.sort((a, b) => {
        const ma = getStudentErrorMetrics(a.studentId);
        const mb = getStudentErrorMetrics(b.studentId);
        if (mb.errorRate !== ma.errorRate) return mb.errorRate - ma.errorRate;
        return mb.wrong - ma.wrong;
      });
    } else { pool = shuffle(pool); }
    if (batchSize > 0 && pool.length > batchSize) { pool = pool.slice(0, batchSize); }
    return pool;
  }
  function renderWrongPane() {
    const kind = currentWrongSubTab;
    const isFav = kind === 'fav';
    const wrongPoolAll = getPoolByKind('all');
    const favPoolAll = getPoolByKind('fav');
    document.getElementById('badgeWrongCount').textContent = wrongPoolAll.length ? `(${wrongPoolAll.length})` : '';
    document.getElementById('badgeFavCount').textContent = favPoolAll.length ? `(${favPoolAll.length})` : '';
    document.getElementById('subtabWrongAll').classList.toggle('active', !isFav);
    document.getElementById('subtabWrongFav').classList.toggle('active', isFav);
    const strategy = isFav ? (appConfig.favReviewMode || 'normal') : (appConfig.wrongReviewMode || 'normal');
    const batchSize = isFav ? (appConfig.favBatchSize ?? 20) : (appConfig.wrongBatchSize ?? 20);
    document.getElementById('btnStrategyErrorRate').style.display = isFav ? 'none' : 'inline-block';
    document.getElementById('btnStrategyNormal').classList.toggle('active', strategy === 'normal');
    document.getElementById('btnStrategyErrorRate').classList.toggle('active', !isFav && strategy === 'errorRate');
    document.getElementById('btnStrategyEbbinghaus').classList.toggle('active', strategy === 'ebbinghaus');
    document.getElementById('btnReviewModeQuiz').classList.toggle('active', normalizeMode(appConfig.reviewStudyMode) === 'quiz');
    document.getElementById('btnReviewModeFlash').classList.toggle('active', appConfig.reviewStudyMode === 'flash');
    document.getElementById('btnReviewModeWrite').classList.toggle('active', appConfig.reviewStudyMode === 'write');
    const descEl = document.getElementById('wrongStrategyDesc');
    if (strategy === 'ebbinghaus') {
      descEl.textContent = '艾宾浩斯抗遗忘模式：按递增间隔（12h / 1天 / 2天 / 4天 / 7天）自动跳过冷却期内学生，仅推送到期复习名单。';
    } else if (!isFav && strategy === 'errorRate') {
      descEl.textContent = '错误率优先模式：按历史错误率与累计答错次数从高到低排序，优先攻克最容易记混的高频顽固学生。';
    } else { descEl.textContent = isFav ? '普通收藏复习模式：自选人数自由复习全部已收藏学生。' : '普通错题复习模式：自选人数自由复习全部累计错题学生。'; }
    document.querySelectorAll('#wrongBatchPills .count-pill').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-batch')) === Number(batchSize));
    });
    const customInp = document.getElementById('wrongCustomBatchInput');
    if (customInp && document.activeElement !== customInp) {
      customInp.value = [0, 10, 15, 20, 30, 50].includes(Number(batchSize)) ? '' : String(batchSize);
    }
    const pool = isFav ? favPoolAll : wrongPoolAll;
    const duePool = pool.filter(s => isStudentEbbinghausDue(s.studentId, kind));
    const targetPool = strategy === 'ebbinghaus' ? duePool : pool;
    const sessPrefix = `${kind}_${strategy}__`;
    const allSess = userStore.unfinishedSessions[sessPrefix + 'ALL'];
    const topBtn = document.getElementById('btnStartWrongDirect');
    const topRestart = document.getElementById('btnRestartWrongDirect');
    if (allSess && allSess.ids && allSess.ids.length > 0) {
      topBtn.textContent = `继续 (${(allSess.index || 0) + 1}/${allSess.ids.length})`;
      topRestart.style.display = 'inline-flex';
    } else {
      const cnt = batchSize > 0 ? Math.min(batchSize, targetPool.length) : targetPool.length;
      topBtn.textContent = targetPool.length > 0 ? `全库开练 (${cnt}人)` : '暂无可练';
      topRestart.style.display = 'none';
    }
    const container = document.getElementById('wrongListContent');
    if (!pool.length) {
      container.innerHTML = `<div style="text-align:center;padding:42px 16px;color:var(--text-muted);font-size:13px;">${isFav ? '暂无收藏学生。在练习页点击右上角星标即可收藏。' : '暂无错题记录，继续保持！'}</div>`;
      return;
    }
    if (strategy === 'ebbinghaus' && !duePool.length) {
      container.innerHTML = `<div style="text-align:center;padding:34px 18px;color:var(--correct);font-size:13px;font-weight:700;line-height:1.6;">今日艾宾浩斯待复习名单已清空！<br><span style="color:var(--text-sub);font-weight:500;">（累计 ${pool.length} 人均处于抗遗忘冷却期内，切换至「错误率优先」或「普通复习」可随时加练）</span></div>`;
      return;
    }
    const planned = batchSize > 0 ? Math.min(batchSize, targetPool.length) : targetPool.length;
    const hasSess = !!(allSess && allSess.ids && allSess.ids.length > 0);
    let descHtml = '';
    if (strategy === 'ebbinghaus') {
      descHtml = `艾宾浩斯到期 <strong style="color:var(--primary);">${duePool.length}</strong> 人 · 累计 ${pool.length} 人`;
    } else if (!isFav && strategy === 'errorRate') {
      let multiWrong = 0, maxRate = 0;
      pool.forEach(s => {
        const m = getStudentErrorMetrics(s.studentId);
        if (m.wrong >= 2) multiWrong++;
        if (m.errorRate > maxRate) maxRate = m.errorRate;
      });
      descHtml = `累计错题 <strong style="color:var(--primary);">${pool.length}</strong> 人 · 反复错 ${multiWrong} 人 · 最高错误率 ${Math.round(maxRate * 100)}%`;
    } else {
      descHtml = `累计${isFav ? '收藏' : '错题'} <strong style="color:var(--primary);">${pool.length}</strong> 人 · 艾宾浩斯到期 ${duePool.length} 人`;
    }
    const btnsHtml = targetPool.length === 0
      ? `<span style="font-size:12px;color:var(--correct);font-weight:800;">今日已清</span>`
      : hasSess
        ? `<div style="display:flex;gap:6px;flex-shrink:0;"><button class="flat-btn sm" onclick="startWrongOrFavDirect(true)">重练</button><button class="flat-btn primary sm" onclick="startWrongOrFavDirect(false)">继续</button></div>`
        : `<button class="flat-btn primary sm" onclick="startWrongOrFavDirect(true)">练习 ${planned} 人</button>`;
    container.innerHTML = `<div class="wrong-subject-card"><div style="min-width:0;flex:1;"><div style="font-size:15px;font-weight:900;color:var(--text-main);">学情考核 · ${isFav ? '我的收藏' : '全部错题'}</div><div style="font-size:12px;color:var(--text-sub);margin-top:4px;">${descHtml}</div> ${hasSess ?`<div style="font-size:11.5px;color:var(--primary);margin-top:4px;font-weight:700;">上次练到第 ${(allSess.index || 0) + 1}/${allSess.ids.length} 位</div>`: ''} </div> ${btnsHtml} </div>`;
  }
  function startWrongOrFavDirect(forceRestart) { startWrongOrFavByMajor('ALL', forceRestart); }
  function startWrongOrFavByMajor(majorName, forceRestart) {
    const kind = currentWrongSubTab;
    const strategy = kind === 'fav' ? (appConfig.favReviewMode || 'normal') : (appConfig.wrongReviewMode || 'normal');
    const batchSize = kind === 'fav' ? (appConfig.favBatchSize ?? 20) : (appConfig.wrongBatchSize ?? 20);
    const sessKey = `${kind}_${strategy}__${majorName}`;
    if (!forceRestart && userStore.unfinishedSessions[sessKey]?.ids?.length) {
      const sess = userStore.unfinishedSessions[sessKey];
      launchSession({
        title: `${kind === 'fav' ? '收藏复习' : '错题复习'} · ${majorName === 'ALL' ? '全库' : majorName}`,
        ids: sess.ids,
        studyMode: appConfig.reviewStudyMode || 'quiz',
        isExam: false,
        sessKey,
        startIndex: sess.index || 0,
        reviewKind: kind
      });
      return;
    }
    let pool = getPoolByKind(kind);
    if (majorName !== 'ALL') { pool = pool.filter(s => (s.major || '未分专业') === majorName); }
    const picked = sortAndSlicePool(pool, kind, strategy, batchSize);
    if (!picked.length) return showToast('当前条件下暂无可复习的学生');
    launchSession({
      title: `${kind === 'fav' ? '收藏复习' : '错题复习'} · ${majorName === 'ALL' ? '全库' : majorName}`,
      ids: picked.map(s => s.studentId),
      studyMode: appConfig.reviewStudyMode || 'quiz',
      isExam: false,
      sessKey,
      startIndex: 0,
      reviewKind: kind
    });
  }
  function renderExamPane() {
    const sel = document.getElementById('examScopeSelect');
    const prevVal = sel.value || 'ALL';
    const opts = [
      `<option value="ALL">全部学生（随机抽测 · ${allStudents.length} 人）</option>`
    ];
    if (hasFieldInBank('isKeyConcern')) {
      const cnt = allStudents.filter(s => s.isKeyConcern === '是').length;
      if (cnt > 0) opts.push(`<option value="KEY">重点关注学生（${cnt} 人）</option>`);
    }
    if (hasFieldInBank('isFinanciallyNeedy')) {
      const cnt = allStudents.filter(s => s.isFinanciallyNeedy === '是').length;
      if (cnt > 0) opts.push(`<option value="NEEDY">困难生专场（${cnt} 人）</option>`);
    }
    sel.innerHTML = opts.join('');
    if (Array.from(sel.options).some(o => o.value === prevVal)) sel.value = prevVal;
    document.querySelectorAll('#examCountPills .count-pill').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-cnt')) === Number(appConfig.examCount));
    });
    const fields = getEffectiveQuizFields();
    document.getElementById('examActiveFieldsLabel').textContent = fields.map(getFieldLabel).join('、');
    const hist = userStore.examHistory || [];
    document.getElementById('examHistoryCount').textContent = `${hist.length} 份`;
    const histEl = document.getElementById('examHistoryList');
    if (!hist.length) {
      histEl.innerHTML = `<div style="text-align:center;padding:24px;font-size:12.5px;color:var(--text-muted);">暂无抽测记录，点击上方按钮开始第一次学情抽测。</div>`;
      return;
    }
    histEl.innerHTML = hist.slice(0, 20).map(item => `<div style="border:1.5px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--bg);display:flex;justify-content:space-between;align-items:center;gap:8px;"><div style="min-width:0;flex:1;"><div style="font-size:13.5px;font-weight:800;color:var(--text-main);">${escapeHtml(item.title)}</div><div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;"> ${new Date(item.ts).toLocaleString()} · 耗时 ${formatDuration(item.durationSec)} · 全对 ${item.correct}/${item.total} 人 </div></div><span class="tag-chip ${item.rate >= 80 ? 'correct' : (item.rate >= 60 ? 'warn' : 'danger')}">${item.rate}%</span></div>`).join('');
  }
  function setExamCount(n) {
    appConfig.examCount = Number(n);
    saveConfig();
    renderExamPane();
  }
  function startMockExam() {
    if (!allStudents.length) return showToast('请先导入学生数据包');
    const scope = document.getElementById('examScopeSelect').value || 'ALL';
    let pool = [];
    let title = '全库随机抽测';
    if (scope === 'ALL') {
      pool = allStudents;
    } else if (scope === 'KEY') {
      pool = allStudents.filter(s => s.isKeyConcern === '是');
      title = '重点关注学生抽测';
    } else if (scope === 'NEEDY') {
      pool = allStudents.filter(s => s.isFinanciallyNeedy === '是');
      title = '困难生专场抽测';
    } else if (scope.startsWith('MAJOR:')) {
      const m = scope.slice(6);
      pool = allStudents.filter(s => (s.major || '未分专业') === m);
      title = `${m} 抽测`;
    }
    if (!pool.length) return showToast('所选范围内暂无学生');
    let picked = shuffle(pool);
    if (appConfig.examCount > 0 && picked.length > appConfig.examCount) { picked = picked.slice(0, appConfig.examCount); }
    launchSession({
      title: `${title}（${picked.length}人）`,
      ids: picked.map(s => s.studentId),
      studyMode: 'quiz',
      isExam: true,
      sessKey: null
    });
  }
  function finishBatchSession() {
    if (!activeSession) return;
    const ids = activeSession.ids;
    const durationSec = activeSession.elapsedSec;
    const title = activeSession.title;
    const isExam = !!activeSession.isExam;
    let fullCorrectCount = 0;
    const wrongIds = [];
    const fieldAgg = {};
    ids.forEach(sid => {
      const st = getOrCreateItemState(sid);
      const fieldRes = {};
      let allOk = true;
      st.questions.forEach(q => {
        const ok = st.selected[q.fieldKey] === q.correctVal;
        fieldRes[q.fieldKey] = ok;
        if (!fieldAgg[q.fieldKey]) fieldAgg[q.fieldKey] = { total: 0, correct: 0 };
        fieldAgg[q.fieldKey].total += 1;
        if (ok) fieldAgg[q.fieldKey].correct += 1;
        if (!ok) allOk = false;
      });
      if (allOk) fullCorrectCount++;
      else wrongIds.push(sid);
      recordStudentOutcome(sid, allOk, fieldRes, isExam ? 'exam' : 'quiz');
    });
    const rate = ids.length ? Math.round((fullCorrectCount / ids.length) * 100) : 0;
    const fieldRates = {};
    Object.entries(fieldAgg).forEach(([k, v]) => { fieldRates[k] = v.total ? Math.round((v.correct / v.total) * 100) : 0; });
    if (isExam) {
      const record = {
        id: `exam_${Date.now()}`,
        title,
        ts: Date.now(),
        total: ids.length,
        correct: fullCorrectCount,
        rate,
        durationSec,
        fieldRates,
        wrongIds
      };
      userStore.examHistory.unshift(record);
      if (userStore.examHistory.length > 50) userStore.examHistory.length = 50;
      saveUserStore();
    }
    lastExamWrongIds = wrongIds;
    clearInterval(quizTimerHandle);
    clearAutoSessionDraft();
    if (activeSession.sessKey) {
      delete userStore.unfinishedSessions[activeSession.sessKey];
      saveUserStore();
    }
    activeSession = null;
    document.getElementById('quizView').classList.remove('active');
    const dimsHtml = Object.entries(fieldRates).map(([k, r]) => `<div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px;padding:6px 0;border-bottom:1px solid var(--border);"><span style="font-weight:700;">${escapeHtml(getFieldLabel(k))}</span><span style="font-weight:800;color:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--warn)' : 'var(--wrong)')};">${r}%</span></div>`).join('');
    document.getElementById('examResultBody').innerHTML = `<div style="text-align:center;padding:12px;border-radius:10px;background:var(--bg);border:1.5px solid var(--border);"><div style="font-size:30px;font-weight:900;color:var(--primary);">${rate}%</div><div style="font-size:12.5px;color:var(--text-sub);margin-top:4px;">全对 ${fullCorrectCount} / ${ids.length} 人 · 耗时 ${formatDuration(durationSec)}</div></div><div style="margin-top:10px;"><div style="font-size:12.5px;font-weight:800;color:var(--text-sub);margin-bottom:4px;">各维度正确率剖析</div> ${dimsHtml} </div><div style="margin-top:10px;font-size:12px;color:var(--text-sub);"> ${wrongIds.length ?`本轮答错 ${wrongIds.length} 名学生，已全部自动收录至错题本。`: '全部学生均一次答对，表现非常出色！'} </div>`;
    document.getElementById('btnExamReviewWrong').style.display = wrongIds.length ? 'inline-flex' : 'none';
    openModal('examResultModal');
    switchBottomTab(currentBottomTab);
  }
  function reviewExamWrongs() {
    closeModal('examResultModal');
    if (!lastExamWrongIds.length) return;
    launchSession({ title: '本次抽测错题强化', ids: lastExamWrongIds, studyMode: 'flash', isExam: false, sessKey: null });
  }
  const PRESENCE_META = {
    '逾期待核': { cls: 'st-overdue', color: '#dc2626', priority: 5, label: '逾期待核' },
    '逾期待批': { cls: 'st-verify',  color: '#7c3aed', priority: 4, label: '逾期待批' },
    '待核销':   { cls: 'st-return',  color: '#ea580c', priority: 3, label: '待核销' },
    '离校':     { cls: 'st-leaving', color: '#d97706', priority: 2, label: '离校' },
    '待批假':   { cls: 'st-approved',color: '#2563eb', priority: 1, label: '待批假' },
    '在校':     { cls: 'st-in',      color: '#10b981', priority: 0, label: '在校' }
  };
  const LEAVE_NEXT_ACTION = {
    '待审批': { label: '审批通过', next: '已批准' },
    '已批准': { label: '确认离校', next: '请假中' },
    '请假中': { label: '登记返校', next: '待销假' },
    '待销假': { label: '确认销假', next: '已销假' }
  };
  function parseLeaveDateMs(raw, isEnd = false) {
    const s = String(raw || '').trim();
    if (!s) return NaN;
    const norm = s.replace(/\//g, '-').replace(' ', 'T');
    const full = norm.length === 10 ? (norm + (isEnd ? 'T23:59:59' : 'T00:00:00')) : norm;
    const ms = Date.parse(full);
    return Number.isFinite(ms) ? ms : NaN;
  }
  function formatLeaveRange(r) {
    const fmt = (v) => String(v || '').replace('T', ' ').slice(5, 16);
    const a = fmt(r.startAt);
    const b = fmt(r.endAt);
    if (a && b) return `${a} ~ ${b}`;
    return a || b || '时间未填';
  }
  function evalLeaveRowPresence(row, nowMs = Date.now()) {
    const a = parseLeaveDateMs(row.startAt, false);
    const b = parseLeaveDateMs(row.endAt, true);
    const state = String(row.status || '').trim();
    const bucket = String(row.taskBucket || '').trim();
    if (state === '已销假' || state === '已驳回' || bucket === '销假已办') return null;
    if (bucket === '销假待办' || state === '待销假') {
      if (Number.isFinite(b) && nowMs > b) return PRESENCE_META['逾期待核'];
      return PRESENCE_META['待核销'];
    }
    if (bucket === '请假待办' || ['待审批', '审核中'].includes(state)) {
      if (Number.isFinite(b) && nowMs > b) return PRESENCE_META['逾期待批'];
      return PRESENCE_META['待批假'];
    }
    if (state === '请假中') {
      if (Number.isFinite(b) && nowMs > b) return PRESENCE_META['逾期待核'];
      return PRESENCE_META['离校'];
    }
    if (!Number.isFinite(a) || !Number.isFinite(b) || a > b || a > nowMs) return null;
    if (['已批准', '已通过', '审核通过', '已完成'].includes(state) && nowMs <= b) return PRESENCE_META['离校'];
    return null;
  }
  function getLeaveStatusStyle(row) {
    const p = evalLeaveRowPresence(row);
    if (p) return p;
    if (row.status === '已销假' || row.taskBucket === '销假已办') return PRESENCE_META['在校'];
    if (row.status === '已驳回') return { cls: 'st-in', label: '已驳回' };
    return PRESENCE_META['在校'];
  }
  function computeStudentPresence(studentId, nowMs = Date.now()) {
    const sid = String(studentId || '').trim();
    let bestMeta = PRESENCE_META['在校'];
    let bestRec = null;
    for (let i = 0; i < leaveRecords.length; i++) {
      const r = leaveRecords[i];
      if (String(r.studentNumber || '').trim() !== sid) continue;
      const p = evalLeaveRowPresence(r, nowMs);
      if (!p) continue;
      if (!bestRec || p.priority > bestMeta.priority || (p.priority === bestMeta.priority && String(r.startAt || '') > String(bestRec.startAt || ''))) {
        bestMeta = p;
        bestRec = r;
      }
    }
    const ov = presenceOverrides[sid];
    if (ov && PRESENCE_META[ov.label]) {
      return { ...PRESENCE_META[ov.label], record: bestRec, manualOverride: ov };
    }
    return { ...bestMeta, record: bestRec };
  }
  async function setManualStudentPresence(sid, value) {
    const cleanSid = String(sid || '').trim();
    if (!cleanSid) return;
    if (!value || value === 'AUTO' || !PRESENCE_META[value]) {
      delete presenceOverrides[cleanSid];
      showToast('已恢复为同步自动判断');
    } else {
      presenceOverrides[cleanSid] = { label: value, updatedAt: new Date().toISOString() };
      showToast(`已手动设为「${value}」（不会被同步覆盖）`);
    }
    try { await idbSetKv('presenceOverrides', presenceOverrides); } catch (e) {}
    renderLeavePane();
    renderHomePane();
    if (currentDetailStudentId === cleanSid) openStudentDetailModal(cleanSid);
  }
  function getLeaveHomeQuickSummary() {
    if (!allStudents.length) return '导入学生后查看在校状态';
    const nowMs = Date.now();
    let away = 0, overdue = 0;
    allStudents.forEach(s => {
      const p = computeStudentPresence(s.studentId, nowMs);
      if (p.priority > 0) away++;
      if (p.label === '逾期待核' || p.label === '待核销') overdue++;
    });
    if (away === 0) return `全员在校 (${allStudents.length}人) · 0 异常`;
    return `离校/待核 ${away} 人${overdue ? `（含急核 ${overdue} 人）` : ''}`;
  }
  async function saveLeaveRecordsToIdb() {
    leaveRecords.sort((a, b) => String(b.startAt || '').localeCompare(String(a.startAt || '')));
    try { await idbSetKv('leaveRecords', leaveRecords); } catch (e) {}
  }
  let leaveCalendarSelectedDay = '';
  function normalizeLeaveRecord(raw, idx = 0) {
    const num = String(raw.studentNumber || raw.studentId || raw.number || '').replace(/^school:/, '').trim();
    const stu = studentById.get(num);
    const name = String(raw.studentName || raw.name || '').trim() || (stu?.name || '未知学生');
    const startAt = String(raw.startAt || raw.start || '').trim().replace(' ', 'T').replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):\d{2}$/, '$1');
    const endAt = String(raw.endAt || raw.end || '').trim().replace(' ', 'T').replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):\d{2}$/, '$1');
    const status = String(raw.status || raw.leaveState || raw.state || '请假中').trim() || '校方状态未知';
    const id = String(raw.id || raw.externalId || `${num}_${startAt}_${endAt}_${idx}`).trim();
    return {
      id,
      rawWid: String(raw.rawWid || raw.id || '').trim(),
      studentNumber: num,
      studentName: name,
      status,
      flowLabel: String(raw.flowLabel || '').trim(),
      leaveType: String(raw.leaveType || '事假').trim(),
      startAt,
      endAt,
      leaveLen: String(raw.leaveLen || '').trim(),
      createdAt: String(raw.createdAt || '').trim(),
      dormitory: String(raw.dormitory || stu?.dormitory || stu?.['宿舍'] || '').trim(),
      phone: String(raw.phone || stu?.phone || '').trim(),
      proveAttr: String(raw.proveAttr || '').trim(),
      opAttr: String(raw.opAttr || '').trim(),
      taskId: String(raw.taskId || '').trim(),
      nodeId: String(raw.nodeId || '').trim(),
      defKey: String(raw.defKey || '').trim(),
      flowStatus: String(raw.flowStatus != null ? raw.flowStatus : '').trim(),
      recordKind: raw.recordKind === 'return' ? 'return' : 'leave',
      taskBucket: String(raw.taskBucket || (raw.recordKind === 'return' ? (['待销假', '待审批', '审核中'].includes(status) ? '销假待办' : '销假已办') : (['待审批', '审核中'].includes(status) ? '请假待办' : '请假已办'))).trim(),
      destination: String(raw.destination || '').trim(),
      summary: String(raw.summary || raw.reason || '').trim(),
      source: String(raw.source || 'import')
    };
  }
  async function mergeLeaveRecords(incoming, replaceSynced = false) {
    const base = replaceSynced ? leaveRecords.filter(r => r.source === 'manual') : leaveRecords;
    const map = new Map(base.map(r => [r.id, r]));
    let added = 0, updated = 0;
    incoming.forEach((raw, idx) => {
      const rec = normalizeLeaveRecord(raw, idx);
      if (!rec.studentNumber) return;
      if (map.has(rec.id)) { map.set(rec.id, rec); updated++; }
      else { map.set(rec.id, rec); added++; }
    });
    leaveRecords = Array.from(map.values());
    await saveLeaveRecordsToIdb();
    return { added, updated, total: leaveRecords.length };
  }
  function localDateStr(d) {
    const dt = d instanceof Date ? d : new Date(d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }
  function getLeaveRangeBounds() {
    const sEl = document.getElementById('leaveRangeStart');
    const eEl = document.getElementById('leaveRangeEnd');
    const today = localDateStr(new Date());
    const d30 = localDateStr(Date.now() - 30 * 86400000);
    if (sEl && !sEl.value) sEl.value = d30;
    if (eEl && !eEl.value) eEl.value = today;
    return { start: sEl?.value || d30, end: eEl?.value || today };
  }
  function recordOverlapsRange(r, startDay, endDay) {
    const a = String(r.startAt || r.createdAt || '').slice(0, 10);
    const b = String(r.endAt || a).slice(0, 10);
    if (!a) return true;
    return b >= startDay && a <= endDay;
  }
  function switchLeaveSubView(view) {
    leaveSubView = ['presence', 'dorm', 'mentor', 'info', 'calendar', 'chart'].includes(view) ? view : 'presence';
    renderLeavePane();
  }
  let dormFilterBuilding = 'ALL';
  let dormOnlyAway = false;
  function setDormFilterBuilding(bldg) {
    dormFilterBuilding = bldg || 'ALL';
    renderLeavePane();
  }
  function toggleDormOnlyAway() {
    dormOnlyAway = !dormOnlyAway;
    renderLeavePane();
  }
  function selectLeaveCalendarDay(dayStr) {
    leaveCalendarSelectedDay = leaveCalendarSelectedDay === dayStr ? '' : dayStr;
    renderLeavePane();
  }
  function setLeaveFilter(key) {
    leaveFilterKey = key || 'ALL';
    renderLeavePane();
  }
  let mentorSelected = 'ALL';
  let infoField = '__dorm';
  function setMentorFilter(v) { mentorSelected = v || 'ALL'; renderLeavePane(); }
  function setInfoField(v) { infoField = v || '__dorm'; renderLeavePane(); }
  function findStudentExtra(student, labelRe, excludeRe = null) {
    const customList = Array.isArray(packMeta?.customFields) ? packMeta.customFields : [];
    for (const cf of customList) {
      const lbl = String(cf?.label || '');
      if (cf && labelRe.test(lbl) && (!excludeRe || !excludeRe.test(lbl))) {
        const v = String(student[cf.key] || '').trim();
        if (v) return v;
      }
    }
    for (const [k, raw] of Object.entries(student)) {
      if (k !== 'photo' && labelRe.test(k) && (!excludeRe || !excludeRe.test(k))) {
        const v = String(raw || '').trim();
        if (v) return v;
      }
    }
    return '';
  }
  function getStudentMentor(student) {
    return (
      findStudentExtra(student, /^导师1姓名$/) ||
      findStudentExtra(student, /(导师|辅导员|班主任|班导).*姓名|姓名.*(导师|辅导员|班主任|班导)/) ||
      findStudentExtra(student, /导师|辅导员|班主任|班导/, /工号|编号|电话|手机|邮箱|id/i) ||
      findStudentExtra(student, /导师|辅导员|班主任|班导/) ||
      '未登记导师'
    );
  }
  function getInfoFieldOptions() {
    const defs = getAllFieldDefs().filter(f => !['name', 'studentId'].includes(f.key)).map(f => ({ key: f.key, label: f.label }));
    return [{ key: '__dorm', label: '宿舍' }, { key: '__mentor', label: '导师' }, ...defs];
  }
  function getInfoValue(student, key) {
    if (key === '__dorm') { const d = getStudentDorm(student); return d === '未登记宿舍' ? '' : d; }
    if (key === '__mentor') { const m = getStudentMentor(student); return m === '未登记导师' ? '' : m; }
    return String(student[key] || '').trim();
  }
  function getStudentDorm(student) {
    if (!student) return '未登记宿舍';
    const preferred = ['现住宿地址', '住宿地址', 'dormitory', '宿舍', '宿舍号', '宿舍地址', '寝室', '寝室号'];
    for (const k of preferred) {
      const v = String(student[k] || '').trim();
      if (v) return v;
    }
    const extra = findStudentExtra(student, /现住宿|住宿|宿舍|寝室/);
    if (extra) return extra;
    const rec = leaveRecords.find(r => r.studentNumber === student.studentId && r.dormitory);
    return rec ? rec.dormitory : '未登记宿舍';
  }
  function parseDormBuildingRoom(rawDorm) {
    const raw = String(rawDorm || '').trim();
    if (!raw || raw === '未登记宿舍') return { building: '未登记宿舍', room: '待补充' };
    // 常见格式：仙林校区北区3栋302 / 北区3幢302室 / 03号楼-405 / 西苑2#201 / 12舍301 / 3-302
    const m1 = raw.match(/^(.*?(?:\d+|[一二三四五六七八九十]+|[A-Za-z]+)(?:号楼|栋|幢|楼|舍|#))[\s\-_\/]*([A-Za-z]?\d{2,5})(?:室|房|号)?(?:[^\d].*)?$/);
    if (m1) {
      return { building: m1[1].replace(/[\s\-_]+$/, '').trim(), room: m1[2].trim() };
    }
    const m2 = raw.match(/^(.+?)[\s\-_\/]+([A-Za-z]?\d{3,5})(?:室|房|号)?(?:[^\d].*)?$/);
    if (m2) {
      return { building: m2[1].trim(), room: m2[2].trim() };
    }
    const m3 = raw.match(/^(.*?)(\d{3,4})(?:室|房|号|[\-\s]*床.*)?$/);
    if (m3 && m3[1].trim()) {
      return { building: m3[1].replace(/[\s\-_]+$/, '').trim(), room: m3[2].trim() };
    }
    return { building: raw, room: '—' };
  }
  function renderLeavePane() {
    const nowMs = Date.now();
    const todayStr = localDateStr(new Date());
    const subEl = document.getElementById('leaveTodaySubtitle');
    if (subEl) subEl.textContent = `今日 ${todayStr} 在校状态`;
    const range = getLeaveRangeBounds();
    const counts = { '在校': 0, '离校': 0, '待批假': 0, '待核销': 0, '逾期待批': 0, '逾期待核': 0 };
    const rosterPresence = allStudents.map(s => {
      const p = computeStudentPresence(s.studentId, nowMs);
      counts[p.label] = (counts[p.label] || 0) + 1;
      return { student: s, presence: p, dorm: getStudentDorm(s) };
    });
    rosterPresence.sort((a, b) => (b.presence.priority - a.presence.priority) || String(a.student.studentId).localeCompare(String(b.student.studentId), 'zh-CN'));
    const filterOrder = [
      { key: '在校', cls: 'st-in', color: '#10b981' },
      { key: '离校', cls: 'st-leaving', color: '#d97706' },
      { key: '待批假', cls: 'st-approved', color: '#2563eb' },
      { key: '待核销', cls: 'st-return', color: '#ea580c' },
      { key: '逾期待批', cls: 'st-verify', color: '#7c3aed' },
      { key: '逾期待核', cls: 'st-overdue', color: '#dc2626' }
    ];
    const summaryEl = document.getElementById('leaveStatusSummaryGrid');
    if (summaryEl) {
      summaryEl.innerHTML = filterOrder.map(f => {
        const active = leaveFilterKey === f.key;
        return `<button class="leave-filter-chip ${active ? 'active' : ''}" onclick="setLeaveFilter('${active ? 'ALL' : f.key}')"><span class="leave-filter-num" style="color:${f.color};">${counts[f.key] || 0}</span><span class="leave-filter-lbl"><span class="status-dot ${f.cls}"></span>${f.key}</span></button>`;
      }).join('');
    }
    ['presence', 'dorm', 'mentor', 'info', 'calendar', 'chart'].forEach(v => {
      const id = 'btnLeaveView' + v.charAt(0).toUpperCase() + v.slice(1);
      document.getElementById(id)?.classList.toggle('active', leaveSubView === v);
    });
    const metaEl = document.getElementById('leaveSyncMetaText');
    if (metaEl) {
      const filterHint = leaveFilterKey !== 'ALL' ? ` · 筛选：${leaveFilterKey}` : '';
      metaEl.textContent = `记录 ${leaveRecords.length} 条${leaveLastSyncText ? ` · ${leaveLastSyncText}` : ''}${filterHint}`;
    }
    const q = String(document.getElementById('leaveSearchInput')?.value || '').trim().toLowerCase();
    const container = document.getElementById('leaveListContent');
    if (!container) return;

    const rangeRecords = leaveRecords.filter(r => {
      if (!recordOverlapsRange(r, range.start, range.end)) return false;
      const stMeta = getLeaveStatusStyle(r);
      if (leaveFilterKey !== 'ALL' && stMeta.label !== leaveFilterKey) return false;
      if (!q) return true;
      return `${r.studentNumber} ${r.studentName} ${r.dormitory} ${r.status} ${r.destination} ${r.summary} ${r.leaveType}`.toLowerCase().includes(q);
    });

    if (leaveSubView === 'presence') {
      if (!allStudents.length) {
        container.innerHTML = `<div style="text-align:center;padding:38px 16px;color:var(--text-muted);font-size:13px;">请先导入学生数据包，即可在此查看每位学生今日（${todayStr}）的在校状态。</div>`;
        return;
      }
      const list = rosterPresence.filter(({ student, presence, dorm }) => {
        if (leaveFilterKey !== 'ALL' && presence.label !== leaveFilterKey) return false;
        if (!q) return true;
        return `${student.studentId} ${student.name} ${dorm} ${student.major || ''} ${student.phone || ''} ${presence.record?.destination || ''}`.toLowerCase().includes(q);
      });
      if (!list.length) {
        container.innerHTML = `<div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">当前条件下暂无学生。</div>`;
        return;
      }
      container.innerHTML = list.slice(0, 200).map(({ student, presence, dorm }) => {
        const subLine = presence.record
          ? `${formatLeaveRange(presence.record)}${presence.record.destination ? ` · ${presence.record.destination}` : ''}`
          : `${dorm !== '未登记宿舍' ? dorm + ' · ' : ''}${student.major || '未分专业'}`;
        return `<div class="leave-student-card ${presence.cls}" onclick="openStudentDetailModal('${escapeHtml(student.studentId)}')">${student.photo ? `<img class="search-avatar-thumb" src="${student.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`}<div style="flex:1;min-width:0;"><div style="display:flex;align-items:center;gap:6px;"><span class="status-dot ${presence.cls}"></span><span style="font-size:14px;font-weight:600;color:var(--text-main);">${escapeHtml(student.name)}</span><span style="font-size:11.5px;color:var(--text-sub);">${escapeHtml(student.studentId)}</span></div><div style="font-size:11.5px;color:var(--text-sub);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(subLine)}</div></div><span class="status-pill-badge ${presence.cls}">${escapeHtml(presence.label)}</span></div>`;
      }).join('');
    } else if (leaveSubView === 'dorm') {
      const allBuildingSet = new Set();
      const buildingMap = new Map();
      const sourceList = rosterPresence.length
        ? rosterPresence
        : Array.from(new Map(leaveRecords.map(r => [r.studentNumber, { student: { studentId: r.studentNumber, name: r.studentName }, presence: computeStudentPresence(r.studentNumber, nowMs), dorm: r.dormitory || '未登记宿舍' }])).values());
      sourceList.forEach(item => {
        const { building } = parseDormBuildingRoom(item.dorm);
        allBuildingSet.add(building);
      });
      const allBuildings = Array.from(allBuildingSet).sort((a, b) => {
        if (a === '未登记宿舍') return 1;
        if (b === '未登记宿舍') return -1;
        return a.localeCompare(b, 'zh-CN', { numeric: true });
      });
      if (dormFilterBuilding !== 'ALL' && !allBuildingSet.has(dormFilterBuilding)) {
        dormFilterBuilding = 'ALL';
      }
      sourceList.forEach(item => {
        if (leaveFilterKey !== 'ALL' && item.presence.label !== leaveFilterKey) return;
        if (dormOnlyAway && item.presence.priority <= 0) return;
        if (q && !`${item.dorm} ${item.student.name} ${item.student.studentId}`.toLowerCase().includes(q)) return;
        const { building, room } = parseDormBuildingRoom(item.dorm);
        if (dormFilterBuilding !== 'ALL' && building !== dormFilterBuilding) return;
        if (!buildingMap.has(building)) buildingMap.set(building, new Map());
        const roomMap = buildingMap.get(building);
        if (!roomMap.has(room)) roomMap.set(room, []);
        roomMap.get(room).push(item);
      });
      const filterBarHtml = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <button type="button" class="flat-btn sm ${dormOnlyAway ? 'primary' : ''}" style="padding:5px 10px;font-size:12px;flex-shrink:0;" onclick="toggleDormOnlyAway()">${dormOnlyAway ? '✓ 仅看异常·离校' : '仅看异常·离校'}</button>
        ${allBuildings.length > 0 ? `<select class="flat-select" style="width:auto;min-width:130px;padding:4px 10px;font-size:12px;" onchange="setDormFilterBuilding(this.value)"><option value="ALL"${dormFilterBuilding === 'ALL' ? ' selected' : ''}>全部楼栋 (${allBuildings.length})</option>${allBuildings.map(b => `<option value="${escapeHtml(b)}"${dormFilterBuilding === b ? ' selected' : ''}>${escapeHtml(b)}</option>`).join('')}</select>` : ''}
      </div>`;
      if (!buildingMap.size) {
        container.innerHTML = `${filterBarHtml}<div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">当前筛选条件下暂无宿舍数据。</div>`;
        return;
      }
      const buildingEntries = Array.from(buildingMap.entries()).sort((a, b) => {
        if (a[0] === '未登记宿舍') return 1;
        if (b[0] === '未登记宿舍') return -1;
        return a[0].localeCompare(b[0], 'zh-CN', { numeric: true });
      });
      container.innerHTML = filterBarHtml + `<div class="dorm-building-grid">${buildingEntries.map(([bldgName, roomMap]) => {
        const allMembers = Array.from(roomMap.values()).flat();
        const awayCnt = allMembers.filter(m => m.presence.priority > 0).length;
        const roomEntries = Array.from(roomMap.entries()).sort((a, b) => a[0].localeCompare(b[0], 'zh-CN', { numeric: true }));
        const rowsHtml = roomEntries.map(([roomNo, members]) => {
          const sortedMembers = members.slice().sort((a, b) => (b.presence.priority - a.presence.priority) || String(a.student.name || '').localeCompare(String(b.student.name || ''), 'zh-CN'));
          const chipsHtml = sortedMembers.map(m => {
            const stTag = m.presence.label !== '在校' ? `<span class="dorm-stu-st">${escapeHtml(m.presence.label)}</span>` : '';
            return `<button type="button" class="dorm-stu-chip ${m.presence.cls}" title="${escapeHtml(m.student.name)} · ${escapeHtml(m.presence.label)}" onclick="openStudentDetailModal('${escapeHtml(m.student.studentId)}')"><span class="status-dot ${m.presence.cls}"></span><span>${escapeHtml(m.student.name)}</span>${stTag}</button>`;
          }).join('');
          return `<div class="dorm-room-row"><div class="dorm-room-no">${escapeHtml(roomNo)}</div><div class="dorm-room-students">${chipsHtml}</div></div>`;
        }).join('');
        const statColor = awayCnt ? 'var(--wrong)' : 'var(--correct)';
        const statTxt = awayCnt ? `异常/离校 ${awayCnt}/${allMembers.length}` : `全员在校 ${allMembers.length}人`;
        return `<div class="dorm-building-card"><div class="dorm-building-hdr"><div class="dorm-building-title">${escapeHtml(bldgName)}</div><span class="dorm-building-stat" style="color:${statColor};">${statTxt}</span></div><div>${rowsHtml}</div></div>`;
      }).join('')}</div>`;
    } else if (leaveSubView === 'mentor') {
      if (!allStudents.length) {
        container.innerHTML = `<div style="text-align:center;padding:38px 16px;color:var(--text-muted);font-size:13px;">请先导入学生数据包（需含「导师/辅导员/班主任」列）。</div>`;
        return;
      }
      const groups = new Map();
      const nameSet = new Set();
      rosterPresence.forEach(item => {
        const m = getStudentMentor(item.student);
        nameSet.add(m);
        if (leaveFilterKey !== 'ALL' && item.presence.label !== leaveFilterKey) return;
        if (dormOnlyAway && item.presence.priority <= 0) return;
        if (mentorSelected !== 'ALL' && m !== mentorSelected) return;
        if (q && !`${m} ${item.student.name} ${item.student.studentId}`.toLowerCase().includes(q)) return;
        if (!groups.has(m)) groups.set(m, []);
        groups.get(m).push(item);
      });
      if (mentorSelected !== 'ALL' && !nameSet.has(mentorSelected)) mentorSelected = 'ALL';
      const mentorNames = Array.from(nameSet).sort((a, b) => (a === '未登记导师') - (b === '未登记导师') || a.localeCompare(b, 'zh-CN'));
      const bar = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;"><button type="button" class="flat-btn sm ${dormOnlyAway ? 'primary' : ''}" style="padding:5px 10px;font-size:12px;flex-shrink:0;" onclick="toggleDormOnlyAway()">${dormOnlyAway ? '✓ 仅看异常·离校' : '仅看异常·离校'}</button><select class="flat-select" style="width:auto;min-width:130px;padding:4px 10px;font-size:12px;" onchange="setMentorFilter(this.value)"><option value="ALL"${mentorSelected === 'ALL' ? ' selected' : ''}>全部导师 (${mentorNames.length})</option>${mentorNames.map(n => `<option value="${escapeHtml(n)}"${mentorSelected === n ? ' selected' : ''}>${escapeHtml(n)}</option>`).join('')}</select></div>`;
      if (!groups.size) {
        container.innerHTML = `${bar}<div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">当前筛选条件下暂无学生。</div>`;
        return;
      }
      const entries = Array.from(groups.entries()).sort((a, b) => (a[0] === '未登记导师') - (b[0] === '未登记导师') || a[0].localeCompare(b[0], 'zh-CN'));
      container.innerHTML = bar + `<div class="dorm-building-grid">${entries.map(([mentor, members]) => {
        const away = members.filter(m => m.presence.priority > 0).length;
        const chips = members.slice().sort((a, b) => (b.presence.priority - a.presence.priority) || String(a.student.studentId).localeCompare(String(b.student.studentId))).map(m => {
          const tag = m.presence.label !== '在校' ? `<span class="dorm-stu-st">${escapeHtml(m.presence.label)}</span>` : '';
          return `<button type="button" class="dorm-stu-chip ${m.presence.cls}" onclick="openStudentDetailModal('${escapeHtml(m.student.studentId)}')"><span class="status-dot ${m.presence.cls}"></span><span>${escapeHtml(m.student.name)}</span>${tag}</button>`;
        }).join('');
        return `<div class="dorm-building-card"><div class="dorm-building-hdr"><div class="dorm-building-title">${escapeHtml(mentor)}</div><span class="dorm-building-stat" style="color:${away ? 'var(--wrong)' : 'var(--correct)'};">${away ? `异常/离校 ${away}/${members.length}` : `全员在校 ${members.length}人`}</span></div><div class="dorm-room-students" style="padding:10px 12px;">${chips}</div></div>`;
      }).join('')}</div>`;
    } else if (leaveSubView === 'info') {
      if (!allStudents.length) {
        container.innerHTML = `<div style="text-align:center;padding:38px 16px;color:var(--text-muted);font-size:13px;">请先导入学生数据包。</div>`;
        return;
      }
      const opts = getInfoFieldOptions();
      if (!opts.some(o => o.key === infoField)) infoField = opts[0].key;
      const cur = opts.find(o => o.key === infoField);
      const bar = `<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px;color:var(--text-sub);"><span>显示字段</span><select class="flat-select" style="width:auto;min-width:120px;padding:4px 10px;font-size:12px;" onchange="setInfoField(this.value)">${opts.map(o => `<option value="${escapeHtml(o.key)}"${o.key === infoField ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select></div>`;
      const rows = rosterPresence.map(item => ({ ...item, val: getInfoValue(item.student, infoField) })).filter(item => {
        if (leaveFilterKey !== 'ALL' && item.presence.label !== leaveFilterKey) return false;
        return !q || `${item.student.name} ${item.student.studentId} ${item.val}`.toLowerCase().includes(q);
      });
      container.innerHTML = bar + (rows.length ? rows.slice(0, 300).map(({ student, presence, val }) => `<div class="leave-student-card ${presence.cls}" onclick="openStudentDetailModal('${escapeHtml(student.studentId)}')">${student.photo ? `<img class="search-avatar-thumb" src="${student.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`}<div style="flex:1;min-width:0;"><div style="display:flex;align-items:center;gap:6px;"><span class="status-dot ${presence.cls}"></span><span style="font-size:14px;font-weight:600;">${escapeHtml(student.name)}</span><span style="font-size:11.5px;color:var(--text-sub);">${escapeHtml(student.studentId)}</span></div><div style="font-size:12px;color:var(--text-sub);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(cur.label)}：${escapeHtml(val || '—')}</div></div><span class="status-pill-badge ${presence.cls}">${escapeHtml(presence.label)}</span></div>`).join('') + (rows.length > 300 ? `<div style="text-align:center;padding:10px;font-size:12px;color:var(--text-muted);">仅显示前 300 人，请用搜索缩小范围</div>` : '') : `<div style="text-align:center;padding:34px 16px;color:var(--text-muted);font-size:13px;">当前条件下暂无学生。</div>`);
    } else if (leaveSubView === 'calendar') {
      const endDateObj = new Date(range.end + 'T00:00:00');
      const year = endDateObj.getFullYear();
      const month = endDateObj.getMonth();
      const firstDay = new Date(year, month, 1).getDay();
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const dayMap = new Map();
      for (let d = 1; d <= daysInMonth; d++) {
        const ds = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const hits = rangeRecords.filter(r => r.status !== '已驳回' && recordOverlapsRange(r, ds, ds));
        dayMap.set(ds, hits);
      }
      let cells = '';
      for (let i = 0; i < firstDay; i++) cells += `<div class="calendar-day-cell empty"></div>`;
      for (let d = 1; d <= daysInMonth; d++) {
        const ds = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const cnt = (dayMap.get(ds) || []).length;
        const lvl = cnt === 0 ? '' : (cnt <= 2 ? 'heatmap-1' : (cnt <= 5 ? 'heatmap-2' : (cnt <= 10 ? 'heatmap-3' : 'heatmap-4')));
        const sel = leaveCalendarSelectedDay === ds ? 'selected' : '';
        const isTd = ds === todayStr ? 'is-today' : '';
        cells += `<div class="calendar-day-cell ${lvl} ${sel} ${isTd}" onclick="selectLeaveCalendarDay('${ds}')"><span class="calendar-day-num">${d}</span><span class="calendar-day-cnt">${cnt ? cnt + '人' : ''}</span></div>`;
      }
      const focusDay = leaveCalendarSelectedDay || (dayMap.has(todayStr) ? todayStr : '');
      const focusList = focusDay ? (dayMap.get(focusDay) || []) : [];
      container.innerHTML = `<div class="flat-card" style="padding:12px;"><div style="font-size:13.5px;font-weight:600;margin-bottom:8px;">${year}年${month + 1}月 请假分布日历（点击日期查看名单）</div><div class="calendar-week-row" style="margin-bottom:6px;"><span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span></div><div class="calendar-grid">${cells}</div></div>${focusDay ? `<div style="margin-top:8px;"><div style="font-size:12.5px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">${focusDay} 当日请销假记录（${focusList.length} 条）</div>${focusList.length ? focusList.map(r => { const stMeta = getLeaveStatusStyle(r); return `<div class="leave-student-card ${stMeta.cls}" onclick="openLeaveRecordDetail('${escapeHtml(r.id)}')" style="cursor:pointer;"><div style="flex:1;"><strong style="font-size:13.5px;">${escapeHtml(r.studentName)}</strong> <span style="font-size:11.5px;color:var(--text-sub);">${escapeHtml(r.studentNumber)} · ${escapeHtml(formatLeaveRange(r))}</span></div><span class="status-pill-badge ${stMeta.cls}">${escapeHtml(r.status)}</span></div>`; }).join('') : '<div style="font-size:12px;color:var(--text-muted);padding:12px 0;">当日全员在校</div>'}</div>` : ''}`;
    } else if (leaveSubView === 'chart') {
      const startMs = Date.parse(range.start + 'T00:00:00');
      const endMs = Date.parse(range.end + 'T00:00:00');
      const spanDays = Math.min(31, Math.max(1, Math.round((endMs - startMs) / 86400000) + 1));
      const bars = [];
      for (let i = 0; i < spanDays; i++) {
        const ds = localDateStr(endMs - (spanDays - 1 - i) * 86400000);
        const cnt = rangeRecords.filter(r => r.status !== '已驳回' && recordOverlapsRange(r, ds, ds)).length;
        bars.push({ day: ds.slice(5), cnt });
      }
      const maxBar = Math.max(1, ...bars.map(b => b.cnt));
      const typeCounts = {};
      const stuCounts = new Map();
      rangeRecords.forEach(r => {
        const tp = r.leaveType || '其他';
        typeCounts[tp] = (typeCounts[tp] || 0) + 1;
        const k = r.studentNumber;
        if (!stuCounts.has(k)) stuCounts.set(k, { id: k, name: r.studentName, count: 0 });
        stuCounts.get(k).count++;
      });
      const topStudents = Array.from(stuCounts.values()).sort((a, b) => b.count - a.count).slice(0, 8);
      container.innerHTML = `<div class="flat-card" style="padding:14px;"><div style="font-size:13.5px;font-weight:600;margin-bottom:10px;">每日离校趋势（${range.start} 至 ${range.end}）</div><div style="display:flex;align-items:flex-end;gap:3px;height:110px;padding-top:10px;border-bottom:1px solid var(--border);">${bars.map(b => `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;" title="${b.day}: ${b.cnt}人"><div style="width:100%;max-width:14px;height:${Math.max(4, Math.round((b.cnt / maxBar) * 84))}px;background:${b.cnt ? 'var(--primary)' : 'var(--border)'};border-radius:3px 3px 0 0;"></div></div>`).join('')}</div><div style="display:flex;justify-content:space-between;font-size:10.5px;color:var(--text-muted);margin-top:4px;"><span>${bars[0]?.day || ''}</span><span>峰值 ${Math.max(...bars.map(b => b.cnt))} 人</span><span>${bars[bars.length - 1]?.day || ''}</span></div></div><div class="flat-card" style="padding:14px;margin-top:10px;"><div style="font-size:13.5px;font-weight:600;margin-bottom:8px;">请假类型分布（共 ${rangeRecords.length} 条）</div>${Object.entries(typeCounts).map(([tp, c]) => `<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:12px;"><span style="width:52px;color:var(--text-sub);">${escapeHtml(tp)}</span><div style="flex:1;height:8px;background:var(--bg);border-radius:4px;overflow:hidden;"><div style="width:${Math.round(c / Math.max(1, rangeRecords.length) * 100)}%;height:100%;background:var(--primary);"></div></div><span style="width:36px;text-align:right;font-variant-numeric:tabular-nums;">${c}</span></div>`).join('') || '<div style="font-size:12px;color:var(--text-muted);">暂无数据</div>'}</div><div class="flat-card" style="padding:14px;margin-top:10px;"><div style="font-size:13.5px;font-weight:600;margin-bottom:8px;">区间内高频请假学生</div>${topStudents.map(s => `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:12.5px;"><span style="cursor:pointer;font-weight:600;" onclick="openStudentDetailModal('${escapeHtml(s.id)}')">${escapeHtml(s.name)} <span style="font-weight:400;color:var(--text-sub);">${escapeHtml(s.id)}</span></span><div style="display:flex;align-items:center;gap:8px;"><span>${s.count} 次</span><button class="flat-btn sm" style="padding:2px 8px;font-size:11px;" onclick="exportStudentLeaveZip('${escapeHtml(s.id)}')">导出ZIP</button></div></div>`).join('') || '<div style="font-size:12px;color:var(--text-muted);">暂无数据</div>'}</div>`;
    }
  }
  async function openLeaveRecordDetail(recId) {
    const r = leaveRecords.find(x => x.id === recId);
    if (!r) return;
    const stMeta = getLeaveStatusStyle(r);
    const kindTxt = r.recordKind === 'return' ? '销假记录' : '请假记录';
    document.getElementById('leaveDetailModalTitle').textContent = `${r.studentName} · ${kindTxt}`;
    const expBtn = document.getElementById('btnLeaveDetailExportZip');
    if (expBtn) expBtn.onclick = () => exportStudentLeaveZip(r.studentNumber);
    const rows = [
      ['学号', r.studentNumber],
      ['状态', r.status],
      ['假别', r.leaveType || '事假'],
      ['时间', formatLeaveRange(r) + (r.leaveLen ? `（${r.leaveLen}）` : '')],
      ['宿舍', r.dormitory || '未登记'],
      ['去向', r.destination || '未填写'],
      ['事由', r.summary || '未填写'],
      ['创建时间', r.createdAt || '—']
    ];
    const nextAct = LEAVE_NEXT_ACTION[r.status];
    const isPendingApproval = (String(r.taskBucket || '').includes('待办') || ['待审批', '待销假', '审核中'].includes(r.status)) && r.source !== 'manual';
    const approveBtnHtml = isPendingApproval ? `<button class="flat-btn primary sm" onclick="approveLeaveRecordRemote('${escapeHtml(r.id)}')">同意通过</button>` : '';
    const bodyEl = document.getElementById('leaveDetailModalBody');
    bodyEl.innerHTML = `<div>${rows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--border);"><span style="color:var(--text-sub);flex-shrink:0;">${k}</span><span style="color:var(--text-main);text-align:right;word-break:break-word;">${escapeHtml(v)}</span></div>`).join('')}</div><div id="leaveDetailAttBox" style="padding-top:4px;"><div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">请假附件（证明材料 / 家长导师意见）</div><div style="font-size:12px;color:var(--text-muted);">${(r.proveAttr || r.opAttr) ? '正在从同步主机加载附件...' : '该记录无上传附件'}</div></div><div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:8px;">${approveBtnHtml}${nextAct ? `<button class="flat-btn sm" onclick="advanceLeaveRecord('${escapeHtml(r.id)}');closeModal('leaveDetailModal')">${nextAct.label}</button>` : ''}<button class="flat-btn danger sm" onclick="deleteLeaveRecord('${escapeHtml(r.id)}');closeModal('leaveDetailModal')">删除记录</button></div>`;
    openModal('leaveDetailModal');
    const tokens = [r.proveAttr, r.opAttr].filter(Boolean);
    if (tokens.length) {
      const box = document.getElementById('leaveDetailAttBox');
      const renderAttError = (msg) => {
        if (box) box.innerHTML = `<div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:4px;">请假附件</div><div style="font-size:12px;color:var(--text-muted);">${escapeHtml(msg)}</div>`;
      };
      const renderGistAttItems = (items) => {
        if (!box) return;
        box.innerHTML = `<div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">请假附件（${items.length} 个 · 来自 Gist 加密同步）</div><div style="display:flex;flex-wrap:wrap;gap:8px;">${items.map(it => {
          const safeUrl = escapeHtml(it.dataUrl || '');
          const safeName = escapeHtml(it.name || 'attachment');
          return it.isImage
            ? `<a href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener" style="display:flex;flex-direction:column;align-items:center;gap:4px;text-decoration:none;color:var(--text-sub);font-size:11px;"><img src="${safeUrl}" alt="${safeName}" style="width:92px;height:92px;object-fit:cover;border-radius:8px;border:1px solid var(--border);"><span style="max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeName}</span></a>`
            : `<a class="flat-btn sm" href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener">${safeName}</a>`;
        }).join('')}</div>`;
      };
      // 1. 优先通过主浏览器油猴插件直接拉取附件（复用浏览器登录态）
      const plug = await probeTampermonkeyPlugin(500);
      if (plug.ready) {
        try {
          const listRes = await requestPluginAction('STUPHOTO_ATT_LIST_REQUEST', { tokens }, 20000);
          const items = Array.isArray(listRes?.items) ? listRes.items : [];
          if (items.length) {
            if (box) {
              box.innerHTML = `<div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">请假附件（${items.length} 个）</div><div id="leaveAttGrid" style="display:flex;flex-wrap:wrap;gap:8px;"></div>`;
            }
            const grid = document.getElementById('leaveAttGrid');
            let rendered = 0;
            for (const it of items) {
              try {
                const f = await requestPluginAction('STUPHOTO_ATT_FILE_REQUEST', { fileId: it.fileId }, 25000);
                if (!grid || !f?.dataUrl) continue;
                const node = document.createElement('a');
                node.href = f.dataUrl;
                node.download = it.name || 'attachment';
                node.target = '_blank';
                node.rel = 'noopener';
                if (it.isImage || String(f.mime || '').startsWith('image/')) {
                  node.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:4px;text-decoration:none;color:var(--text-sub);font-size:11px;';
                  node.innerHTML = `<img src="${f.dataUrl}" alt="${escapeHtml(it.name)}" style="width:92px;height:92px;object-fit:cover;border-radius:8px;border:1px solid var(--border);"><span style="max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.name)}</span>`;
                } else {
                  node.className = 'flat-btn sm';
                  node.textContent = it.name || '下载附件';
                }
                grid.appendChild(node);
                rendered++;
              } catch (e) {}
            }
            if (rendered > 0) return;
          }
        } catch (err) {}
      }
      // 2. 其次走私人同步主机代理（Tailscale / 局域网）
      try {
        await ensureLocalBridgeBootstrap();
        const base = getSyncHostBaseUrl();
        const res = await bridgeFetch(`/api/attachments/list?tokens=${encodeURIComponent(tokens.join(','))}`, { auth: true, timeoutMs: 10000 });
        const items = (res.ok && Array.isArray(res.data?.items)) ? res.data.items : [];
        if (items.length) {
          const tokParam = encodeURIComponent(localBridgeToken || leaveSessionToken || '');
          if (box) {
            box.innerHTML = `<div style="font-size:12px;font-weight:600;color:var(--text-sub);margin-bottom:6px;">请假附件（${items.length} 个）</div><div style="display:flex;flex-wrap:wrap;gap:8px;">${items.map(it => {
              const url = `${base}/api/attachments/file?fileId=${encodeURIComponent(it.fileId)}&name=${encodeURIComponent(it.name)}&token=${tokParam}`;
              return it.isImage
                ? `<a href="${url}" target="_blank" rel="noopener" style="display:flex;flex-direction:column;align-items:center;gap:4px;text-decoration:none;color:var(--text-sub);font-size:11px;"><img src="${url}" alt="${escapeHtml(it.name)}" style="width:92px;height:92px;object-fit:cover;border-radius:8px;border:1px solid var(--border);"><span style="max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.name)}</span></a>`
                : `<a class="flat-btn sm" href="${url}" target="_blank" rel="noopener">${escapeHtml(it.name)}</a>`;
            }).join('')}</div>`;
          }
          return;
        }
      } catch (err) {}
      // 3. 回退：私有 GitHub Gist 按学生加密附件包（按需请求，72 小时后自动清除）
      await loadGistAttachmentsUI(r.studentNumber, tokens, box, renderGistAttItems, renderAttError, r.id);
    }
  }
  async function approveLeaveRecordRemote(recId) {
    const r = leaveRecords.find(x => x.id === recId);
    if (!r) return;
    const kindTxt = r.recordKind === 'return' ? '销假' : '请假';
    const comment = prompt(`确认同意通过【${r.studentName}】的${kindTxt}申请？\n请输入审核意见（直接确定默认“同意”）：`, '同意');
    if (comment === null) return;
    showToast('正在提交校方审批...', 2800);
    try {
      await ensureLocalBridgeBootstrap();
      const res = await bridgeFetch('/api/leaves/approve', {
        method: 'POST', auth: true,
        jsonBody: { recordId: recId, comment: comment.trim() || '同意' },
        timeoutMs: 30000
      });
      if (res.status === 401 && res.data?.code === 'LOGIN_REQUIRED') {
        throw new Error('工作电脑同步主机的校方会话已过期，请先在工作电脑登录续期');
      }
      if (!res.ok) throw new Error(res.data?.error || `HTTP ${res.status}`);
      showToast('审核通过！正在刷新列表...', 2600);
      closeModal('leaveDetailModal');
      await bridgeAutoSyncLeaves(false, false);
    } catch (err) {
      showToast(`审批失败：${err.message || '请通过 Tailscale/本机连接工作电脑同步主机'}`, 3600);
    }
  }
  async function exportStudentLeaveZip(sid) {
    if (!sid) return;
    const stu = studentById.get(sid) || { studentId: sid, name: leaveRecords.find(r => r.studentNumber === sid)?.studentName || sid };
    const recs = leaveRecords.filter(r => r.studentNumber === sid);
    showToast('正在打包该生 Excel 与全部附件...', 2500);
    try {
      await ensureLocalBridgeBootstrap();
      const base = getSyncHostBaseUrl();
      const resp = await fetch(`${base}/api/export/student-zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localBridgeToken || leaveSessionToken}` },
        body: JSON.stringify({ student: stu, records: recs })
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${sid}_${stu.name || '学生'}_请销假档案.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      showToast('已导出该生完整档案 (.zip)', 2500);
    } catch (err) {
      // 无同步主机时降级导出本地 JSON
      const payload = JSON.stringify({ student: stu, records: recs, exportedAt: new Date().toISOString() }, null, 2);
      triggerBlobDownload(payload, `${sid}_${stu.name || '学生'}_请销假记录.json`, 'application/json;charset=utf-8');
      showToast('同步主机未连接，已降级导出本地 JSON 记录', 3000);
    }
  }
  function exportCurrentStudentLeaveZip() {
    if (currentDetailStudentId) exportStudentLeaveZip(currentDetailStudentId);
  }
  function bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function openAuthKeyDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(AUTH_KEY_IDB_NAME, 1);
      req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys'); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function getDeviceAesKey() {
    if (!window.crypto || !window.crypto.subtle) return null;
    try {
      const db = await openAuthKeyDb();
      try {
        const existing = await new Promise((resolve, reject) => {
          const tx = db.transaction('keys', 'readonly');
          const req = tx.objectStore('keys').get('device-aes-gcm-v1');
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
        if (existing) return existing;
        const created = await window.crypto.subtle.generateKey(
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
        await new Promise((resolve, reject) => {
          const tx = db.transaction('keys', 'readwrite');
          const req = tx.objectStore('keys').put(created, 'device-aes-gcm-v1');
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        });
        return created;
      } finally { db.close(); }
    } catch (e) { return null; }
  }
  async function saveEncryptedLeaveAuth(payload) {
    const key = await getDeviceAesKey();
    if (!key) throw new Error('当前浏览器不支持 Web Crypto 加密（需 HTTPS 或 localhost）');
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    const cipherBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    const savedAt = new Date().toLocaleString();
    const envelope = { v: 1, alg: 'AES-GCM', iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(cipherBuf)), savedAt };
    localStorage.setItem(STORAGE_KEY_LEAVE_AUTH_ENC, JSON.stringify(envelope));
    leaveAuthSavedAt = savedAt;
  }
  let gistConfig = { gistId: '', token: '', passphrase: '', autoPush: true };
  async function fetchWithRetry(url, options = {}, timeoutMs = 20000, retries = 2) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const resp = await fetch(url, { ...options, signal: ctrl ? ctrl.signal : undefined });
        if (timer) clearTimeout(timer);
        return resp;
      } catch (err) {
        if (timer) clearTimeout(timer);
        lastErr = err;
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
          continue;
        }
      }
    }
    let host = url;
    try { host = new URL(url).host; } catch (e) {}
    const isAbort = lastErr && lastErr.name === 'AbortError';
    const reason = isAbort ? '连接超时' : '网络请求失败（Failed to fetch）';
    throw new Error(`${reason}：无法访问 ${host}，请检查手机网络/切换 5G 或 Wi-Fi 后重试`);
  }
  const GIST_REQ_FILE = 'stuphoto_req.enc.json';
  let forceGistAtt = false;
  const gistHeaders = (tok, json = false) => {
    const h = { 'Accept': 'application/vnd.github+json' };
    if (tok) h['Authorization'] = `Bearer ${tok}`;
    if (json) h['Content-Type'] = 'application/json';
    return h;
  };
  async function gistAttFileName(pw, sid) {
    const te = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', te.encode(pw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, te.encode(`att:${sid}`)));
    return `stuphoto_a_${Array.from(sig).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20)}.enc.json`;
  }
  async function fetchGistFiles(gid, tok) {
    const resp = await fetchWithRetry(`https://api.github.com/gists/${encodeURIComponent(gid)}`, { headers: gistHeaders(tok), cache: 'no-store' }, 20000, 1);
    if (!resp.ok) throw new Error(`GitHub API HTTP ${resp.status}`);
    return (await resp.json()).files || {};
  }
  async function readGistFileEnv(file) {
    let raw = file.content || '';
    if ((file.truncated || !raw) && file.raw_url) raw = await (await fetchWithRetry(file.raw_url, { cache: 'no-store' }, 20000, 1)).text();
    return JSON.parse(raw);
  }
  async function encryptGistJson(obj, pw) {
    const te = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const base = await crypto.subtle.importKey('raw', te.encode(pw), { name: 'PBKDF2' }, false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj))));
    return { v: 2, alg: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iter: 100000, salt: bytesToBase64(salt), iv: bytesToBase64(iv), ct: bytesToBase64(ct), updatedAt: new Date().toISOString() };
  }
  async function requestGistAttachments(gid, tok, pw, sid) {
    const env = await encryptGistJson({ ids: [sid], at: Date.now() }, pw);
    const resp = await fetchWithRetry(`https://api.github.com/gists/${encodeURIComponent(gid)}`, {
      method: 'PATCH', headers: gistHeaders(tok, true),
      body: JSON.stringify({ files: { [GIST_REQ_FILE]: { content: JSON.stringify(env) } } })
    }, 20000, 1);
    if (!resp.ok) throw new Error(`提交附件请求失败：GitHub API HTTP ${resp.status}（Token 需含 gist 权限）`);
  }
  function refreshGistAttachments(sid, recId) {
    forceGistAtt = true;
    if (recId) openLeaveRecordDetail(recId);
  }
  // 附件按需加载：先读 Gist 中该生的加密附件包；没有则向工作电脑提交请求队列并轮询
  async function loadGistAttachmentsUI(sid, tokens, box, render, fail, recId) {
    const gid = parseGistIdClient(gistConfig.gistId);
    const tok = String(gistConfig.token || '').trim();
    const pw = String(gistConfig.passphrase || '').trim();
    const retry = `<div style="margin-top:8px;"><button type="button" class="flat-btn sm" onclick="refreshGistAttachments('${escapeHtml(sid)}','${escapeHtml(recId)}')">重新向工作电脑拉取</button></div>`;
    const finish = (fn, arg) => { fn(arg); if (box) box.insertAdjacentHTML('beforeend', retry); };
    if (!gid || !pw) return fail('未配置私有 Gist，且油猴插件/同步主机暂不可用');
    const force = forceGistAtt;
    forceGistAtt = false;
    const show = (msg) => { if (box) box.innerHTML = `<div style="font-size:12px;color:var(--text-sub);">${escapeHtml(msg)}</div>`; };
    const consume = async (env) => {
      const plain = await decryptGistEnvelope(env, pw);
      if (plain.error) { finish(fail, plain.error); return; }
      const seen = new Set();
      const items = [];
      tokens.forEach(tk => (plain.byToken?.[tk] || []).forEach(it => { if (it?.dataUrl && !seen.has(it.fileId)) { seen.add(it.fileId); items.push(it); } }));
      if (items.length) { render(items); if (box) box.insertAdjacentHTML('beforeend', retry); }
      else finish(fail, '工作电脑已拉取，但校方未返回该记录的附件（可能已被删除）');
    };
    try {
      show('正在从私有 Gist 读取该生附件...');
      const name = await gistAttFileName(pw, sid);
      let files = await fetchGistFiles(gid, tok);
      let baseline = '';
      if (files[name]) {
        const env = await readGistFileEnv(files[name]);
        baseline = env.updatedAt || '';
        if (!force) { await consume(env); return; }
      }
      if (!tok) return fail('Gist 中还没有该生附件，需在设置中填写含 gist 权限的 Token 才能向工作电脑发起拉取请求');
      await requestGistAttachments(gid, tok, pw, sid);
      for (let i = 1; i <= 18; i++) {
        show(`已通知工作电脑拉取该生附件（通常 20～60 秒），等待中 ${i * 6}s...`);
        await new Promise(r => setTimeout(r, 6000));
        try { files = await fetchGistFiles(gid, tok); } catch (e) { continue; }
        if (files[name]) {
          const env = await readGistFileEnv(files[name]);
          if ((env.updatedAt || '') !== baseline) { await consume(env); return; }
        }
      }
      finish(fail, '等待超时：请确认工作电脑已运行「启动请销假自动同步.bat」并保持联网');
    } catch (e) {
      finish(fail, `附件读取失败：${e.message || e}`);
    }
  }
  async function cleanupGistOldAttachments() {
    const resEl = document.getElementById('gistSyncResult');
    if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">正在清理 Gist 中旧的大体积附件包...</span>`;
    try {
      await ensureLocalBridgeBootstrap();
      const r = await bridgeFetch('/api/gist/cleanup-att', { method: 'POST', auth: true, jsonBody: {}, timeoutMs: 25000 });
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      const removed = Array.isArray(r.data?.removed) ? r.data.removed : [];
      const msg = removed.length ? `已清理 ${removed.length} 个附件包：${removed.join('、')}` : '当前 Gist 已非常精简，无需清理附件包';
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">${escapeHtml(msg)}</span>`;
      showToast(msg, 2600);
    } catch (err) {
      const msg = `清理失败：${err.message || '请先在工作电脑启动同步主机'}`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(msg)}</span>`;
      showToast(msg, 3000);
    }
  }
  async function testGistConnectivity() {
    const resEl = document.getElementById('gistSyncResult');
    const gid = parseGistIdClient(gistConfig.gistId || document.getElementById('gistIdInput')?.value);
    const tok = String(gistConfig.token || document.getElementById('gistTokenInput')?.value || '').trim();
    if (!gid) return showToast('请先填写 Gist ID');
    if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">正在检测 api.github.com 连通性与 Gist 文件体积...</span>`;
    const t0 = performance.now();
    try {
      const headers = { 'Accept': 'application/vnd.github+json' };
      if (tok) headers['Authorization'] = `Bearer ${tok}`;
      const resp = await fetchWithRetry(`https://api.github.com/gists/${encodeURIComponent(gid)}`, { headers, cache: 'no-store' }, 15000, 0);
      const ms = Math.round(performance.now() - t0);
      if (!resp.ok) {
        if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">可连接 api.github.com（${ms}ms），但返回 HTTP ${resp.status}（请检查 Gist ID / Token）</span>`;
        return;
      }
      const data = await resp.json();
      const files = data?.files || {};
      const desc = Object.entries(files).map(([n, f]) => `${n} (${((f.size || 0) / 1024).toFixed(1)}KB${f.truncated ? '·已截断' : ''})`).join(' · ');
      const warnBig = Object.values(files).some(f => (f.size || 0) > 800 * 1024) ? '<br><span style="color:var(--warn);">提示：发现超过 800KB 的文件，建议点「清理旧附件包」瘦身！</span>' : '';
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">网络正常（${ms}ms）</span><br>${escapeHtml(desc || 'Gist 为空')}${warnBig}`;
    } catch (err) {
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(err.message || '无法连接 GitHub')}</span>`;
    }
  }
  function parseGistIdClient(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const m = s.match(/gist\.github\.com\/(?:[^/]+\/)?([a-fA-F0-9]{16,40})/);
    if (m) return m[1];
    return /^[a-fA-F0-9]{16,40}$/.test(s) ? s : s;
  }
  async function decryptGistEnvelope(env, passphrase) {
    if (!env || env.alg !== 'AES-256-GCM' || !env.salt || !env.iv || !env.ct) {
      throw new Error('Gist 密文格式无效');
    }
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('当前浏览器不支持 Web Crypto 解密（请使用 HTTPS 或 localhost）');
    }
    const iter = Number(env.iter) || 100000;
    const baseKey = await window.crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(String(passphrase || '')),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const aesKey = await window.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: base64ToBytes(env.salt), iterations: iter, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    let plainBuf;
    try {
      plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(env.iv) },
        aesKey,
        base64ToBytes(env.ct)
      );
    } catch (e) {
      throw new Error('解密失败，请确认解密口令与工作电脑端完全一致');
    }
    let decodedText = '';
    if (env.enc === 'gzip') {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('当前浏览器版本过旧，不支持 gzip 解压');
      }
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([plainBuf]).stream().pipeThrough(ds);
      decodedText = await new Response(stream).text();
    } else {
      decodedText = new TextDecoder().decode(plainBuf);
    }
    return JSON.parse(decodedText);
  }
  function syncGistInputsUI() {
    const idEl = document.getElementById('gistIdInput');
    const tokEl = document.getElementById('gistTokenInput');
    const pwEl = document.getElementById('gistPassphraseInput');
    const autoEl = document.getElementById('gistAutoPushChk');
    const badge = document.getElementById('gistSyncBadge');
    if (idEl && !idEl.value && gistConfig.gistId) idEl.value = gistConfig.gistId;
    if (tokEl && !tokEl.value && gistConfig.token) tokEl.value = gistConfig.token;
    if (pwEl && !pwEl.value && gistConfig.passphrase) pwEl.value = gistConfig.passphrase;
    if (autoEl) autoEl.checked = gistConfig.autoPush !== false;
    if (badge) {
      const ok = Boolean(gistConfig.gistId && gistConfig.passphrase);
      badge.textContent = ok ? '已配置' : '未配置';
      badge.style.color = ok ? 'var(--correct)' : 'var(--text-muted)';
    }
  }
  async function persistAuthBundle() {
    await saveEncryptedLeaveAuth({
      emapEntryUrl: leaveEmapEntryUrl,
      gatewayToken: leaveSessionToken,
      gist: gistConfig
    });
    updateLeaveCryptoStatusUI();
  }
  async function pushConfigToBridgeIfOnline() {
    if (!gistConfig.gistId || !gistConfig.token || !gistConfig.passphrase) return false;
    try {
      await ensureLocalBridgeBootstrap();
      const res = await bridgeFetch('/api/gist/config', {
        method: 'POST',
        auth: true,
        jsonBody: gistConfig,
        timeoutMs: 6000
      });
      return Boolean(res.ok);
    } catch (e) { return false; }
  }
  async function saveAndPullGistConfig() {
    const gid = parseGistIdClient(document.getElementById('gistIdInput')?.value);
    const tok = String(document.getElementById('gistTokenInput')?.value || '').trim();
    const pw = String(document.getElementById('gistPassphraseInput')?.value || '').trim();
    const autoPush = Boolean(document.getElementById('gistAutoPushChk')?.checked);
    const resEl = document.getElementById('gistSyncResult');
    if (!gid) return showToast('请填写私有 Gist ID 或链接');
    if (pw.length < 4) return showToast('加密口令至少需要 4 个字符');
    gistConfig = { gistId: gid, token: tok, passphrase: pw, autoPush };
    syncGistInputsUI();
    try {
      await persistAuthBundle();
    } catch (e) {
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(e.message)}</span>`;
      return showToast(e.message, 2800);
    }
    const syncedHost = await pushConfigToBridgeIfOnline();
    if (syncedHost && resEl) {
      resEl.innerHTML = `<span style="color:var(--primary);">已加密保存配置到本机与同步主机，正在拉取 Gist...</span>`;
    }
    await pullFromPrivateGist(false);
  }
  async function pullFromPrivateGist(isSilent = false) {
    const resEl = document.getElementById('gistSyncResult');
    const gid = parseGistIdClient(gistConfig.gistId || document.getElementById('gistIdInput')?.value);
    const tok = String(gistConfig.token || document.getElementById('gistTokenInput')?.value || '').trim();
    const pw = String(gistConfig.passphrase || document.getElementById('gistPassphraseInput')?.value || '').trim();
    if (!gid || !pw) {
      if (!isSilent) showToast('请先填写 Gist ID 与解密口令');
      return false;
    }
    if (resEl && !isSilent) resEl.innerHTML = `<span style="color:var(--primary);">正在从私有 GitHub Gist 拉取并解密...</span>`;
    try {
      const headers = { 'Accept': 'application/vnd.github+json' };
      if (tok) headers['Authorization'] = `Bearer ${tok}`;
      const resp = await fetchWithRetry(`https://api.github.com/gists/${encodeURIComponent(gid)}`, { headers, cache: 'no-store' }, 20000, 2);
      if (!resp.ok) throw new Error(`GitHub API HTTP ${resp.status}（私有 Gist 需填写含 gist 权限的 Token）`);
      const data = await resp.json();
      const files = data?.files || {};
      const target = files['stuphoto_leaves.enc.json'] || Object.values(files).find(f => f && (f.content || f.raw_url));
      if (!target) throw new Error('Gist 中尚未推送加密数据（请先在工作电脑点「拉取并推送 Gist」）');
      let rawContent = target.content || '';
      // GitHub Gist API 超过 ~1MB 会截断 file.content（truncated: true），此时自动拉取完整 raw_url
      if ((target.truncated || !rawContent) && target.raw_url) {
        const rawResp = await fetchWithRetry(target.raw_url, { cache: 'no-store' }, 20000, 2);
        if (!rawResp.ok) throw new Error(`拉取完整 Gist 文件失败 (HTTP ${rawResp.status})`);
        rawContent = await rawResp.text();
      }
      let env;
      try {
        env = JSON.parse(rawContent);
      } catch (e) {
        if (target.raw_url) {
          const rawResp = await fetchWithRetry(target.raw_url, { cache: 'no-store' }, 20000, 2);
          if (!rawResp.ok) throw new Error(`拉取完整 Gist 文件失败 (HTTP ${rawResp.status})`);
          env = JSON.parse(await rawResp.text());
        } else {
          throw e;
        }
      }
      const plain = await decryptGistEnvelope(env, pw);
      const rows = Array.isArray(plain.records) ? plain.records : [];
      const stats = await mergeLeaveRecords(rows, true);
      setLastAutoLeaveSyncAt(Date.now());
      leaveLastSyncText = `Gist同步 ${(plain.pushedAt || env.updatedAt || '').slice(11, 16) || new Date().toLocaleTimeString().slice(0, 5)}`;
      const sizeKB = target.size ? `（${(target.size / 1024).toFixed(1)} KB）` : '';
      const msg = `Gist 拉取并解密成功：共 ${stats.total} 条记录${sizeKB}（更新于 ${env.updatedAt || '未知'}）`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">${escapeHtml(msg)}</span>`;
      if (!isSilent) showToast(`已从私有 Gist 同步 ${rows.length} 条记录`, 2800);
      renderLeavePane();
      renderHomePane();
      return true;
    } catch (err) {
      const msg = `Gist 拉取失败：${err.message || '网络不可达'}`;
      if (resEl && !isSilent) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(msg)}</span>`;
      if (!isSilent) showToast(msg, 3200);
      return false;
    }
  }
  async function requestRemoteGistSync(isSilent = false) {
    const resEl = document.getElementById('gistSyncResult');
    const gid = parseGistIdClient(gistConfig.gistId || document.getElementById('gistIdInput')?.value);
    const tok = String(gistConfig.token || document.getElementById('gistTokenInput')?.value || '').trim();
    const pw = String(gistConfig.passphrase || document.getElementById('gistPassphraseInput')?.value || '').trim();
    if (!gid || !pw) {
      if (!isSilent) showToast('请先填写 Gist ID 与加密口令');
      return false;
    }
    if (!tok) {
      // 无 Token 时直接拉取当前 Gist
      return await pullFromPrivateGist(isSilent);
    }
    if (!isSilent) showToast('已通知工作电脑拉取最新数据并推送 Gist...', 2800);
    if (resEl && !isSilent) resEl.innerHTML = `<span style="color:var(--primary);">正在通知工作电脑拉取最新校方数据并推送 Gist...</span>`;
    try {
      const filesBefore = await fetchGistFiles(gid, tok);
      const baseUpdatedAt = filesBefore['stuphoto_leaves.enc.json']
        ? ((await readGistFileEnv(filesBefore['stuphoto_leaves.enc.json'])).updatedAt || '')
        : '';
      const env = await encryptGistJson({ sync: true, ids: [], at: Date.now() }, pw);
      const pResp = await fetchWithRetry(`https://api.github.com/gists/${encodeURIComponent(gid)}`, {
        method: 'PATCH',
        headers: gistHeaders(tok, true),
        body: JSON.stringify({ files: { [GIST_REQ_FILE]: { content: JSON.stringify(env) } } })
      }, 20000, 1);
      if (!pResp.ok) throw new Error(`HTTP ${pResp.status}（请确认 Token 含 gist 权限）`);
      for (let i = 1; i <= 10; i++) {
        if (resEl && !isSilent) resEl.innerHTML = `<span style="color:var(--primary);">已发送远程同步指令，等待工作电脑推送（${i * 4}s）...</span>`;
        await new Promise(r => setTimeout(r, 4000));
        try {
          const curFiles = await fetchGistFiles(gid, tok);
          if (curFiles['stuphoto_leaves.enc.json']) {
            const curEnv = await readGistFileEnv(curFiles['stuphoto_leaves.enc.json']);
            if ((curEnv.updatedAt || '') && curEnv.updatedAt !== baseUpdatedAt) {
              return await pullFromPrivateGist(isSilent);
            }
          }
        } catch (e) {}
      }
      // 超时仍未检测到工作电脑回推，兜底拉取当前 Gist 最新内容
      const pulled = await pullFromPrivateGist(true);
      const tip = pulled ? '暂未等到工作电脑回推（请确认电脑端 bat 在运行），已先拉取现有 Gist 数据' : '暂未等到工作电脑回推，请确认电脑端已运行「启动请销假自动同步.bat」';
      if (resEl && !isSilent) resEl.innerHTML = `<span style="color:var(--warn);">${escapeHtml(tip)}</span>`;
      if (!isSilent) showToast(tip, 3200);
      return pulled;
    } catch (err) {
      // 发送指令失败则直接尝试拉取当前 Gist
      const pulled = await pullFromPrivateGist(isSilent);
      if (!pulled && resEl && !isSilent) {
        resEl.innerHTML = `<span style="color:var(--wrong);">远程同步指令失败：${escapeHtml(err.message || err)}</span>`;
      }
      return pulled;
    }
  }
  async function pushBridgeToGistManual() {
    const resEl = document.getElementById('gistSyncResult');
    if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">正在检查同步主机并触发拉取推送...</span>`;
    // 1. 优先检测本机/Tailscale 同步主机是否在线（工作电脑端直接毫秒级触发）
    let bridgeOnline = false;
    try {
      const h = await bridgeFetch('/health', { timeoutMs: 1800 });
      bridgeOnline = Boolean(h.ok && h.data && h.data.ok);
    } catch (e) {}
    if (!bridgeOnline) {
      // 2. 手机端无直连主机时，自动走 Gist 加密指令队列通知工作电脑，彻底杜绝 Failed to fetch
      await requestRemoteGistSync(false);
      return;
    }
    try {
      await ensureLocalBridgeBootstrap();
      const gid = parseGistIdClient(document.getElementById('gistIdInput')?.value || gistConfig.gistId);
      const tok = String(document.getElementById('gistTokenInput')?.value || gistConfig.token || '').trim();
      const pw = String(document.getElementById('gistPassphraseInput')?.value || gistConfig.passphrase || '').trim();
      const autoPush = Boolean(document.getElementById('gistAutoPushChk')?.checked);
      if (gid && tok && pw.length >= 4) {
        gistConfig = { gistId: gid, token: tok, passphrase: pw, autoPush };
        await persistAuthBundle().catch(() => {});
        await bridgeFetch('/api/gist/config', { method: 'POST', auth: true, jsonBody: gistConfig, timeoutMs: 6000 });
      }
      const r = await bridgeFetch('/api/gist/push', { method: 'POST', auth: true, jsonBody: { forceSync: true }, timeoutMs: 45000 });
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      const sizeTxt = r.data?.sizeKB ? ` · 密文 ${r.data.sizeKB} KB` : '';
      const refTxt = r.data?.refreshed ? '（已先拉取校方最新数据）' : '（未检测到校方 Cookie，仅推送本地缓存）';
      const msg = `主机已加密推送 ${r.data?.lastPushCount ?? 0} 条记录${sizeTxt}到私有 Gist ${refTxt}（${r.data?.lastPushedAt || '刚刚'}）`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">${escapeHtml(msg)}</span>`;
      showToast('已推送到私有 Gist', 2600);
    } catch (err) {
      const msg = `推送失败：${err.message || '请确认工作电脑同步主机已启动并填写 Gist Token'}`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(msg)}</span>`;
      showToast(msg, 3200);
    }
  }
  async function clearGistConfig() {
    gistConfig = { gistId: '', token: '', passphrase: '', autoPush: true };
    ['gistIdInput', 'gistTokenInput', 'gistPassphraseInput'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    const resEl = document.getElementById('gistSyncResult');
    if (resEl) resEl.textContent = '已清除 Gist 配置';
    syncGistInputsUI();
    try { await persistAuthBundle(); } catch (e) {}
    try {
      await ensureLocalBridgeBootstrap();
      await bridgeFetch('/api/gist/clear', { method: 'POST', auth: true, jsonBody: {}, timeoutMs: 4000 });
    } catch (e) {}
    showToast('已清除私有 Gist 同步配置');
  }
  async function loadEncryptedLeaveAuth() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_LEAVE_AUTH_ENC);
      if (!raw) return null;
      const env = JSON.parse(raw);
      if (!env || env.alg !== 'AES-GCM' || !env.iv || !env.data) return null;
      const key = await getDeviceAesKey();
      if (!key) return null;
      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(env.iv) },
        key,
        base64ToBytes(env.data)
      );
      const obj = JSON.parse(new TextDecoder().decode(plainBuf));
      leaveAuthSavedAt = env.savedAt || '已保存';
      if (obj.emapEntryUrl) leaveEmapEntryUrl = obj.emapEntryUrl;
      if (obj.gatewayToken) leaveSessionToken = obj.gatewayToken;
      if (obj.gist && typeof obj.gist === 'object') {
        gistConfig = {
          gistId: String(obj.gist.gistId || ''),
          token: String(obj.gist.token || ''),
          passphrase: String(obj.gist.passphrase || ''),
          autoPush: obj.gist.autoPush !== false
        };
      }
      return obj;
    } catch (e) { return null; }
  }
  function updateLeaveCryptoStatusUI() {
    const txt = document.getElementById('leaveCryptoStatusText');
    const btn = document.getElementById('btnClearEncryptedLeaveAuth');
    if (!txt || !btn) return;
    let hasEnc = false;
    try { hasEnc = !!localStorage.getItem(STORAGE_KEY_LEAVE_AUTH_ENC); } catch (e) {}
    if (hasEnc) {
      txt.innerHTML = `<strong style="color:var(--correct);">已通过 AES-GCM-256 加密保存</strong>（${escapeHtml(leaveAuthSavedAt || '本机密文')}）`;
      btn.style.display = 'inline-flex';
    } else { txt.textContent = '本机未保存加密凭据（绝不明文存储 Token 或登录参数）'; btn.style.display = 'none'; }
  }
  const LOCAL_LEAVE_BRIDGE_URL = 'http://127.0.0.1:4176';
  const STORAGE_KEY_LEAVE_AUTO_SYNC_AT = 'StuPhoto_last_auto_leave_sync_at';
  let localBridgeToken = '';
  let bridgeLoginPollTimer = null;
  let tmPluginReady = false;
  let tmPluginVersion = '';
  let leaveSyncInFlight = false;
  let pendingRetryAfterLogin = false;
  let leaveAutoSyncIntervalTimer = null;
  const tmPendingRequests = new Map();
  const AUTO_SYNC_MIN_PRESETS = [0, 10, 20, 30, 60, 180, 360, 720, 1440];
  function getLeaveAutoSyncMinutes() {
    const m = Number(appConfig.leaveAutoSyncMinutes);
    if (Number.isFinite(m) && m >= 0) return m;
    const h = Number(appConfig.leaveAutoSyncHours);
    if (Number.isFinite(h) && h >= 0) return Math.round(h * 60);
    return 360; // 默认每 6 小时（360分钟）自动静默同步
  }
  function getLeaveAutoSyncHours() {
    return getLeaveAutoSyncMinutes() / 60;
  }
  function getLastAutoLeaveSyncAt() {
    try { return Number(localStorage.getItem(STORAGE_KEY_LEAVE_AUTO_SYNC_AT) || 0) || 0; } catch (e) { return 0; }
  }
  function setLastAutoLeaveSyncAt(ts) {
    try { localStorage.setItem(STORAGE_KEY_LEAVE_AUTO_SYNC_AT, String(ts)); } catch (e) {}
  }
  function formatSyncIntervalLabel(mins) {
    if (mins <= 0) return '已关闭';
    if (mins % 60 === 0 && mins >= 60) return `每 ${mins / 60} 小时`;
    return `每 ${mins} 分钟`;
  }
  function updateLeaveAutoScheduleUI() {
    const mins = getLeaveAutoSyncMinutes();
    const sel = document.getElementById('leaveAutoSyncMinSel');
    const customWrap = document.getElementById('leaveAutoSyncCustomWrap');
    const customInput = document.getElementById('leaveAutoSyncCustomMinInput');
    if (sel) {
      if (AUTO_SYNC_MIN_PRESETS.includes(mins)) {
        sel.value = String(mins);
        if (customWrap) customWrap.style.display = 'none';
      } else {
        sel.value = 'custom';
        if (customWrap) customWrap.style.display = 'inline-flex';
        if (customInput) customInput.value = String(mins);
      }
    }
    const txt = document.getElementById('leaveAutoScheduleText');
    if (!txt) return;
    if (mins <= 0) {
      txt.textContent = '自动定时同步：已关闭（仅手动点击同步）';
      return;
    }
    const label = formatSyncIntervalLabel(mins);
    const lastAt = getLastAutoLeaveSyncAt();
    if (!lastAt) {
      txt.textContent = `自动同步：${label}（就绪后立即触发）`;
      return;
    }
    const nextAt = lastAt + mins * 60 * 1000;
    const remainMin = Math.max(0, Math.ceil((nextAt - Date.now()) / 60000));
    const remainStr = remainMin >= 60
      ? `${Math.floor(remainMin / 60)}小时${remainMin % 60 ? (remainMin % 60) + '分' : ''}`
      : `${remainMin}分钟`;
    txt.textContent = remainMin === 0
      ? `自动同步：${label} · 即将自动拉取`
      : `自动同步：${label} · 下次约 ${remainStr} 后`;
  }
  async function applyLeaveAutoSyncMinutes(mins) {
    const clean = Math.max(0, Math.min(1440, Math.round(Number(mins) || 0)));
    appConfig.leaveAutoSyncMinutes = clean;
    appConfig.leaveAutoSyncHours = clean / 60;
    saveConfig();
    updateLeaveAutoScheduleUI();
    // 同步下发到工作电脑同步主机，立即生效无需重启 bat
    try {
      await ensureLocalBridgeBootstrap();
      await bridgeFetch('/api/sync/config', { method: 'POST', auth: true, jsonBody: { syncMinutes: clean }, timeoutMs: 4000 });
    } catch (e) {}
    showToast(clean > 0 ? `已设为${formatSyncIntervalLabel(clean)}自动同步` : '已关闭定时自动同步', 2200);
    if (clean > 0) maybeRunScheduledLeaveSync();
  }
  function changeLeaveAutoSyncPreset(val) {
    const customWrap = document.getElementById('leaveAutoSyncCustomWrap');
    const customInput = document.getElementById('leaveAutoSyncCustomMinInput');
    if (val === 'custom') {
      if (customWrap) customWrap.style.display = 'inline-flex';
      if (customInput) {
        if (!customInput.value) customInput.value = String(getLeaveAutoSyncMinutes() || 20);
        customInput.focus();
      }
      return;
    }
    if (customWrap) customWrap.style.display = 'none';
    applyLeaveAutoSyncMinutes(Number(val) || 0);
  }
  function applyCustomLeaveAutoSyncMin() {
    const customInput = document.getElementById('leaveAutoSyncCustomMinInput');
    const v = Math.round(Number(customInput?.value || 0));
    if (!Number.isFinite(v) || v < 1 || v > 1440) {
      return showToast('请输入 1～1440 之间的分钟数');
    }
    applyLeaveAutoSyncMinutes(v);
  }
  function changeLeaveAutoSyncHours(val) {
    applyLeaveAutoSyncMinutes(Math.round((Number(val) || 0) * 60));
  }
  function openSchoolLoginNoReferer() {
    const rawUrl = String(document.getElementById('leaveEmapEntryUrl')?.value || '').trim() || leaveEmapEntryUrl || DEFAULT_NNU_EMAP_URL;
    pendingRetryAfterLogin = true;
    openUrlNoReferrer(rawUrl);
    const resEl = document.getElementById('leaveGwTestResult');
    if (resEl) {
      resEl.innerHTML = `<span style="color:var(--primary);font-weight:700;">已无 Referer 打开校方请销假页！</span><br>在浏览器完成统一身份认证登录后，<strong>切回本页即会自动拉取全部记录</strong>（无需复制表格）。`;
    }
  }
  function probeTampermonkeyPlugin(timeoutMs = 700) {
    if (tmPluginReady) return Promise.resolve({ ready: true, version: tmPluginVersion });
    return new Promise((resolve) => {
      let settled = false;
      const onMsg = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.type !== 'STUPHOTO_PLUGIN_READY') return;
        tmPluginReady = true;
        tmPluginVersion = String(ev.data.version || '1.0.0');
        if (!settled) {
          settled = true;
          window.removeEventListener('message', onMsg);
          resolve({ ready: true, version: tmPluginVersion });
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'STUPHOTO_PLUGIN_PING' }, '*');
      setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener('message', onMsg);
          resolve({ ready: tmPluginReady, version: tmPluginVersion });
        }
      }, timeoutMs);
    });
  }
  function appendLeaveSyncLog(msg, reset = false) {
    const box = document.getElementById('leaveSyncLogBox');
    if (!box) return;
    if (reset) box.textContent = '';
    box.style.display = 'block';
    const t = new Date();
    const ts = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
    box.textContent += `[${ts}] ${msg}\n`;
    box.scrollTop = box.scrollHeight;
  }
  function requestPluginAction(type, payload = {}, idleTimeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      const requestId = `tm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const makeTimer = () => setTimeout(() => {
        tmPendingRequests.delete(requestId);
        reject(new Error(`油猴插件超过 ${Math.round(idleTimeoutMs / 1000)}s 无响应（请检查校园网、油猴脚本是否已更新至 v1.0.8，或在设置页改用「方式三：私有 Gist 拉取」）`));
      }, idleTimeoutMs);
      const entry = { resolve, reject, timer: makeTimer(), resetTimer: () => { clearTimeout(entry.timer); entry.timer = makeTimer(); } };
      tmPendingRequests.set(requestId, entry);
      window.postMessage({ type, requestId, ...payload }, '*');
    });
  }
  function requestLeavesFromPlugin(studentIds, days = 90, idleTimeoutMs = 45000) {
    return requestPluginAction('STUPHOTO_SYNC_REQUEST', { studentIds, days }, idleTimeoutMs);
  }
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
    if (ev.data.type === 'STUPHOTO_PLUGIN_READY') {
      const firstReady = !tmPluginReady;
      tmPluginReady = true;
      tmPluginVersion = String(ev.data.version || '1.0.0');
      updateLeaveAutoScheduleUI();
      if (firstReady) { setTimeout(() => maybeRunScheduledLeaveSync(), 600); }
      return;
    }
    if (ev.data.type === 'STUPHOTO_SYNC_PROGRESS') {
      const req = tmPendingRequests.get(ev.data.requestId);
      if (req && typeof req.resetTimer === 'function') req.resetTimer();
      const msg = String(ev.data.message || '');
      if (msg) {
        appendLeaveSyncLog(msg);
        const resEl = document.getElementById('leaveGwTestResult');
        if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">${escapeHtml(msg)}</span>`;
      }
      return;
    }
    if (ev.data.type === 'STUPHOTO_SYNC_RESPONSE') {
      const req = tmPendingRequests.get(ev.data.requestId);
      if (!req) return;
      clearTimeout(req.timer);
      tmPendingRequests.delete(ev.data.requestId);
      if (ev.data.ok) {
        req.resolve(ev.data);
      } else { const err = new Error(ev.data.error || '同步失败'); err.code = ev.data.code || 'SYNC_ERROR'; req.reject(err); }
    }
  });
  async function syncLeavesViaPlugin(isSilent = false) {
    if (leaveSyncInFlight) return false;
    leaveSyncInFlight = true;
    const resEl = document.getElementById('leaveGwTestResult');
    const btnTop = document.getElementById('btnLeaveAutoSyncTop');
    const btnModal = document.getElementById('btnBridgeSyncAll');
    if (btnTop) { btnTop.disabled = true; btnTop.textContent = '同步中...'; }
    if (btnModal) { btnModal.disabled = true; btnModal.textContent = '正在拉取...'; }
    if (resEl && !isSilent) {
      resEl.innerHTML = `<span style="color:var(--primary);">正在通过油猴插件 (v${escapeHtml(tmPluginVersion || '?')}) 并发拉取...</span>`;
    }
    if (!isSilent) appendLeaveSyncLog(`发起油猴插件同步 (插件版本 v${tmPluginVersion || '未知'})...`, true);
    try {
      const studentIds = allStudents.map(s => String(s.studentId || '').trim()).filter(Boolean);
      const { records, meta } = await requestLeavesFromPlugin(studentIds, 90);
      const stats = await mergeLeaveRecords(records, true);
      setLastAutoLeaveSyncAt(Date.now());
      pendingRetryAfterLogin = false;
      const syncTimeStr = meta.syncedAt || new Date().toLocaleTimeString().slice(0, 5);
      leaveLastSyncText = `${isSilent ? '自动' : '插件'}同步 ${syncTimeStr}`;
      const detailText = `同步成功 (${meta.elapsedSec ?? '-'}s)：新增 ${stats.added} 条，更新 ${stats.updated} 条（共 ${stats.total} 条｜请假审核 ${meta.reviewCount ?? 0} · 销假审核 ${meta.returnCount ?? 0} · 查询统计 ${meta.queryCount ?? 0}）`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:700;">${escapeHtml(detailText)}</span>`;
      if (!isSilent) {
        showToast(`已自动同步 ${records.length} 条校方请销假记录`, 2800);
      }
      renderLeavePane();
      renderHomePane();
      updateLeaveAutoScheduleUI();
      return true;
    } catch (err) {
      if (err && err.code === 'LOGIN_REQUIRED') {
        pendingRetryAfterLogin = true;
        if (!isSilent) {
          openLeaveSyncSettings();
          if (resEl) {
            resEl.innerHTML = `<span style="color:var(--warn);font-weight:700;">校方登录已过期或尚未登录。</span>请点上方 <strong>「打开校方登录页 ↗」</strong> 完成登录，切回本页即自动拉取！`;
          }
          showToast('请先在浏览器登录一次校方系统，切回本页自动同步', 3400);
        }
        return false;
      }
      if (!isSilent) {
        if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">同步失败：${escapeHtml(err.message || '未知错误')}</span>`;
        showToast(`同步失败：${err.message || '未知错误'}`, 3200);
      }
      return false;
    } finally {
      leaveSyncInFlight = false;
      if (btnTop) { btnTop.disabled = false; btnTop.textContent = '一键同步'; }
      if (btnModal) { btnModal.disabled = false; btnModal.textContent = '立即同步全部请销假记录'; }
    }
  }
  async function maybeRunScheduledLeaveSync(forceOnLoginReturn = false) {
    if (leaveSyncInFlight) return;
    const mins = getLeaveAutoSyncMinutes();
    if (!forceOnLoginReturn && mins <= 0) return;
    const lastAt = getLastAutoLeaveSyncAt();
    const due = forceOnLoginReturn || !lastAt || (Date.now() - lastAt >= mins * 60 * 1000);
    if (!due) {
      updateLeaveAutoScheduleUI();
      return;
    }
    const plug = await probeTampermonkeyPlugin(600);
    if (plug.ready) {
      await syncLeavesViaPlugin(true);
      return;
    }
    if (gistConfig.gistId && gistConfig.passphrase) {
      const ok = await pullFromPrivateGist(true);
      if (ok) { updateLeaveAutoScheduleUI(); return; }
    }
    try {
      await ensureLocalBridgeBootstrap();
      await bridgeAutoSyncLeaves(false);
      setLastAutoLeaveSyncAt(Date.now());
      updateLeaveAutoScheduleUI();
    } catch (e) {}
  }
  function initLeaveAutoSyncScheduler() {
    updateLeaveAutoScheduleUI();
    bridgeFetch('/health', { timeoutMs: 2000 }).then((h) => {
      if (h.ok && h.data && h.data.ok && (h.data.cachedCount > 0 || h.data.loggedIn)) {
        bridgeAutoSyncLeaves(false, false);
      } else {
        probeTampermonkeyPlugin(1200).then((p) => { if (p.ready) maybeRunScheduledLeaveSync(false); });
      }
    }).catch(() => {
      probeTampermonkeyPlugin(1200).then((p) => { if (p.ready) maybeRunScheduledLeaveSync(false); });
    });
    if (leaveAutoSyncIntervalTimer) clearInterval(leaveAutoSyncIntervalTimer);
    leaveAutoSyncIntervalTimer = setInterval(() => {
      if (!document.hidden) maybeRunScheduledLeaveSync(false);
    }, 10 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeRunScheduledLeaveSync(pendingRetryAfterLogin); });
  }
  function getSyncHostBaseUrl() {
    if (appConfig.leaveGateway && appConfig.leaveGateway.baseUrl) { return appConfig.leaveGateway.baseUrl.replace(/\/+$/, ''); }
    const host = location.hostname || '';
    if (location.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || /^100\.|^192\.168\.|^10\./.test(host))) {
      return location.origin;
    }
    return LOCAL_LEAVE_BRIDGE_URL;
  }
  async function bridgeFetch(path, options = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), options.timeoutMs || 25000);
    const base = getSyncHostBaseUrl();
    try {
      const headers = { ...(options.headers || {}) };
      const tok = localBridgeToken || leaveSessionToken;
      if (options.auth && tok) headers['Authorization'] = `Bearer ${tok}`;
      if (options.jsonBody !== undefined) headers['Content-Type'] = 'application/json';
      const resp = await fetch(`${base}${path}`, {
        method: options.method || (options.jsonBody !== undefined ? 'POST' : 'GET'),
        headers,
        body: options.jsonBody !== undefined ? JSON.stringify(options.jsonBody) : undefined,
        cache: 'no-store',
        signal: ctrl.signal
      });
      const data = await resp.json().catch(() => ({}));
      return { ok: resp.ok, status: resp.status, data };
    } finally { clearTimeout(timer); }
  }
  function isCrossDeviceHostAccess() {
    const h = location.hostname || '';
    return location.protocol === 'http:' && h && h !== '127.0.0.1' && h !== 'localhost' && h !== '[::1]';
  }
  function updateHostTokenRowVisibility(forceShow = false) {
    const row = document.getElementById('leaveHostTokenRow');
    if (!row) return;
    const show = forceShow || isCrossDeviceHostAccess();
    row.style.display = show ? 'flex' : 'none';
    const inp = document.getElementById('leaveHostTokenInput');
    if (inp && leaveSessionToken && !inp.value) inp.value = leaveSessionToken;
  }
  async function saveHostAccessToken() {
    const inp = document.getElementById('leaveHostTokenInput');
    const tok = String(inp?.value || '').trim();
    if (!tok) return showToast('请输入工作电脑窗口显示的专属口令');
    leaveSessionToken = tok;
    localBridgeToken = tok;
    try {
      await saveEncryptedLeaveAuth({ emapEntryUrl: leaveEmapEntryUrl, gatewayToken: tok });
      updateLeaveCryptoStatusUI();
    } catch (e) {}
    showToast('口令已加密保存，正在同步数据...');
    await bridgeAutoSyncLeaves(true, false);
  }
  async function ingestHostTokenFromUrl() {
    try {
      const u = new URL(location.href);
      const tok = String(u.searchParams.get('host_token') || '').trim();
      if (!tok) return;
      leaveSessionToken = tok;
      localBridgeToken = tok;
      await saveEncryptedLeaveAuth({ emapEntryUrl: leaveEmapEntryUrl, gatewayToken: tok }).catch(() => {});
      u.searchParams.delete('host_token');
      history.replaceState(null, '', u.pathname + (u.search || '') + (u.hash || ''));
      showToast('已自动识别并加密保存同步主机口令', 2600);
    } catch (e) {}
  }
  async function ensureLocalBridgeBootstrap() {
    const res = await bridgeFetch('/bootstrap', { timeoutMs: 3500 });
    if (res.ok && res.data && res.data.token) {
      localBridgeToken = String(res.data.token);
      return res.data;
    }
    if (res.status === 403 && res.data && res.data.requireToken) {
      if (leaveSessionToken) {
        localBridgeToken = leaveSessionToken;
        const h = await bridgeFetch('/health', { timeoutMs: 3500 });
        if (h.ok) return h.data;
      }
      updateHostTokenRowVisibility(true);
      const err = new Error('手机跨设备访问请在下方「同步主机访问口令」输入一次工作电脑显示的口令');
      err.code = 'TOKEN_REQUIRED';
      throw err;
    }
    throw new Error('同步主机未就绪');
  }
  async function purgeAllExpiredCaches() {
    let swCleared = 0;
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        for (const k of keys) {
          if (k !== `StuPhoto-v${BUILD_REVISION}`) {
            await caches.delete(k);
            swCleared++;
          }
        }
      }
    } catch (e) {}
    const keepPrefixes = ['StuPhoto_cfg', 'StuPhoto_stats', 'StuPhoto_records', 'StuPhoto_fav', 'StuPhoto_round', 'StuPhoto_exam', 'StuPhoto_theme', 'StuPhoto_leave_auth', 'StuPhoto_last_seen', 'StuPhoto_last_auto', 'StuPhoto_daily_backup', 'StuPhoto_autosave'];
    let lsCleaned = 0;
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith('StuPhoto_') && !keepPrefixes.some(p => k.startsWith(p))) {
          localStorage.removeItem(k);
          lsCleaned++;
        }
      }
    } catch (e) {}
    let hostMsg = '';
    try {
      await ensureLocalBridgeBootstrap();
      const r = await bridgeFetch('/cache/purge', { method: 'POST', auth: true, jsonBody: {}, timeoutMs: 5000 });
      if (r.ok) hostMsg = `，主机清理临时目录 ${r.data?.cleanedTempDirs ?? 0} 个`;
    } catch (e) {}
    const msg = `已清除过期缓存（旧缓存 ${swCleared} 组，冗余键 ${lsCleaned} 项${hostMsg}）`;
    const resEl = document.getElementById('leaveGwTestResult');
    if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:700;">${escapeHtml(msg)}</span>`;
    showToast(msg, 3000);
    await refreshLeaveBridgeStatus();
  }
  async function refreshLeaveBridgeStatus() {
    const el = document.getElementById('leaveBridgeStatusText');
    const clearBtn = document.getElementById('btnClearEncryptedLeaveAuth');
    const cryptoEl = document.getElementById('leaveCryptoStatusText');
    const cryptoBox = document.getElementById('leaveCryptoStatusBox');
    updateLeaveAutoScheduleUI();
    updateHostTokenRowVisibility();
    syncGistInputsUI();
    if (el) el.innerHTML = `<span style="color:var(--text-muted);">正在检测私人同步主机与油猴插件...</span>`;
    try {
      const h = await bridgeFetch('/health', { timeoutMs: 2500 });
      if (h.ok && h.data && h.data.ok) {
        const d = h.data;
        const hbInfo = `心跳 ${d.heartbeatMin || 10}min${d.aliveMinutes ? ` · 已保活 ${d.aliveMinutes}分` : ''}`;
        const cacheInfo = d.cachedCount ? ` · 缓存 ${d.cachedCount} 条` : '';
        if (el) {
          if (d.browserRunning && d.loggedIn) {
            const modeLbl = d.browserHeadless ? '后台无窗口托管在线' : '托管窗口在线';
            el.innerHTML = `<span style="color:var(--correct);font-weight:600;">● ${modeLbl} · 已登录</span>（${hbInfo}${cacheInfo}）`;
          } else if (d.loggedIn) {
            el.innerHTML = `<span style="color:var(--correct);font-weight:600;">● 同步主机在线 · 已登录</span>（${hbInfo}${cacheInfo}）`;
          } else if (d.browserRunning) {
            el.innerHTML = `<span style="color:var(--warn);font-weight:600;">● 托管登录窗口已打开 · 等待登录</span>（登录后自动隐藏至后台）`;
          } else {
            el.innerHTML = `<span style="color:var(--warn);font-weight:600;">● 同步主机在线 · 待首次登录</span>（点下方「打开托管登录窗口」登录后自动转后台运行）`;
          }
        }
        const schedEl = document.getElementById('leaveAutoScheduleText');
        if (schedEl) {
          const intvMins = d.autoSyncMinutes !== undefined ? Number(d.autoSyncMinutes) : Math.round((Number(d.autoSyncHours) || 6) * 60);
          const intvLbl = formatSyncIntervalLabel(intvMins);
          schedEl.textContent = d.lastSyncedAt
            ? `上次同步 ${d.lastSyncedAt.slice(5, 16)} · ${intvLbl}自动同步`
            : `每 ${d.heartbeatMin || 10}min 心跳保活 · ${intvLbl}自动同步`;
        }
        if (d.hasEncryptedSession && cryptoEl && cryptoBox) {
          cryptoBox.style.display = 'flex';
          cryptoEl.innerHTML = `<span style="color:var(--correct);font-weight:700;">主机已 DPAPI 加密保存校方会话</span>`;
          if (clearBtn) clearBtn.style.display = 'inline-flex';
        }
        return { online: true, mode: 'host', ...d };
      }
    } catch (e) {}
    const plug = await probeTampermonkeyPlugin(700);
    if (plug.ready) {
      if (el) {
        const hrs = getLeaveAutoSyncHours();
        el.innerHTML = `<span style="color:var(--correct);font-weight:800;">● 油猴同步插件已就绪 (v${escapeHtml(plug.version)})</span>${hrs > 0 ? ` · 每 ${hrs}h 自动同步` : ''}`;
      }
      if (cryptoBox) cryptoBox.style.display = 'none';
      return { online: true, mode: 'userscript', loggedIn: true };
    }
    if (el) {
      el.innerHTML = `<span style="color:var(--warn);font-weight:800;">● 未检测到同步主机或油猴插件</span>`;
    }
    return { online: false, mode: 'none', loggedIn: false };
  }
  async function bridgeOpenSchoolLogin(resetProfile = false) {
    const resEl = document.getElementById('leaveGwTestResult');
    const rawUrl = String(document.getElementById('leaveEmapEntryUrl')?.value || '').trim() || DEFAULT_NNU_EMAP_URL;
    const remember = true;
    leaveEmapEntryUrl = rawUrl;
    if (remember) {
      try {
        await persistAuthBundle();
      } catch (e) {}
    }
    try {
      await ensureLocalBridgeBootstrap();
    } catch (e) {
      if (resEl) {
        resEl.innerHTML = `<span style="color:var(--wrong);font-weight:700;">本机同步服务未启动。</span>请先双击项目文件夹中的 <code>启动请销假自动同步.bat</code>（或终端运行 <code>uv run python tools/leave_bridge.py</code>），然后重试。`;
      }
      showToast('请先启动本机请销假自动同步服务', 3000);
      return;
    }
    if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">正在打开校方统一身份认证窗口...</span>`;
    try {
      const r = await bridgeFetch('/session/open', {
        method: 'POST',
        auth: true,
        jsonBody: { entryUrl: rawUrl, remember, resetProfile: Boolean(resetProfile) },
        timeoutMs: 12000
      });
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      if (r.data.loggedIn) {
        if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:700;">${escapeHtml(r.data.message || '校方登录态已就绪')}</span>`;
        await refreshLeaveBridgeStatus();
        return;
      }
      if (resEl) {
        resEl.innerHTML = `<span style="color:var(--primary);font-weight:600;">${escapeHtml(r.data.message || '已打开校方登录窗口')}</span><br>登录完成后本页会自动检测并同步，也可点击「立即强制同步」。`;
      }
      if (bridgeLoginPollTimer) clearInterval(bridgeLoginPollTimer);
      let tries = 0;
      bridgeLoginPollTimer = setInterval(async () => {
        tries++;
        if (tries > 60) { clearInterval(bridgeLoginPollTimer); bridgeLoginPollTimer = null; return; }
        try {
          const chk = await bridgeFetch('/session/check', { method: 'POST', auth: true, jsonBody: {}, timeoutMs: 5000 });
          if (chk.ok && chk.data && chk.data.loggedIn) {
            clearInterval(bridgeLoginPollTimer);
            bridgeLoginPollTimer = null;
            await refreshLeaveBridgeStatus();
            if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">检测到校方登录成功并已加密保存会话，可点击「立即强制同步」。</span>`;
            showToast('校方登录成功，正在自动同步记录', 2800);
          }
        } catch (err) {}
      }, 2500);
    } catch (err) {
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">打开登录失败：${escapeHtml(err.message)}</span>`;
      showToast(`打开登录失败：${err.message}`, 3000);
    }
  }
  async function bridgeAutoSyncLeaves(silentOpenOnError = true, force = false) {
    const resEl = document.getElementById('leaveGwTestResult');
    const btnTop = document.getElementById('btnLeaveAutoSyncTop');
    const btnModal = document.getElementById('btnBridgeSyncAll');
    if (btnTop) { btnTop.disabled = true; btnTop.textContent = '同步中...'; }
    if (btnModal) { btnModal.disabled = true; btnModal.textContent = '正在拉取...'; }
    if (resEl) resEl.innerHTML = `<span style="color:var(--primary);">${force ? '正在穿透请求校方最新数据...' : '正在从同步主机拉取请销假数据...'}</span>`;
    try {
      await ensureLocalBridgeBootstrap();
      const studentIds = allStudents.map(s => String(s.studentId || '').trim()).filter(Boolean);
      const r = await bridgeFetch('/leaves/sync', {
        method: 'POST',
        auth: true,
        jsonBody: { studentIds, days: 90, force },
        timeoutMs: 120000
      });
      if (r.status === 401 && r.data?.code === 'LOGIN_REQUIRED') {
        if (silentOpenOnError) openLeaveSyncSettings();
        await refreshLeaveBridgeStatus();
        if (resEl) resEl.innerHTML = `<span style="color:var(--warn);font-weight:700;">工作电脑校方登录已过期，请点「工作电脑打开登录 ↗」续期。</span>`;
        showToast('校方会话已过期，请在工作电脑重新登录', 3000);
        return false;
      }
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      const rows = Array.isArray(r.data?.records) ? r.data.records : [];
      const meta = r.data?.meta || {};
      const stats = await mergeLeaveRecords(rows, true);
      setLastAutoLeaveSyncAt(Date.now());
      leaveLastSyncText = `${meta.cached ? '主机缓存' : '实时同步'} ${(meta.syncedAt || '').slice(11, 16) || new Date().toLocaleTimeString().slice(0, 5)}`;
      const detailText = `${meta.cached ? '已读取主机缓存' : `实时同步完成 (${meta.elapsedSec ?? '-'}s)`}：共 ${stats.total} 条真实记录（请假审核 ${meta.reviewCount ?? 0} · 销假审核 ${meta.returnCount ?? 0} · 查询 ${meta.queryCount ?? 0}）`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--correct);font-weight:600;">${escapeHtml(detailText)}</span>`;
      if (silentOpenOnError) showToast(`已同步 ${rows.length} 条请销假记录`, 2600);
      renderLeavePane();
      renderHomePane();
      await refreshLeaveBridgeStatus();
      return true;
    } catch (err) {
      if (silentOpenOnError) openLeaveSyncSettings();
      const msg = `同步失败：${err.message || '同步主机未启动'}`;
      if (resEl) resEl.innerHTML = `<span style="color:var(--wrong);">${escapeHtml(msg)}</span>`;
      if (silentOpenOnError) showToast(msg, 3200);
      return false;
    } finally {
      if (btnTop) { btnTop.disabled = false; btnTop.textContent = '一键同步'; }
      if (btnModal) { btnModal.disabled = false; btnModal.textContent = '立即强制同步'; }
    }
  }
  async function triggerAutoLeaveSync(isSilent = false, force = false) {
    // 1. 若已配置私有 GitHub Gist：一键同步直接先拉取当前最新，若含 Token 且非静默同时通知工作电脑刷新推送
    if (gistConfig && gistConfig.gistId && gistConfig.passphrase) {
      if (!isSilent && gistConfig.token) {
        await requestRemoteGistSync(false);
      } else {
        await pullFromPrivateGist(isSilent);
      }
      return;
    }
    // 2. 否则尝试工作电脑私人同步主机
    try {
      const h = await bridgeFetch('/health', { timeoutMs: 2000 });
      if (h.ok && h.data && h.data.ok) {
        await bridgeAutoSyncLeaves(!isSilent, force);
        return;
      }
    } catch (e) {}
    // 3. 最后尝试主浏览器 Tampermonkey 油猴插件
    const plug = await probeTampermonkeyPlugin(700);
    if (plug.ready) {
      await syncLeavesViaPlugin(isSilent);
      return;
    }
    if (!isSilent) {
      openLeaveSyncSettings();
      showToast('请先配置私有 Gist 同步、启动同步主机或安装油猴脚本', 3200);
    }
  }
  async function clearEncryptedLeaveCredentials() {
    try {
      await ensureLocalBridgeBootstrap();
      await bridgeFetch('/session/clear', { method: 'POST', auth: true, jsonBody: {}, timeoutMs: 4000 });
    } catch (e) {}
    try { localStorage.removeItem(STORAGE_KEY_LEAVE_AUTH_ENC); } catch (e) {}
    leaveSessionToken = '';
    leaveEmapEntryUrl = DEFAULT_NNU_EMAP_URL;
    leaveAuthSavedAt = '';
    const emapEl = document.getElementById('leaveEmapEntryUrl');
    if (emapEl) emapEl.value = DEFAULT_NNU_EMAP_URL;
    const tokEl = document.getElementById('leaveGwToken');
    if (tokEl) tokEl.value = '';
    updateLeaveCryptoStatusUI();
    await refreshLeaveBridgeStatus();
    showToast('已彻底清除本机加密保存的校方会话与凭据');
  }
  function openLeaveSyncSettings() {
    switchBottomTab('settings');
    openSettingsSection('leaveSync');
    refreshLeaveBridgeStatus();
  }
  function openLeaveConnectModal() { openLeaveSyncSettings(); }
  function openUrlNoReferrer(url) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
  async function handleImportLeaveFile(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      let incoming = [];
      if (/\.json$/i.test(file.name)) {
        const parsed = JSON.parse(await file.text());
        incoming = Array.isArray(parsed) ? parsed : (parsed.records || parsed.leaves || []);
      } else {
        const buf = await file.arrayBuffer();
        let text = new TextDecoder('utf-8').decode(buf);
        if (text.includes('\uFFFD')) {
          try { text = new TextDecoder('gb18030').decode(buf); } catch (e) {}
        }
        text = text.replace(/^\uFEFF/, '');
        const rows = parseCsvText(text);
        if (rows.length < 2) throw new Error('CSV 至少需要表头和 1 行记录');
        const headers = rows[0].map(h => h.replace(/[\s_\-（）()：:]+/g, '').toLowerCase());
        const findCol = (aliases) => headers.findIndex(h => aliases.some(a => h.includes(a)));
        const cNum = findCol(['学号', 'studentnumber', 'studentid', '编号']);
        const cName = findCol(['姓名', 'studentname', '名字']);
        const cStart = findCol(['离校时间', '开始时间', '请假开始', 'startat', 'start']);
        const cEnd = findCol(['返校时间', '结束时间', '请假结束', 'endat', 'end']);
        const cStatus = findCol(['流程状态', '请假状态', '状态', 'status', 'state']);
        const cDest = findCol(['去向', '目的地', 'destination']);
        const cReason = findCol(['事由', '请假原因', '原因', 'summary', 'reason']);
        const cType = findCol(['假别', '请假类型', '类型', 'leavetype']);
        if (cNum < 0) throw new Error('未识别到「学号」列');
        incoming = rows.slice(1).map((r, i) => ({
          studentNumber: r[cNum],
          studentName: cName >= 0 ? r[cName] : '',
          startAt: cStart >= 0 ? r[cStart] : '',
          endAt: cEnd >= 0 ? r[cEnd] : '',
          status: cStatus >= 0 ? r[cStatus] : '请假中',
          destination: cDest >= 0 ? r[cDest] : '',
          summary: cReason >= 0 ? r[cReason] : '',
          leaveType: cType >= 0 ? r[cType] : '事假',
          source: 'csv'
        }));
      }
      if (!incoming.length) throw new Error('文件中未找到有效的请销假记录');
      const stats = await mergeLeaveRecords(incoming);
      leaveLastSyncText = `已导入 ${new Date().toLocaleTimeString().slice(0, 5)}`;
      showToast(`导入成功：新增 ${stats.added} 条，更新 ${stats.updated} 条`);
      renderLeavePane();
      renderHomePane();
    } catch (err) {
      showToast(`导入请销假失败：${err.message}`, 3200);
    }
  }
  function openAddLeaveModal() {
    if (!allStudents.length) return showToast('请先导入学生数据包');
    const sel = document.getElementById('addLeaveStudentSel');
    sel.innerHTML = allStudents.map(s => `<option value="${escapeHtml(s.studentId)}">${escapeHtml(s.name)}（${escapeHtml(s.studentId)}）</option>`).join('');
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const later = new Date(now.getTime() + 24 * 3600 * 1000);
    document.getElementById('addLeaveStart').value = toLocalInput(now);
    document.getElementById('addLeaveEnd').value = toLocalInput(later);
    document.getElementById('addLeaveDest').value = '';
    document.getElementById('addLeaveSummary').value = '';
    openModal('addLeaveModal');
  }
  async function submitManualLeave() {
    const sid = document.getElementById('addLeaveStudentSel').value;
    const stu = studentById.get(sid);
    if (!stu) return showToast('请选择学生');
    const startAt = document.getElementById('addLeaveStart').value;
    const endAt = document.getElementById('addLeaveEnd').value;
    if (!startAt || !endAt || endAt <= startAt) return showToast('请填写有效的起止时间（结束时间须晚于开始时间）');
    const rec = normalizeLeaveRecord({
      id: `manual_${Date.now()}`,
      studentNumber: stu.studentId,
      studentName: stu.name,
      leaveType: document.getElementById('addLeaveTypeSel').value,
      status: document.getElementById('addLeaveStatusSel').value,
      startAt,
      endAt,
      destination: document.getElementById('addLeaveDest').value,
      summary: document.getElementById('addLeaveSummary').value,
      source: 'manual'
    });
    leaveRecords.unshift(rec);
    await saveLeaveRecordsToIdb();
    closeModal('addLeaveModal');
    showToast(`已登记 ${stu.name} 的请假记录`);
    renderLeavePane();
    renderHomePane();
  }
  async function advanceLeaveRecord(id) {
    const rec = leaveRecords.find(r => r.id === id);
    if (!rec) return;
    const act = LEAVE_NEXT_ACTION[rec.status];
    if (!act) return;
    rec.status = act.next;
    await saveLeaveRecordsToIdb();
    showToast(`已更新为：${act.next}`);
    renderLeavePane();
    renderHomePane();
  }
  async function quickCloseLeave(id, refreshDetail = false) {
    const rec = leaveRecords.find(r => r.id === id);
    if (!rec) return;
    rec.status = '已销假';
    await saveLeaveRecordsToIdb();
    showToast(`已确认 ${rec.studentName} 销假（恢复在校）`);
    if (refreshDetail && currentDetailStudentId) openStudentDetailModal(currentDetailStudentId);
    if (currentBottomTab === 'leave') renderLeavePane();
    renderHomePane();
  }
  async function deleteLeaveRecord(id) {
    if (!confirm('确定删除这条请销假记录吗？')) return;
    leaveRecords = leaveRecords.filter(r => r.id !== id);
    await saveLeaveRecordsToIdb();
    showToast('已删除该条记录');
    renderLeavePane();
    renderHomePane();
  }
  function exportLeaveRecordsJson() {
    downloadTextFile(`StuPhoto_leaves_${todayStr()}.json`, JSON.stringify({ schema: 'stuphoto-leaves-v1', exportedAt: new Date().toISOString(), records: leaveRecords }, null, 2), 'application/json');
    showToast(`已导出 ${leaveRecords.length} 条请销假记录`);
  }
  async function clearAllLeaveRecords() {
    if (!leaveRecords.length) return showToast('当前没有请销假记录');
    if (!confirm(`确定清空全部 ${leaveRecords.length} 条请销假记录吗？`)) return;
    leaveRecords = [];
    await saveLeaveRecordsToIdb();
    showToast('已清空请销假记录');
    renderLeavePane();
    renderHomePane();
  }
  function renderStatsPane() {
    const body = document.getElementById('statsPaneBody');
    let totalAtt = 0, totalCor = 0;
    Object.values(userStore.studentStats || {}).forEach(st => { totalAtt += st.attempts || 0; totalCor += st.correct || 0; });
    const overallRate = totalAtt ? Math.round((totalCor / totalAtt) * 100) : 0;
    const fieldRows = getAllFieldDefs().filter(f => hasFieldInBank(f.key)).map(f => {
      const ft = userStore.fieldTotals[f.key] || { attempts: 0, correct: 0 };
      const r = ft.attempts ? Math.round((ft.correct / ft.attempts) * 100) : 0;
      return `<div style="margin-bottom:10px;"><div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;"><span style="font-weight:700;">${escapeHtml(f.label)}</span><span style="color:var(--text-sub);font-weight:700;">${ft.attempts ?`${r}% (${ft.correct}/${ft.attempts})`: '暂无数据'}</span></div><div class="sub-progress-bar"><div class="sub-progress-fill" style="width:${r}%;background:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--primary)' : 'var(--wrong)')};"></div></div></div>`;
    }).join('');
    const est = estimateExamScore();
    const majorAgg = new Map();
    allStudents.forEach(s => {
      const m = s.major || '未分专业';
      if (!majorAgg.has(m)) majorAgg.set(m, { att: 0, cor: 0 });
      const st = userStore.studentStats[s.studentId];
      if (st) { majorAgg.get(m).att += st.attempts || 0; majorAgg.get(m).cor += st.correct || 0; }
    });
    const majorRows = Array.from(majorAgg.entries()).map(([m, v]) => {
      const r = v.att ? Math.round((v.cor / v.att) * 100) : 0;
      return `<div style="margin-bottom:10px;"><div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;"><span style="font-weight:700;">${escapeHtml(m)}</span><span style="color:var(--text-sub);font-weight:700;">${v.att ?`${r}% (${v.cor}/${v.att})`: '暂无数据'}</span></div><div class="sub-progress-bar"><div class="sub-progress-fill" style="width:${r}%;background:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--primary)' : 'var(--wrong)')};"></div></div></div>`;
    }).join('');
    const hardStudents = allStudents
      .map(s => ({ s, m: getStudentErrorMetrics(s.studentId) }))
      .filter(x => x.m.wrong > 0)
      .sort((a, b) => (b.m.errorRate - a.m.errorRate) || (b.m.wrong - a.m.wrong))
      .slice(0, 10);
    const hardHtml = hardStudents.length
      ? hardStudents.map(({ s, m }) => `<div class="search-result-item" onclick="openSingleStudentFlash('${escapeHtml(s.studentId)}')"> ${s.photo ?`<img class="search-avatar-thumb" src="${s.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`} <div style="flex:1;min-width:0;"><div style="font-size:13.5px;font-weight:800;">${escapeHtml(s.name)} <span style="font-size:11.5px;color:var(--text-sub);">${escapeHtml(s.major)}</span></div><div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;">答错 ${m.wrong} 次 / 共 ${m.attempts} 次</div></div><span class="tag-chip danger">错率 ${Math.round(m.errorRate * 100)}%</span></div>`).join('')
      : `<div style="text-align:center;padding:18px;font-size:12.5px;color:var(--text-muted);">暂无易错学生记录</div>`;
    const calendarHtml = buildMonthlyCalendarHeatmapHtml();
    body.innerHTML = `<div class="flat-card primary-outline"><div class="card-title-row"><div class="card-title">预估考核分数</div><span class="tag-chip">考核 10 名学生 · 满分 100</span></div> ${est ?`
          <div style="display:flex;align-items:baseline;gap:6px;margin-top:6px;">
            <span style="font-size:36px;font-weight:900;color:${est.score >= 80 ? 'var(--correct)' : (est.score >= 60 ? 'var(--primary)' : 'var(--wrong)')};">${est.score}</span>
            <span style="font-size:13px;color:var(--text-sub);font-weight:700;">分（可能区间 ${est.low}–${est.high}）</span>
          </div>
          <div class="card-desc" style="margin-top:4px;">已练习 ${est.covered}/${allStudents.length} 人。按各学生历史正确率、最近一次结果与遗忘衰减估算，未练习的学生按 0 分计。${est.covered < allStudents.length ? '多练几位会更准。' : ''}</div>`
          : `<div class="card-desc" style="margin-top:6px;">导入学生数据并练习后显示预估分数。</div>`} </div><div class="home-summary-grid" style="padding:0;"><div class="summary-stat-box"><div class="summary-stat-val primary">${allStudents.length}</div><div class="summary-stat-label">学生总数</div></div><div class="summary-stat-box"><div class="summary-stat-val">${totalAtt}</div><div class="summary-stat-label">累计作答</div></div><div class="summary-stat-box"><div class="summary-stat-val correct">${totalAtt ? overallRate + '%' : '--'}</div><div class="summary-stat-label">综合正确率</div></div><div class="summary-stat-box"><div class="summary-stat-val">${(userStore.checkins || []).length}</div><div class="summary-stat-label">打卡天数</div></div></div> ${calendarHtml} <div class="flat-card"><div class="card-title-row"><div class="card-title">分模块正确率</div><span class="tag-chip">定位薄弱项</span></div><div style="font-size:12px;font-weight:800;color:var(--text-sub);margin:8px 0;">按考核项目</div><div>${fieldRows}</div><div style="font-size:12px;font-weight:800;color:var(--text-sub);margin:12px 0 8px;border-top:1px dashed var(--border);padding-top:10px;">按专业</div><div>${majorRows}</div></div><div class="flat-card"><div class="card-title-row"><div class="card-title">高频易错学生 Top 10</div><span style="font-size:11.5px;color:var(--text-muted);">点击直接背诵</span></div><div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">${hardHtml}</div></div>`;
  }
  function calcConsecutiveCheckinDays() {
    const set = new Set(userStore.checkins || []);
    let streak = 0;
    const d = new Date();
    for (let i = 0; i < 365; i++) {
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (set.has(ds)) {
        streak++;
        d.setDate(d.getDate() - 1);
      } else if (i === 0) {
        d.setDate(d.getDate() - 1);
      } else { break; }
    }
    return streak;
  }
  function buildMonthlyCalendarHeatmapHtml() {
    const year = calendarViewYear;
    const month = calendarViewMonth;
    const firstDay = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const startOffset = (firstDay.getDay() + 6) % 7;
    const checkinSet = new Set(userStore.checkins || []);
    const countsMap = userStore.dailyCounts || {};
    const today = todayStr();
    let monthTotal = 0;
    let monthActiveDays = 0;
    const cells = [];
    for (let i = 0; i < startOffset; i++) { cells.push('<div class="calendar-day-cell empty"></div>'); }
    for (let day = 1; day <= daysInMonth; day++) {
      const ds = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cnt = Number(countsMap[ds] || 0);
      const isChecked = checkinSet.has(ds);
      const effectiveCnt = cnt > 0 ? cnt : (isChecked ? 1 : 0);
      if (cnt > 0) monthTotal += cnt;
      if (effectiveCnt > 0) monthActiveDays++;
      let lvl = 0;
      if (cnt >= 50) lvl = 4;
      else if (cnt >= 25) lvl = 3;
      else if (cnt >= 10) lvl = 2;
      else if (effectiveCnt > 0) lvl = 1;
      const isToday = ds === today;
      const isSel = ds === calendarSelectedDate;
      const subText = cnt > 0 ? `${cnt}题` : (isChecked ? '打卡' : '');
      cells.push(`<div class="calendar-day-cell heatmap-${lvl} ${isToday ? 'is-today' : ''} ${isSel ? 'selected' : ''}" onclick="selectCalendarDate('${ds}')"><span class="calendar-day-num">${day}</span><span class="calendar-day-cnt">${subText}</span></div>`);
    }
    const selCnt = Number(countsMap[calendarSelectedDate] || 0);
    const selChecked = checkinSet.has(calendarSelectedDate);
    const detailHtml = calendarSelectedDate
      ? `<div class="calendar-detail-banner">${escapeHtml(calendarSelectedDate)} · ${selChecked ? '已打卡' : '未打卡'} · 当日练习 ${selCnt} 题</div>`
      : '';
    const streak = calcConsecutiveCheckinDays();
    return `<div class="calendar-heatmap-card"><div class="calendar-top-bar"><div><div class="calendar-title-row"><svg class="svg-icon" viewBox="0 0 24 24" style="width:17px;height:17px;color:var(--primary);"><use href="#icon-calendar"/></svg><span>学习打卡与做题热力图</span></div><div class="calendar-sub-summary">连续打卡 ${streak} 天 · 累计坚持 ${(userStore.checkins || []).length} 天</div></div><button class="flat-btn primary sm" onclick="handleDailyCheckin()">${checkinSet.has(today) ? '今日已打卡' : '立即打卡'}</button></div><div class="calendar-nav-bar"><button class="calendar-nav-btn" onclick="changeCalendarMonth(-1)" title="上一月">‹</button><div class="calendar-month-display"><span style="font-size:14px;font-weight:800;">${year} 年 ${month + 1} 月</span><button class="calendar-today-btn" onclick="resetCalendarToThisMonth()">本月</button></div><button class="calendar-nav-btn" onclick="changeCalendarMonth(1)" title="下一月">›</button></div><div class="calendar-week-row"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div><div class="calendar-grid">${cells.join('')}</div> ${detailHtml} <div class="calendar-footer"><div>本月累计练习 ${monthTotal} 题 · 活跃 ${monthActiveDays} 天</div><div class="calendar-legend"><span>少</span><span class="legend-box level-0" title="0 题"></span><span class="legend-box level-1" title="1-9 题"></span><span class="legend-box level-2" title="10-24 题"></span><span class="legend-box level-3" title="25-49 题"></span><span class="legend-box level-4" title="50+ 题"></span><span>多</span></div></div></div>`;
  }
  function changeCalendarMonth(delta) {
    calendarViewMonth += delta;
    if (calendarViewMonth < 0) { calendarViewMonth = 11; calendarViewYear -= 1; }
    else if (calendarViewMonth > 11) { calendarViewMonth = 0; calendarViewYear += 1; }
    renderStatsPane();
  }
  function resetCalendarToThisMonth() {
    const now = new Date();
    calendarViewYear = now.getFullYear();
    calendarViewMonth = now.getMonth();
    calendarSelectedDate = todayStr();
    renderStatsPane();
  }
  function selectCalendarDate(ds) {
    calendarSelectedDate = ds;
    renderStatsPane();
  }
  function estimateExamScore() {
    if (!allStudents.length) return null;
    const nowTs = Date.now();
    const masteries = [];
    let covered = 0;
    allStudents.forEach(s => {
      const st = userStore.studentStats[s.studentId];
      if (!st || !st.attempts) { masteries.push(0); return; }
      covered++;
      const acc = st.correct / st.attempts;
      const last = userStore.roundPracticed[s.studentId];
      const lastOk = last ? (last.ok ? 1 : 0) : acc;
      const base = 0.6 * acc + 0.4 * lastOk;
      const days = Math.max(0, (nowTs - (st.lastAt || nowTs)) / 86400000);
      const halfLife = 2 + 3 * Math.min(st.correct || 0, 5);
      masteries.push(base * Math.pow(0.5, days / halfLife));
    });
    const n = masteries.length;
    const mean = masteries.reduce((a, b) => a + b, 0) / n;
    const variance = masteries.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n;
    const sd = Math.sqrt(variance / Math.min(10, n)) * 100;
    const score = mean * 100;
    const clamp = v => Math.max(0, Math.min(100, Math.round(v)));
    return { score: clamp(score), low: clamp(score - sd), high: clamp(score + sd), covered };
  }
  const SETTINGS_SECTION_TITLES = { practice: '外观与练习', data: '学生数据', leaveSync: '请销假同步', backup: '缓存备份', system: '更新与重置' };
  function switchSettingsSubTab(sec) {
    appConfig.settingsSubTab = sec || 'practice';
    saveConfig();
    document.querySelectorAll('#settingsSubnav .settings-menu-item').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-sec') === appConfig.settingsSubTab);
    });
    document.querySelectorAll('#paneSettings [data-settings-group]').forEach(card => {
      card.style.display = card.getAttribute('data-settings-group') === appConfig.settingsSubTab ? 'block' : 'none';
    });
    const titleEl = document.getElementById('settingsDetailTitle');
    if (titleEl) titleEl.textContent = SETTINGS_SECTION_TITLES[appConfig.settingsSubTab] || '设置';
    if (appConfig.settingsSubTab === 'leaveSync') refreshLeaveBridgeStatus();
  }
  function openSettingsSection(sec) {
    switchSettingsSubTab(sec);
    document.getElementById('paneSettings')?.classList.add('mobile-detail-open');
  }
  function closeSettingsDetail() { document.getElementById('paneSettings')?.classList.remove('mobile-detail-open'); }
  function toggleAutoCheckUpdate(val) {
    appConfig.autoCheckUpdate = !!val;
    saveConfig();
    showToast(val ? '已开启启动自动检查更新' : '已关闭自动检查更新');
  }
  function renderSettingsPane() {
    applyTheme(appConfig.theme);
    switchSettingsSubTab(appConfig.settingsSubTab || 'practice');
    const ver = getEffectiveAppVersion();
    document.getElementById('settingsTopVersionTag').textContent = `v${ver}`;
    document.getElementById('appCurrentVersionBadge').textContent = `v${ver}`;
    const envEl = document.getElementById('appRuntimeEnvText');
    if (window.AndroidApp) {
      envEl.textContent = `当前环境：Android 原生客户端（v${ver}，支持应用内一键下载安装更新与本地自动缓存）`;
    } else if (window.location.protocol === 'app:') {
      envEl.textContent = `当前环境：iOS 独立离线客户端（v${ver}）`;
    } else {
      envEl.textContent = `当前环境：Web / PWA 浏览器（v${ver}，纯离线 IndexedDB 本地存储）`;
    }
    renderFieldCheckGrid('settingsFieldCheckGrid');
    renderFieldCheckGrid('practiceFieldCheckGrid');
    document.getElementById('settingAutoSubmitQuiz').checked = !!appConfig.autoSubmitQuiz;
    document.getElementById('settingDailyAutoBackup').checked = appConfig.dailyAutoBackup !== false;
    const autoUpdEl = document.getElementById('settingAutoCheckUpdate');
    if (autoUpdEl) autoUpdEl.checked = appConfig.autoCheckUpdate !== false;
    const packInfoEl = document.getElementById('settingsPackInfoText');
    if (allStudents.length) {
      const photoCount = allStudents.filter(s => !!s.photo).length;
      packInfoEl.innerHTML = `已导入：<strong>${escapeHtml(packMeta.packName || '本地学生库')}</strong><br>共 <strong>${allStudents.length}</strong> 名学生（含照片 ${photoCount} 张） · 导入时间：${escapeHtml(packMeta.importedAt || '本地')}`;
    } else { packInfoEl.textContent = '当前未导入学生数据包。请通过本地脚本生成 stuphoto_pack.json 后导入。'; }
    refreshDailyBackupStatusText();
  }
  function renderFieldCheckGrid(containerId) {
    const grid = document.getElementById(containerId);
    if (!grid) return;
    grid.innerHTML = getAllFieldDefs().map(f => {
      const available = !allStudents.length || hasFieldInBank(f.key);
      const checked = appConfig.quizFields.includes(f.key) && available;
      return `<label class="field-check-item ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''}"><input type="checkbox" ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''} onchange="toggleQuizField('${f.key}', this.checked)"><span>${escapeHtml(f.label)}${!available ? ' (表无此列)' : ''}</span></label>`;
    }).join('');
  }
  function toggleQuizField(fieldKey, isChecked) {
    let list = Array.isArray(appConfig.quizFields) ? appConfig.quizFields.slice() : DEFAULT_QUIZ_FIELDS.slice();
    if (isChecked) {
      if (!list.includes(fieldKey)) list.push(fieldKey);
    } else {
      if (list.length <= 1) {
        showToast('至少需要保留 1 个考核字段');
        renderSettingsPane();
        return;
      }
      list = list.filter(k => k !== fieldKey);
    }
    appConfig.quizFields = list;
    saveConfig();
    renderSettingsPane();
  }
  function resetDefaultQuizFields() {
    appConfig.quizFields = DEFAULT_QUIZ_FIELDS.slice();
    saveConfig();
    renderSettingsPane();
    showToast('已恢复默认 6 项核心考核字段');
  }
  function toggleAutoSubmitQuiz(val) {
    appConfig.autoSubmitQuiz = !!val;
    saveConfig();
  }
  function computePackDiff(newStudents) {
    const newMap = new Map(newStudents.map(s => [s.studentId, s]));
    let added = 0, updatedPhoto = 0, changedInfo = 0;
    const changedSamples = [];
    const missingFromNew = [];
    newStudents.forEach(ns => {
      const old = studentById.get(ns.studentId);
      if (!old) {
        added++;
      } else {
        if (ns.photo && ns.photo !== old.photo) updatedPhoto++;
        if (ns.name !== old.name || (ns.major && old.major && ns.major !== old.major)) {
          changedInfo++;
          if (changedSamples.length < 5) {
            changedSamples.push(`${ns.studentId}：${old.name} → ${ns.name}`);
          }
        }
      }
    });
    allStudents.forEach(old => {
      if (!newMap.has(old.studentId)) {
        const hasRec = !!(userStore.studentStats[old.studentId] || userStore.wrongSet[old.studentId] || userStore.favorites[old.studentId]);
        missingFromNew.push({ studentId: old.studentId, name: old.name, hasRec });
      }
    });
    return { added, updatedPhoto, changedInfo, changedSamples, missingFromNew };
  }
  async function finalizeStudentImport(normalized, metaInfo, mode) {
    await idbSaveStudents(normalized, mode);
    await reloadStudentsFromIdb();
    const customFields = Array.isArray(metaInfo.customFields) ? metaInfo.customFields : (packMeta.customFields || []);
    const allDefs = [...STANDARD_FIELDS, ...customFields];
    const availableFields = Array.isArray(metaInfo.availableFields) && metaInfo.availableFields.length
      ? metaInfo.availableFields
      : allDefs.filter(f => allStudents.some(s => String(s[f.key] || '').trim() !== '')).map(f => f.key);
    packMeta = {
      packName: metaInfo.packName || '本地学生库',
      importedAt: new Date().toLocaleString(),
      count: allStudents.length,
      availableFields,
      customFields
    };
    await idbSetKv('packMeta', packMeta);
    showToast(`导入完成（本机共 ${allStudents.length} 人，原始做题记录已完整保留）`, 3000);
    renderHomePane();
    if (currentBottomTab === 'settings') renderSettingsPane();
  }
  async function processStudentImportWithDiffCheck(normalized, metaInfo) {
    if (!allStudents.length) {
      await finalizeStudentImport(normalized, metaInfo, 'replace');
      return;
    }
    const diff = computePackDiff(normalized);
    const hasNotableDiff = diff.missingFromNew.length > 0 || diff.changedInfo > 0 || diff.added > 0 || diff.updatedPhoto > 0;
    if (!hasNotableDiff) {
      await finalizeStudentImport(normalized, metaInfo, 'merge');
      return;
    }
    pendingPackImport = { normalized, metaInfo };
    const missingWithRec = diff.missingFromNew.filter(x => x.hasRec).length;
    const lines = [
      `新数据包共 <strong>${normalized.length}</strong> 人，当前本机已有 <strong>${allStudents.length}</strong> 人。`,
      `• 新增学生：<strong>${diff.added}</strong> 人`,
      `• 照片更新/修复：<strong>${diff.updatedPhoto}</strong> 人`,
      `• 姓名/专业信息变动：<strong>${diff.changedInfo}</strong> 人${diff.changedSamples.length ? `（${escapeHtml(diff.changedSamples.join('、'))}）` : ''}`,
      `• 旧库有但新包未包含：<strong>${diff.missingFromNew.length}</strong> 人${missingWithRec > 0 ? `（其中 <strong style="color:var(--wrong);">${missingWithRec} 人已有做题记录</strong>）` : ''}`,
      `<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--correct-bg);color:var(--correct);font-weight:700;">无论选择哪种方式，您的原始做题记录、错题本、收藏与打卡均会被 100% 保留，绝不覆盖！</div>`
    ];
    document.getElementById('packDiffSummaryBody').innerHTML = lines.join('<br>');
    openModal('packDiffConfirmModal');
  }
  async function confirmPackImportAction(mode) {
    closeModal('packDiffConfirmModal');
    if (!pendingPackImport) return;
    const { normalized, metaInfo } = pendingPackImport;
    pendingPackImport = null;
    await finalizeStudentImport(normalized, metaInfo, mode === 'replace' ? 'replace' : 'merge');
  }
  async function handleImportPackFile(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      showToast('正在解析数据包...');
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed.students;
      if (!Array.isArray(list) || list.length === 0) { throw new Error('数据包中未包含有效的 students 学生数组'); }
      const customFields = Array.isArray(parsed.customFields) ? parsed.customFields : [];
      const normalized = list
        .filter(item => item && (item.studentId || item.name))
        .map((item, idx) => {
          const rec = {
            studentId: String(item.studentId || `STU_${idx + 1}`).trim(),
            name: String(item.name || '').trim(),
            gender: String(item.gender || '').trim(),
            major: String(item.major || '').trim(),
            nativePlace: String(item.nativePlace || '').trim(),
            hukou: String(item.hukou || '').trim(),
            pinyin: String(item.pinyin || '').trim(),
            isKeyConcern: String(item.isKeyConcern || '').trim(),
            isFinanciallyNeedy: String(item.isFinanciallyNeedy || '').trim(),
            phone: String(item.phone || '').trim(),
            photo: String(item.photo || '').trim()
          };
          customFields.forEach(cf => { rec[cf.key] = String(item[cf.key] || '').trim(); });
          return rec;
        });
      if (Array.isArray(parsed.leaves) && parsed.leaves.length > 0) { await mergeLeaveRecords(parsed.leaves); }
      await processStudentImportWithDiffCheck(normalized, {
        packName: parsed.packName || file.name.replace(/\.json$/i, ''),
        availableFields: parsed.availableFields,
        customFields
      });
    } catch (err) {
      showToast(`导入失败：${err.message || 'JSON 格式错误'}`, 3200);
    }
  }
  async function confirmClearStudentBank() {
    if (!allStudents.length) return showToast('本机学生照片库已为空');
    if (!confirm(`确定要清空本机存储的 ${allStudents.length} 名学生照片与档案吗？（学习记录会保留，重新导入数据包后可继续关联）`)) return;
    await idbClearStudents();
    allStudents = [];
    studentById.clear();
    packMeta = { packName: '', importedAt: '', count: 0, availableFields: [] };
    showToast('已清空本机学生照片库');
    renderHomePane();
    renderSettingsPane();
  }
  function openQuickImportModal() {
    quickCsvFile = null;
    quickPhotoFiles = [];
    quickZipFiles = [];
    document.getElementById('quickCsvLabel').textContent = '1. 选择学生名单 (.csv)';
    document.getElementById('quickPhotosLabel').textContent = '2. 选择学生照片或照片压缩包 (.zip)';
    document.getElementById('quickImportStatus').textContent = '';
    openModal('quickImportModal');
  }
  function onQuickCsvPicked(event) {
    const f = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!f) return;
    quickCsvFile = f;
    document.getElementById('quickCsvLabel').textContent = `已选名单：${f.name}`;
  }
  function isZipFile(f) { return /\.zip$/i.test(f.name || '') || /zip/i.test(f.type || ''); }
  function onQuickPhotosPicked(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    quickPhotoFiles = files.filter(f => !isZipFile(f));
    quickZipFiles = files.filter(isZipFile);
    const parts = [];
    if (quickZipFiles.length) parts.push(`压缩包 ${quickZipFiles.map(f => f.name).join('、')}`);
    if (quickPhotoFiles.length) parts.push(`照片 ${quickPhotoFiles.length} 张`);
    document.getElementById('quickPhotosLabel').textContent = `已选：${parts.join(' + ')}`;
  }
  function decodeZipEntryName(bytes, isUtf8) {
    if (isUtf8) return new TextDecoder('utf-8').decode(bytes);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
      try { return new TextDecoder('gbk').decode(bytes); } catch (e2) { return new TextDecoder('utf-8').decode(bytes); }
    }
  }
  async function inflateRawBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') { throw new Error('当前浏览器不支持直接解压 zip，请升级浏览器/WebView，或先手动解压后多选照片'); }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function extractImagesFromZip(zipFile) {
    const buf = await zipFile.arrayBuffer();
    if (buf.byteLength < 22) throw new Error(`不是有效的压缩包：${zipFile.name}`);
    const dv = new DataView(buf);
    let eocd = -1;
    const minPos = Math.max(0, buf.byteLength - 65557);
    for (let i = buf.byteLength - 22; i >= minPos; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error(`无法识别压缩包格式（仅支持 .zip）：${zipFile.name}`);
    const total = dv.getUint16(eocd + 10, true);
    let pos = dv.getUint32(eocd + 16, true);
    if (total === 0xffff || pos === 0xffffffff) {
      throw new Error(`压缩包过大（Zip64），请先解压后多选照片：${zipFile.name}`);
    }
    const images = [];
    for (let n = 0; n < total; n++) {
      if (pos + 46 > buf.byteLength || dv.getUint32(pos, true) !== 0x02014b50) break;
      const flags = dv.getUint16(pos + 8, true);
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const localOffset = dv.getUint32(pos + 42, true);
      const nameBytes = new Uint8Array(buf, pos + 46, nameLen);
      const name = decodeZipEntryName(nameBytes, !!(flags & 0x800)).replace(/\\/g, '/');
      pos += 46 + nameLen + extraLen + commentLen;
      if (!name || name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
      const base = name.split('/').pop();
      if (!base || base.startsWith('.') || !/\.(jpe?g|png|webp|bmp)$/i.test(base)) continue;
      if (flags & 0x1) continue; // 跳过加密条目
      if (localOffset + 30 > buf.byteLength || dv.getUint32(localOffset, true) !== 0x04034b50) continue;
      const lNameLen = dv.getUint16(localOffset + 26, true);
      const lExtraLen = dv.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > buf.byteLength) continue;
      const compBytes = new Uint8Array(buf, dataStart, compSize);
      let data;
      try {
        if (method === 0) data = compBytes;
        else if (method === 8) data = await inflateRawBytes(compBytes);
        else continue;
      } catch (e) { continue; }
      const ext = base.toLowerCase().split('.').pop();
      const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : (ext === 'bmp' ? 'image/bmp' : 'image/jpeg'));
      images.push(new File([data], base, { type: mime }));
    }
    return images;
  }
  function parseCsvText(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field.trim()); field = ''; }
        else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push(field.trim());
          if (row.some(c => c !== '')) rows.push(row);
          row = [];
          field = '';
        } else field += ch;
      }
    }
    if (field !== '' || row.length) {
      row.push(field.trim());
      if (row.some(c => c !== '')) rows.push(row);
    }
    return rows;
  }
  function compressImageFileInBrowser(file, maxSide = 480) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          let w = img.width, h = img.height;
          if (Math.max(w, h) > maxSide) {
            const scale = maxSide / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.8));
        };
        img.onerror = () => resolve('');
        img.src = reader.result;
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
  }
  async function runQuickImportInBrowser() {
    if (!quickCsvFile) return showToast('请先选择 CSV 学生名单');
    const statusEl = document.getElementById('quickImportStatus');
    statusEl.textContent = '正在本地解析 CSV 并压缩照片...';
    try {
      const buf = await quickCsvFile.arrayBuffer();
      let text = new TextDecoder('utf-8').decode(buf);
      if (text.includes('\uFFFD')) {
        try { text = new TextDecoder('gb18030').decode(buf); } catch (e) {}
      }
      text = text.replace(/^\uFEFF/, '');
      const rows = parseCsvText(text);
      if (rows.length < 2) throw new Error('CSV 至少需要表头和 1 行数据');
      const aliases = {
        studentId: ['学号', '编号', 'studentid'],
        name: ['姓名', '名字', 'name'],
        gender: ['性别', 'gender'],
        major: ['专业', '专业名称', 'major'],
        nativePlace: ['籍贯', '籍贯省份', '生源地'],
        hukou: ['户口', '户籍', '户口省份'],
        isKeyConcern: ['重点关注', '是否重点关注'],
        isFinanciallyNeedy: ['困难生', '是否困难生', '家庭经济困难'],
        phone: ['手机号', '手机', '联系电话', '电话', '联系方式', 'phone', 'mobile']
      };
      const headers = rows[0].map(h => h.replace(/[\s_\-（）()：:]+/g, '').toLowerCase());
      const colMap = {};
      Object.entries(aliases).forEach(([fk, list]) => {
        for (let i = 0; i < headers.length; i++) {
          if (list.some(a => headers[i].includes(a))) { colMap[fk] = i; break; }
        }
      });
      if (colMap.studentId === undefined || colMap.name === undefined) { throw new Error('未识别到「学号」和「姓名」表头'); }
      const normBool = (v) => {
        const s = String(v || '').trim();
        return ['是', '1', 'true', 'yes', '重点', '困难', '√'].some(k => s.toLowerCase().includes(k)) && !s.startsWith('非') && !s.startsWith('否') ? '是' : '否';
      };
      const mappedSet = new Set(Object.values(colMap));
      const customFields = [];
      rows[0].forEach((rawH, idx) => {
        if (mappedSet.has(idx)) return;
        const lbl = String(rawH || '').trim();
        if (lbl) customFields.push({ key: `extra_${idx}`, label: lbl, idx });
      });
      const students = rows.slice(1).map(r => {
        const rec = {
          studentId: String(r[colMap.studentId] || '').trim(),
          name: String(r[colMap.name] || '').trim(),
          gender: colMap.gender !== undefined ? String(r[colMap.gender] || '').trim() : '',
          major: colMap.major !== undefined ? String(r[colMap.major] || '').trim() : '',
          nativePlace: colMap.nativePlace !== undefined ? String(r[colMap.nativePlace] || '').trim() : '',
          hukou: colMap.hukou !== undefined ? String(r[colMap.hukou] || '').trim() : '',
          isKeyConcern: colMap.isKeyConcern !== undefined ? normBool(r[colMap.isKeyConcern]) : '',
          isFinanciallyNeedy: colMap.isFinanciallyNeedy !== undefined ? normBool(r[colMap.isFinanciallyNeedy]) : '',
          phone: colMap.phone !== undefined ? String(r[colMap.phone] || '').trim() : '',
          photo: ''
        };
        customFields.forEach(cf => { rec[cf.key] = String(r[cf.idx] || '').trim(); });
        return rec;
      }).filter(s => s.studentId && s.name);
      let photoFileList = quickPhotoFiles.slice();
      for (let zi = 0; zi < quickZipFiles.length; zi++) {
        const zf = quickZipFiles[zi];
        statusEl.textContent = `正在本地解压照片压缩包：${zf.name} ...`;
        const extracted = await extractImagesFromZip(zf);
        if (!extracted.length) throw new Error(`压缩包中没有可用的图片：${zf.name}`);
        photoFileList = photoFileList.concat(extracted);
      }
      const photoMeta = photoFileList.map(f => ({
        file: f,
        compact: f.name.replace(/\.[^.]+$/, '').replace(/[\s_\-+.()（）]+/g, '')
      }));
      let matchedCnt = 0;
      for (let i = 0; i < students.length; i++) {
        const s = students[i];
        const hit = photoMeta.find(p => p.compact.includes(s.studentId) && p.compact.includes(s.name))
          || photoMeta.find(p => p.compact.includes(s.studentId))
          || photoMeta.find(p => p.compact === s.name);
        if (hit) {
          s.photo = await compressImageFileInBrowser(hit.file, 480);
          matchedCnt++;
        }
        if (i % 10 === 0) {
          statusEl.textContent = `正在处理：${i + 1}/${students.length}（已匹配照片 ${matchedCnt} 张）...`;
        }
      }
      closeModal('quickImportModal');
      await processStudentImportWithDiffCheck(students, {
        packName: quickCsvFile.name.replace(/\.csv$/i, ''),
        availableFields: [...Object.keys(colMap), ...customFields.map(c => c.key)],
        customFields: customFields.map(c => ({ key: c.key, label: c.label }))
      });
    } catch (err) {
      statusEl.textContent = `导入失败：${err.message}`;
    }
  }
  let dailyBackupDebounce = null;
  function scheduleDailyAutoBackup() {
    if (appConfig.dailyAutoBackup === false) return;
    clearTimeout(dailyBackupDebounce);
    dailyBackupDebounce = setTimeout(() => {
      performDailyAutoBackup(false);
    }, 1500);
  }
  function buildBackupPayload() {
    return {
      schema: 'stuphoto-backup-v1',
      appVersion: APP_VERSION,
      backupDate: todayStr(),
      exportedAt: new Date().toISOString(),
      config: {
        theme: appConfig.theme,
        preferredMode: appConfig.preferredMode,
        quizFields: appConfig.quizFields,
        autoSubmitQuiz: appConfig.autoSubmitQuiz,
        wrongReviewMode: appConfig.wrongReviewMode,
        favReviewMode: appConfig.favReviewMode,
        reviewStudyMode: appConfig.reviewStudyMode,
        wrongBatchSize: appConfig.wrongBatchSize,
        favBatchSize: appConfig.favBatchSize
      },
      userStore
    };
  }
  async function performDailyAutoBackup(force = false) {
    if (!hasAnyUserProgress()) return false;
    const payload = buildBackupPayload();
    const jsonStr = JSON.stringify(payload);
    try {
      await idbSetKv('dailyAutoBackup', { backupDate: payload.backupDate, savedAt: Date.now(), jsonStr });
    } catch (e) {}
    if (window.AndroidApp && typeof window.AndroidApp.saveDailyBackupFile === 'function') {
      try {
        window.AndroidApp.saveDailyBackupFile(jsonStr, payload.backupDate);
      } catch (e) {}
    }
    if (force) refreshDailyBackupStatusText();
    return true;
  }
  async function readLatestDailyAutoBackup() {
    if (window.AndroidApp && typeof window.AndroidApp.readDailyBackupFile === 'function') {
      try {
        const raw = window.AndroidApp.readDailyBackupFile();
        if (raw && raw.trim()) {
          return { source: 'Android 本地文件', payload: JSON.parse(raw) };
        }
      } catch (e) {}
    }
    const idbItem = await idbGetKv('dailyAutoBackup');
    if (idbItem && idbItem.jsonStr) {
      try {
        return { source: '本机 IndexedDB 缓存', payload: JSON.parse(idbItem.jsonStr) };
      } catch (e) {}
    }
    return null;
  }
  async function refreshDailyBackupStatusText() {
    const el = document.getElementById('dailyAutoBackupStatusText');
    if (!el) return;
    const found = await readLatestDailyAutoBackup();
    if (!found || !found.payload) {
      el.textContent = '尚未生成每日自动缓存（开始练习后将自动保存）';
      return;
    }
    const p = found.payload;
    const cnt = Object.keys(p.userStore?.studentStats || {}).length;
    el.textContent = `最近自动缓存：${p.backupDate || '未知日期'}（来源：${found.source}，含 ${cnt} 名学生学习记录）`;
  }
  async function checkDailyBackupRecoveryOnBoot() {
    if (hasAnyUserProgress()) return;
    const found = await readLatestDailyAutoBackup();
    if (found && found.payload && hasAnyUserProgress(found.payload.userStore)) {
      const notice = document.getElementById('homeDailyBackupRecoveryNotice');
      const txt = document.getElementById('homeDailyBackupRecoveryText');
      if (notice && txt) {
        txt.textContent = `检测到本地学习记录为空，发现 ${found.payload.backupDate} 的自动缓存（${found.source}），可一键恢复。`;
        notice.style.display = 'flex';
      }
    }
  }
  function dismissDailyRecoveryBanner() {
    const notice = document.getElementById('homeDailyBackupRecoveryNotice');
    if (notice) notice.style.display = 'none';
  }
  function toggleDailyAutoBackup(enabled) {
    appConfig.dailyAutoBackup = !!enabled;
    saveConfig();
    if (enabled) performDailyAutoBackup(true);
  }
  async function triggerManualDailyBackup() {
    const ok = await performDailyAutoBackup(true);
    showToast(ok ? '已更新每日自动缓存' : '当前暂无学习记录可缓存');
  }
  async function restoreFromDailyAutoBackup(fromBanner = false) {
    const found = await readLatestDailyAutoBackup();
    if (!found || !found.payload || !found.payload.userStore) { return showToast('未找到可用的每日自动缓存'); }
    if (!fromBanner && !confirm(`确定从 ${found.payload.backupDate} 的自动缓存恢复学习记录吗？`)) return;
    applyImportedBackupPayload(found.payload);
    dismissDailyRecoveryBanner();
    showToast('已从每日自动缓存成功恢复进度！');
    renderHomePane();
    if (currentBottomTab === 'settings') renderSettingsPane();
  }
  async function downloadDailyBackupFile() {
    const found = await readLatestDailyAutoBackup();
    const payload = (found && found.payload) ? found.payload : buildBackupPayload();
    downloadTextFile(`StuPhoto_daily_backup_${todayStr()}.json`, JSON.stringify(payload, null, 2), 'application/json');
    showToast('已导出每日缓存文件');
  }
  function downloadTextFile(filename, content, mime) {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }
  function exportLearningBackup(format = 'json') {
    const dateTag = todayStr();
    if (format === 'json') {
      const payload = buildBackupPayload();
      downloadTextFile(`StuPhoto_cache_${dateTag}.json`, JSON.stringify(payload, null, 2), 'application/json');
      showToast('已导出 JSON 学习记录缓存');
      return;
    }
    if (format === 'csv') {
      const lines = ['学号,姓名,专业,练习次数,正确次数,答错次数,错误率,是否错题,是否收藏'];
      allStudents.forEach(s => {
        const st = userStore.studentStats[s.studentId] || { attempts: 0, correct: 0, wrong: 0 };
        const rate = st.attempts ? `${Math.round((st.wrong / st.attempts) * 100)}%` : '0%';
        lines.push([
          s.studentId, s.name, s.major, st.attempts, st.correct, st.wrong, rate,
          userStore.wrongSet[s.studentId] ? '是' : '否',
          userStore.favorites[s.studentId] ? '是' : '否'
        ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
      });
      downloadTextFile(`StuPhoto_report_${dateTag}.csv`, '\uFEFF' + lines.join('\n'), 'text/csv');
      showToast('已导出 CSV 学情统计表');
      return;
    }
    if (format === 'md' || format === 'txt') {
      const wrongList = getPoolByKind('all');
      const favList = getPoolByKind('fav');
      const lines = [
        `# 学情考核助手 (StuPhoto) 学习报告`,
        `导出日期：${dateTag}`,
        `学生总数：${allStudents.length} 人 | 错题：${wrongList.length} 人 | 收藏：${favList.length} 人 | 累计打卡：${(userStore.checkins || []).length} 天`,
        '',
        '## 错题名单',
        ...(wrongList.length
          ? wrongList.map(s => {
              const m = getStudentErrorMetrics(s.studentId);
              return `- ${s.studentId} ${s.name}（${s.major}，籍贯：${s.nativePlace || '-'}，户口：${s.hukou || '-'}）— 错 ${m.wrong} 次 / 错误率 ${Math.round(m.errorRate * 100)}%`;
            })
          : ['- 暂无错题'])
      ];
      const ext = format === 'md' ? 'md' : 'txt';
      downloadTextFile(`StuPhoto_report_${dateTag}.${ext}`, lines.join('\n'), 'text/plain');
      showToast(`已导出 ${ext.toUpperCase()} 学习报告`);
    }
  }
  function applyImportedBackupPayload(payload) {
    if (payload.userStore) { userStore = Object.assign(createEmptyUserStore(), payload.userStore); }
    if (payload.config) {
      appConfig = Object.assign({}, appConfig, payload.config);
      saveConfig();
      applyTheme(appConfig.theme);
    }
    saveUserStore();
  }
  async function importLearningBackup(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      if (!payload || !payload.userStore) { throw new Error('文件格式无效，缺少 userStore 学习记录字段'); }
      applyImportedBackupPayload(payload);
      showToast('学习记录缓存导入成功！');
      renderHomePane();
      renderSettingsPane();
    } catch (err) {
      showToast(`导入缓存失败：${err.message}`, 3000);
    }
  }
  function openNewRoundModal() { openModal('newRoundModal'); }
  function confirmStartNewRound() {
    userStore.roundIndex = (userStore.roundIndex || 1) + 1;
    userStore.roundPracticed = {};
    saveUserStore();
    closeModal('newRoundModal');
    showToast(`已开启第 ${userStore.roundIndex} 轮练习，历史正确率与错题完整保留`);
    renderHomePane();
  }
  function openClearDataModal() {
    clearDataStep = 1;
    document.getElementById('clearDataModalTitle').textContent = '清除本地学习记录（1/2）';
    document.getElementById('clearDataModalBody').textContent = '即将清除所有答题记录、错题本、艾宾浩斯进度、收藏夹、抽测历史与打卡记录（不会删除已导入的学生照片库）。建议先导出 JSON 缓存备份。是否继续？';
    document.getElementById('btnClearDataConfirmStep').textContent = '下一步：继续确认';
    openModal('clearDataConfirmModal');
  }
  function advanceClearDataConfirm() {
    if (clearDataStep === 1) {
      clearDataStep = 2;
      document.getElementById('clearDataModalTitle').textContent = '最终确认清除（2/2）';
      document.getElementById('clearDataModalBody').textContent = '此操作不可撤销！点击下方红色按钮后将立即重置全部本地学习进度。确定要清除吗？';
      document.getElementById('btnClearDataConfirmStep').textContent = '确认彻底清除';
      return;
    }
    userStore = createEmptyUserStore();
    try { localStorage.removeItem(STORAGE_KEY_USER); } catch (e) {}
    closeModal('clearDataConfirmModal');
    showToast('本地学习记录已全部清除');
    renderHomePane();
    renderSettingsPane();
  }
  function getEffectiveAppVersion() {
    if (window.AndroidApp && typeof window.AndroidApp.getAppVersion === 'function') {
      try {
        const v = window.AndroidApp.getAppVersion();
        if (v) return String(v).replace(/^v/i, '');
      } catch (e) {}
    }
    return APP_VERSION;
  }
  function compareVersions(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }
  async function fetchJsonWithTimeout(url, timeoutMs = 6000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    } finally { clearTimeout(t); }
  }
  async function fetchRemoteReleaseInfo() {
    const candidates = [
      `https://raw.githubusercontent.com/${GITHUB_REPO}/main/web/version.json?_t=${Date.now()}`,
      `https://gh-proxy.com/https://raw.githubusercontent.com/${GITHUB_REPO}/main/web/version.json?_t=${Date.now()}`
    ];
    for (const url of candidates) {
      const data = await fetchJsonWithTimeout(url, 5500);
      if (data && data.version) return data;
    }
    const rel = await fetchJsonWithTimeout(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, 5500);
    if (rel && rel.tag_name) {
      const ver = String(rel.tag_name).replace(/^v/i, '');
      const apkAsset = (rel.assets || []).find(a => /\.apk$/i.test(a.name));
      return {
        version: ver,
        releaseDate: (rel.published_at || '').slice(0, 10),
        changelog: rel.body || '新版本已发布',
        downloadUrl: apkAsset ? apkAsset.browser_download_url : rel.html_url,
        acceleratedDownloadUrl: apkAsset ? `https://gh-proxy.com/${apkAsset.browser_download_url}` : rel.html_url
      };
    }
    return null;
  }
  async function checkAppUpdate(isManual = false) {
    const resultArea = document.getElementById('settingsUpdateResultArea');
    const curVer = getEffectiveAppVersion();
    if (isManual && resultArea) {
      resultArea.style.display = 'block';
      resultArea.innerHTML = `<span style="color:var(--text-muted);">正在检查最新版本（当前 v${escapeHtml(curVer)}）...</span>`;
    }
    const remoteInfo = await fetchRemoteReleaseInfo();
    if (!remoteInfo || !remoteInfo.version) {
      if (isManual && resultArea) {
        resultArea.innerHTML = `<span style="color:var(--text-sub);">暂未获取到远程版本信息（当前可能处于离线环境）。</span>`;
      }
      return;
    }
    latestReleaseInfo = remoteInfo;
    const isNewer = compareVersions(remoteInfo.version, curVer) > 0;
    if (isNewer) {
      const notice = document.getElementById('homeUpdateNotice');
      const txt = document.getElementById('homeUpdateNoticeText');
      if (notice && txt) {
        txt.textContent = `发现新版本 v${remoteInfo.version}（当前 v${curVer}），点击更新`;
        notice.style.display = 'flex';
      }
      if (isManual && resultArea) {
        resultArea.innerHTML = `<div style="font-weight:800;color:var(--primary);margin-bottom:6px;">发现新版本 v${escapeHtml(remoteInfo.version)}</div><button class="flat-btn primary sm" style="width:100%;" onclick="openUpdateModal()">查看更新内容并下载</button>`;
      }
      if (isManual) openUpdateModal();
    } else {
      const notice = document.getElementById('homeUpdateNotice');
      if (notice) notice.style.display = 'none';
      if (isManual && resultArea) {
        resultArea.innerHTML = `<span style="color:var(--correct);font-weight:800;">当前已是最新版本 (v${escapeHtml(curVer)})。</span>`;
      }
    }
  }
  function openUpdateModal() {
    if (!latestReleaseInfo) return;
    window.__isPostUpdateModal = false;
    const curVer = getEffectiveAppVersion();
    document.getElementById('updateModalMainTitle').textContent = '发现新版本';
    document.getElementById('updateModalNewTag').textContent = `v${latestReleaseInfo.version}`;
    document.getElementById('updateModalVersionCompare').textContent = `当前版本 v${curVer} → 最新版本 v${latestReleaseInfo.version}`;
    document.getElementById('updateModalReleaseDate').textContent = `发布日期：${latestReleaseInfo.releaseDate || '最新发布'}`;
    const logBox = document.getElementById('updateModalChangelog');
    logBox.innerHTML = Array.isArray(latestReleaseInfo.changelog)
      ? latestReleaseInfo.changelog.map(l => `<div>• ${escapeHtml(l)}</div>`).join('')
      : escapeHtml(String(latestReleaseInfo.changelog || ''));
    document.getElementById('apkDownloadProgressWrap').style.display = 'none';
    document.getElementById('btnUpdateAccelerated').style.display = 'inline-flex';
    document.getElementById('btnUpdateDirect').style.display = 'inline-flex';
    const dismissBtn = document.getElementById('btnUpdateDismiss');
    dismissBtn.classList.remove('primary');
    dismissBtn.textContent = '稍后再说';
    openModal('appUpdateModal');
  }
  async function checkAndShowPostUpdateChangelog() {
    const curVer = getEffectiveAppVersion();
    const seenRevKey = 'StuPhoto_last_seen_rev';
    let lastSeenRev = '';
    try { lastSeenRev = localStorage.getItem(seenRevKey) || ''; } catch (e) {}
    if (lastSeenRev === BUILD_REVISION) return;
    let info = await fetchJsonWithTimeout(`./version.json?_t=${Date.now()}`, 3000);
    if (!info || !info.changelog) {
      info = {
        version: curVer,
        releaseDate: '2026-12-16',
        changelog: [
          '首页重构为「学情考核」极简单行卡片（右侧保留继续练习），移除当前库横幅，并将「开启新一轮」移至最下方',
          '搜索支持学号、手机号、姓名多关键词组合检索，点击直接弹窗显示全部信息且支持长按/点击复制',
          '手写模式支持单指书写与双指上下滑动滚动页面，并支持离线拼音提示防生僻字',
          '修复做题选答跳回顶部照片问题并新增「反复强化」开关；支持一轮统一交卷与答题卡直接交卷（含漏答提醒）',
          '统计页升级为月历热力图（显示日期与当日题数）；设置页改为响应式直角主从布局，支持自动更新与重传数据差异保护'
        ]
      };
    }
    openPostUpdateChangelogModal(info);
  }
  function openPostUpdateChangelogModal(info) {
    window.__isPostUpdateModal = true;
    const curVer = getEffectiveAppVersion();
    document.getElementById('updateModalMainTitle').textContent = '已更新至最新版本';
    document.getElementById('updateModalNewTag').textContent = `v${curVer}`;
    document.getElementById('updateModalVersionCompare').textContent = `当前已运行 v${curVer}，本次更新内容如下：`;
    document.getElementById('updateModalReleaseDate').textContent = `发布日期：${info.releaseDate || '最新发布'}`;
    const logBox = document.getElementById('updateModalChangelog');
    logBox.innerHTML = Array.isArray(info.changelog)
      ? info.changelog.map(l => `<div style="margin-bottom:4px;">• ${escapeHtml(l)}</div>`).join('')
      : escapeHtml(String(info.changelog || ''));
    document.getElementById('apkDownloadProgressWrap').style.display = 'none';
    document.getElementById('btnUpdateAccelerated').style.display = 'none';
    document.getElementById('btnUpdateDirect').style.display = 'none';
    const dismissBtn = document.getElementById('btnUpdateDismiss');
    dismissBtn.classList.add('primary');
    dismissBtn.textContent = '确认';
    openModal('appUpdateModal');
  }
  function dismissUpdateModal() {
    if (window.__isPostUpdateModal) {
      try {
        localStorage.setItem('StuPhoto_last_seen_rev', BUILD_REVISION);
        localStorage.setItem('StuPhoto_last_seen_version', getEffectiveAppVersion());
      } catch (e) {}
      window.__isPostUpdateModal = false;
    }
    closeModal('appUpdateModal');
  }
  function triggerApkUpdate(useAccelerated) {
    if (!latestReleaseInfo) return;
    const url = useAccelerated
      ? (latestReleaseInfo.acceleratedDownloadUrl || latestReleaseInfo.downloadUrl)
      : latestReleaseInfo.downloadUrl;
    if (!url) return showToast('未找到下载地址');
    if (window.AndroidApp && typeof window.AndroidApp.supportsInAppUpdate === 'function' && window.AndroidApp.supportsInAppUpdate()) {
      document.getElementById('apkDownloadProgressWrap').style.display = 'flex';
      window.AndroidApp.downloadAndInstallApk(url, latestReleaseInfo.version);
      return;
    }
    if (window.AndroidApp && typeof window.AndroidApp.openDownloadUrl === 'function') {
      window.AndroidApp.openDownloadUrl(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }
  window.onApkDownloadProgress = function (percent, statusMsg) {
    const wrap = document.getElementById('apkDownloadProgressWrap');
    const txt = document.getElementById('apkDownloadProgressText');
    const fill = document.getElementById('apkDownloadProgressFill');
    if (wrap) wrap.style.display = 'flex';
    if (txt) txt.textContent = statusMsg || '';
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    if (percent < 0) showToast(statusMsg || '下载失败', 3000);
  };
  function bindGesturesAndKeys() {
    const quizBody = document.getElementById('quizScrollBody');
    quizBody.addEventListener('touchstart', (e) => {
      if (!e.touches.length || (e.target && e.target.id === 'hwCanvas')) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });
    quizBody.addEventListener('touchend', (e) => {
      if (!activeSession || !e.changedTouches.length || (e.target && e.target.id === 'hwCanvas')) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.6) { navigateQuiz(dx < 0 ? 1 : -1); }
    }, { passive: true });
    document.addEventListener('keydown', (e) => {
      if (!activeSession) return;
      if (e.key === 'ArrowLeft') navigateQuiz(-1);
      else if (e.key === 'ArrowRight') navigateQuiz(1);
    });
  }
  async function reloadStudentsFromIdb() {
    allStudents = await idbLoadAllStudents();
    allStudents.sort((a, b) => String(a.studentId).localeCompare(String(b.studentId), 'zh-CN'));
    studentById = new Map(allStudents.map(s => [s.studentId, s]));
  }
  async function boot() {
    loadLocalStorageState();
    applyTheme(appConfig.theme);
    bindGesturesAndKeys();
    try {
      await openDatabase();
      await reloadStudentsFromIdb();
      const savedMeta = await idbGetKv('packMeta');
      if (savedMeta) packMeta = savedMeta;
      const savedLeaves = await idbGetKv('leaveRecords');
      if (Array.isArray(savedLeaves)) leaveRecords = savedLeaves;
      const savedOverrides = await idbGetKv('presenceOverrides');
      if (savedOverrides && typeof savedOverrides === 'object') presenceOverrides = savedOverrides;
      await loadEncryptedLeaveAuth();
      await ingestHostTokenFromUrl();
    } catch (e) { console.error('IndexedDB init error:', e); }
    renderHomePane();
    initLeaveAutoSyncScheduler();
    await checkDailyBackupRecoveryOnBoot();
    await checkAndShowPostUpdateChangelog();
    if ('caches' in window) {
      caches.keys().then((ks) => ks.forEach((k) => { if (k.startsWith('StuPhoto-') && k !== `StuPhoto-v${BUILD_REVISION}`) caches.delete(k); })).catch(() => {});
    }
    if (appConfig.autoCheckUpdate !== false && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
      try {
        const lastCheck = Number(localStorage.getItem(STORAGE_KEY_LAST_UPDATE_CHECK) || 0);
        if (Date.now() - lastCheck > 12 * 3600 * 1000) {
          localStorage.setItem(STORAGE_KEY_LAST_UPDATE_CHECK, String(Date.now()));
          setTimeout(() => checkAppUpdate(false), 1800);
        }
      } catch (e) {}
    }
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }
  Object.assign(window, {
    switchBottomTab, jumpToFavTab, cycleThemeMode, applyTheme, handleDailyCheckin, expandInlineSearch,
    collapseInlineSearch, handleInlineSearch, openStudentDetailModal, setManualStudentPresence, copyFieldValue, toggleFavoriteFromDetail, openSingleStudentFlash,
    setPreferredStudyMode, openPracticeSettings, setPracticeBatch, setPracticeOrder, setQuizSubmitMode, toggleReinforceScroll,
    toggleSimNames, toggleFlashDisplayField, resetDefaultFlashFields, refreshReviewRounds, undoHandwriteStroke, clearHandwrite,
    toggleHandwritePinyin, revealHandwriteAnswer, rateHandwrite, startMainPractice, startQuickDeck, resumeAutoSavedSession,
    discardAutoSavedSession, exitQuizToHome, toggleCurrentStudyMode, toggleFavoriteCurrent, toggleFlashField, setAllFlashFields,
    rateFlashMemory, selectQuizOption, submitCurrentQuizItem, navigateQuiz, handleQuizNextAction, openPhotoZoom,
    openSheetDrawer, submitFromSheetDrawer, jumpToQuizIndex, switchWrongSubTab, setReviewStrategy, setReviewStudyMode,
    setReviewBatchSize, setCustomBatchSize, startWrongOrFavDirect, startWrongOrFavByMajor, setExamCount, startMockExam,
    reviewExamWrongs, switchLeaveSubView, setMentorFilter, setInfoField, refreshGistAttachments, setDormFilterBuilding, toggleDormOnlyAway, selectLeaveCalendarDay, openLeaveRecordDetail, approveLeaveRecordRemote, exportStudentLeaveZip, exportCurrentStudentLeaveZip,
    setLeaveFilter, openLeaveSyncSettings, openLeaveConnectModal, triggerAutoLeaveSync,
    refreshLeaveBridgeStatus, purgeAllExpiredCaches, saveHostAccessToken, saveAndPullGistConfig, pullFromPrivateGist, pushBridgeToGistManual, cleanupGistOldAttachments, testGistConnectivity, clearGistConfig, changeLeaveAutoSyncHours, changeLeaveAutoSyncPreset, applyCustomLeaveAutoSyncMin, openSchoolLoginNoReferer, bridgeOpenSchoolLogin, bridgeAutoSyncLeaves,
    clearEncryptedLeaveCredentials, handleImportLeaveFile, openAddLeaveModal, submitManualLeave,
    advanceLeaveRecord, quickCloseLeave, deleteLeaveRecord, exportLeaveRecordsJson, clearAllLeaveRecords, changeCalendarMonth,
    resetCalendarToThisMonth, selectCalendarDate, switchSettingsSubTab, openSettingsSection, closeSettingsDetail, toggleAutoCheckUpdate,
    toggleQuizField, resetDefaultQuizFields, toggleAutoSubmitQuiz, handleImportPackFile, confirmPackImportAction, confirmClearStudentBank,
    openQuickImportModal, onQuickCsvPicked, onQuickPhotosPicked, runQuickImportInBrowser, toggleDailyAutoBackup, triggerManualDailyBackup,
    restoreFromDailyAutoBackup, downloadDailyBackupFile, exportLearningBackup, importLearningBackup, openNewRoundModal, confirmStartNewRound,
    openClearDataModal, advanceClearDataConfirm, checkAppUpdate, openUpdateModal, dismissUpdateModal, triggerApkUpdate,
    closeModal
  });
  document.addEventListener('DOMContentLoaded', boot);
})();
