/* ==========================================================
   学情考核助手 (StuPhoto) - 核心逻辑引擎
   纯本地离线 · 零后端 · 零 AI · 零数据上传
   ========================================================== */
(function () {
  'use strict';

  const APP_VERSION = '0.0.1';
  const GITHUB_REPO = 'Simple53/StuPhoto';
  const STORAGE_KEY_CONFIG = 'StuPhoto_config_v1';
  const STORAGE_KEY_USER = 'StuPhoto_userStore_v1';
  const IDB_NAME = 'StuPhotoDB';
  const IDB_VERSION = 1;

  const ALL_FIELDS = [
    { key: 'name', label: '姓名', defaultOn: true, optional: false, binary: false },
    { key: 'studentId', label: '学号', defaultOn: false, optional: false, binary: false },
    { key: 'gender', label: '性别', defaultOn: false, optional: false, binary: true, choices: ['男', '女'] },
    { key: 'major', label: '专业', defaultOn: true, optional: false, binary: false },
    { key: 'nativePlace', label: '籍贯（省份）', defaultOn: true, optional: false, binary: false },
    { key: 'hukou', label: '户口（省份）', defaultOn: true, optional: false, binary: false },
    { key: 'isKeyConcern', label: '是否重点关注', defaultOn: true, optional: true, binary: true, choices: ['是', '否'] },
    { key: 'isFinanciallyNeedy', label: '是否困难生', defaultOn: true, optional: true, binary: true, choices: ['是', '否'] }
  ];

  const DEFAULT_QUIZ_FIELDS = ALL_FIELDS.filter(f => f.defaultOn).map(f => f.key);

  const CHINA_PROVINCES = [
    '北京', '天津', '上海', '重庆',
    '河北', '山西', '辽宁', '吉林', '黑龙江',
    '江苏', '浙江', '安徽', '福建', '江西', '山东',
    '河南', '湖北', '湖南', '广东', '海南',
    '四川', '贵州', '云南', '陕西', '甘肃', '青海', '台湾',
    '内蒙古', '广西', '西藏', '宁夏', '新疆', '香港', '澳门'
  ];

  // ==========================================================
  // 全局内存态
  // ==========================================================
  let dbInstance = null;
  let allStudents = [];
  let studentById = new Map();
  let packMeta = {
    packName: '',
    importedAt: '',
    count: 0,
    availableFields: []
  };

  let appConfig = {
    theme: 'light',
    preferredMode: 'quiz',       // 'quiz' | 'flash' | 'write'
    practiceBatch: 20,           // 首页每次练习人数（0=全部）
    quizFields: [...DEFAULT_QUIZ_FIELDS],
    autoSubmitQuiz: false,
    wrongReviewMode: 'normal',   // 'normal' | 'errorRate' | 'ebbinghaus'
    favReviewMode: 'normal',     // 'normal' | 'ebbinghaus'
    reviewStudyMode: 'quiz',     // 'quiz' | 'flash' | 'write'
    wrongBatchSize: 20,
    favBatchSize: 20,
    examCount: 20,
    dailyAutoBackup: true
  };

  let userStore = createEmptyUserStore();

  let currentBottomTab = 'home';
  let currentWrongSubTab = 'all'; // 'all' | 'fav'
  let clearDataStep = 0;
  let latestReleaseInfo = null;
  let lastExamWrongIds = [];
  let quickCsvFile = null;
  let quickPhotoFiles = [];
  let quickZipFiles = [];

  // 当前练习/抽测会话态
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
      checkins: []               // ['YYYY-MM-DD', ...]
    };
  }

  // ==========================================================
  // 工具函数
  // ==========================================================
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

  function getFieldLabel(key) {
    const f = ALL_FIELDS.find(x => x.key === key);
    return f ? f.label : key;
  }

  function hasFieldInBank(fieldKey) {
    if (!allStudents.length) return true;
    const metaFields = Array.isArray(packMeta.availableFields) ? packMeta.availableFields : [];
    if (metaFields.length > 0 && ALL_FIELDS.find(f => f.key === fieldKey)?.optional) {
      if (metaFields.includes(fieldKey)) return true;
    }
    return allStudents.some(s => String(s[fieldKey] || '').trim() !== '');
  }

  function getEffectiveQuizFields(student = null) {
    let selected = Array.isArray(appConfig.quizFields) && appConfig.quizFields.length
      ? appConfig.quizFields
      : DEFAULT_QUIZ_FIELDS;
    selected = selected.filter(k => ALL_FIELDS.some(f => f.key === k));
    if (student) {
      selected = selected.filter(k => String(student[k] || '').trim() !== '');
    } else if (allStudents.length > 0) {
      selected = selected.filter(k => hasFieldInBank(k));
    }
    if (!selected.length) selected = ['name'];
    return selected;
  }

  // ==========================================================
  // IndexedDB 存储层
  // ==========================================================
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
      req.onsuccess = (e) => {
        dbInstance = e.target.result;
        resolve(dbInstance);
      };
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
      if (mode === 'replace') {
        store.clear();
      }
      studentsList.forEach(s => {
        if (s && s.studentId) {
          store.put(s);
        }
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

  // ==========================================================
  // 本地配置与学习记录持久化
  // ==========================================================
  function loadLocalStorageState() {
    try {
      const rawCfg = localStorage.getItem(STORAGE_KEY_CONFIG);
      if (rawCfg) {
        appConfig = Object.assign({}, appConfig, JSON.parse(rawCfg));
      }
    } catch (e) {}
    try {
      const rawUser = localStorage.getItem(STORAGE_KEY_USER);
      if (rawUser) {
        userStore = Object.assign(createEmptyUserStore(), JSON.parse(rawUser));
      }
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

  // ==========================================================
  // 主题切换
  // ==========================================================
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

  // ==========================================================
  // 艾宾浩斯遗忘曲线与错误率引擎
  // ==========================================================
  function getEbbinghausIntervalMs(reviewCount = 0) {
    // 12小时 → 1天 → 2天 → 4天 → 7天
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
      userStore.ebbinghausWrong[sid] = {
        reviewCount: 0,
        lastReviewAt: 0,
        firstWrongAt: prevEb?.firstWrongAt || now
      };
    } else {
      // 如果在错题/收藏复习中答对，推进艾宾浩斯复习次数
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

  function autoRecordTodayCheckin() {
    const today = todayStr();
    if (!userStore.checkins.includes(today)) {
      userStore.checkins.push(today);
    }
  }

  // ==========================================================
  // 底部导航切换 & 渲染入口
  // ==========================================================
  function switchBottomTab(tab) {
    currentBottomTab = tab;
    const map = {
      home: ['paneHome', 'tabBtnHome'],
      wrong: ['paneWrong', 'tabBtnWrong'],
      exam: ['paneExam', 'tabBtnExam'],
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

    if (tab === 'home') renderHomePane();
    else if (tab === 'wrong') renderWrongPane();
    else if (tab === 'exam') renderExamPane();
    else if (tab === 'stats') renderStatsPane();
    else if (tab === 'settings') renderSettingsPane();
    updatePracticeSettingBar();
  }

  function jumpToFavTab() {
    currentWrongSubTab = 'fav';
    switchBottomTab('wrong');
  }

  // ==========================================================
  // TAB 1: 首页渲染与搜索
  // ==========================================================
  function renderHomePane() {
    const hasData = allStudents.length > 0;
    document.getElementById('homeEmptyGuide').style.display = hasData ? 'none' : 'flex';
    document.getElementById('homeQuickDecks').style.display = hasData ? 'grid' : 'none';
    document.getElementById('homeMajorHeader').style.display = hasData ? 'flex' : 'none';

    // 打卡红点
    const checkedToday = userStore.checkins.includes(todayStr());
    const dot = document.getElementById('checkinRedDot');
    if (dot) dot.style.display = checkedToday ? 'none' : 'block';

    // 数据包状态文本
    const statusText = document.getElementById('homePackStatusText');
    if (statusText) {
      statusText.textContent = hasData
        ? `当前库：${packMeta.packName || '本地学生库'}（第 ${userStore.roundIndex || 1} 轮 · 纯离线）`
        : '纯本地离线运行 · 数据仅存于本机';
    }

    // 4 宫格概览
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

    updatePracticeSettingBar();

    if (!hasData) {
      document.getElementById('homeMajorList').innerHTML = '';
      return;
    }

    // 快捷专场卡片
    const quickWrap = document.getElementById('homeQuickDecks');
    const keyList = allStudents.filter(s => s.isKeyConcern === '是');
    const needyList = allStudents.filter(s => s.isFinanciallyNeedy === '是');
    const decks = [
      { title: '全部学生', sub: `${allStudents.length} 人`, filter: 'ALL' }
    ];
    if (hasFieldInBank('isKeyConcern')) {
      decks.push({ title: '重点关注', sub: `${keyList.length} 人`, filter: 'KEY' });
    }
    if (hasFieldInBank('isFinanciallyNeedy')) {
      decks.push({ title: '困难生', sub: `${needyList.length} 人`, filter: 'NEEDY' });
    }
    if (decks.length < 3) {
      decks.push({ title: '随机20人', sub: '快速刷脸', filter: 'RAND20' });
    }
    quickWrap.style.gridTemplateColumns = `repeat(${decks.length}, 1fr)`;
    quickWrap.innerHTML = decks.map(d => `
      <div class="quick-deck-card" onclick="startQuickDeck('${d.filter}')">
        <div class="quick-deck-title">${escapeHtml(d.title)}</div>
        <div class="quick-deck-sub">${escapeHtml(d.sub)}</div>
      </div>
    `).join('');

    // 按专业分组
    const majorMap = new Map();
    allStudents.forEach(s => {
      const m = s.major || '未分专业';
      if (!majorMap.has(m)) majorMap.set(m, []);
      majorMap.get(m).push(s);
    });

    const majors = Array.from(majorMap.entries()).sort((a, b) => b[1].length - a[1].length);
    document.getElementById('homeMajorCountText').textContent = `共 ${majors.length} 个专业`;

    const listEl = document.getElementById('homeMajorList');
    listEl.innerHTML = majors.map(([majorName, list], idx) => {
      const doneCnt = list.filter(s => userStore.roundPracticed[s.studentId]).length;
      const pct = list.length ? Math.round((doneCnt / list.length) * 100) : 0;
      let att = 0, cor = 0;
      list.forEach(s => {
        const st = userStore.studentStats[s.studentId];
        if (st) { att += st.attempts || 0; cor += st.correct || 0; }
      });
      const rate = att > 0 ? Math.round((cor / att) * 100) : 0;
      const filledStars = att === 0 ? 0 : Math.min(5, Math.max(1, Math.round(rate / 20)));
      const starsHtml = [0, 1, 2, 3, 4].map(i =>
        `<svg class="star-dot ${i < filledStars ? 'filled' : ''}" viewBox="0 0 24 24"><use href="#icon-star-fill"/></svg>`
      ).join('');

      return `
        <div class="subject-card" onclick="startMajorPractice('${escapeHtml(majorName).replace(/'/g, "\\'")}')">
          <div class="sub-left">
            <div class="sub-bullet-circle">${idx + 1}</div>
            <div class="sub-info-col">
              <div class="sub-name">${escapeHtml(majorName)}</div>
              <div class="sub-meta-row">
                <span class="stars-group">${starsHtml}</span>
                <span>本轮 ${doneCnt}/${list.length} 人</span>
              </div>
              <div class="sub-progress-bar">
                <div class="sub-progress-fill" style="width:${pct}%"></div>
              </div>
            </div>
          </div>
          <div class="sub-right-col">
            <span class="sub-rate-badge">${att > 0 ? rate + '%' : '未练'}</span>
            <svg class="svg-icon" viewBox="0 0 24 24" style="width:16px;height:16px;color:var(--text-muted);"><use href="#icon-right"/></svg>
          </div>
        </div>
      `;
    }).join('');
  }

  const MODE_NAMES = { quiz: '做题模式', flash: '背题模式', write: '手写模式' };
  const MODE_DESCS = {
    quiz: '看照片，按考核项逐题选择正确信息。',
    flash: '看照片，点击遮罩逐项翻开信息，并做记忆自评。',
    write: '看照片手写姓名，可提示拼音防生僻字，核对答案后自评对错。'
  };

  function normalizeMode(m) {
    return (m === 'flash' || m === 'write') ? m : 'quiz';
  }

  function updatePracticeSettingBar() {
    const bar = document.getElementById('practiceSettingBar');
    if (!bar) return;
    const visible = currentBottomTab === 'home' && allStudents.length > 0;
    bar.classList.toggle('show', visible);
    const batch = Number(appConfig.practiceBatch);
    const batchTxt = batch > 0 ? `每次 ${batch} 人` : '每次全部';
    document.getElementById('practiceSettingSummary').innerHTML =
      `<strong>${MODE_NAMES[normalizeMode(appConfig.preferredMode)]}</strong> · ${batchTxt}<br>考核项 ${getEffectiveQuizFields().length} 项（第 ${userStore.roundIndex || 1} 轮）`;
  }

  function renderPracticeSettingsModal() {
    const mode = normalizeMode(appConfig.preferredMode);
    ['Quiz', 'Flash', 'Write'].forEach(k => {
      document.getElementById('pmode' + k)?.classList.toggle('active', mode === k.toLowerCase());
    });
    document.getElementById('pmodeDesc').textContent = MODE_DESCS[mode];
    const batch = Number(appConfig.practiceBatch);
    document.querySelectorAll('#practiceBatchPills .count-pill').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-batch')) === batch);
    });
    const inp = document.getElementById('practiceCustomBatch');
    if (inp) inp.value = [0, 10, 15, 20, 30, 50].includes(batch) ? '' : String(batch);
    renderFieldCheckGrid('practiceFieldCheckGrid');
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

  // 刷新多轮复习：清除当前错题/收藏的断点，下次重新抽取名单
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

  // 横向实时搜索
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
    const q = String(rawVal || '').trim().toLowerCase();
    const panel = document.getElementById('inlineSearchResultsPanel');
    const listEl = document.getElementById('inlineSearchResultsList');
    const countEl = document.getElementById('inlineSearchCountText');
    if (!q) {
      panel.style.display = 'none';
      return;
    }
    const hits = allStudents.filter(s => {
      const blob = `${s.studentId} ${s.name} ${s.major} ${s.nativePlace} ${s.hukou}`.toLowerCase();
      return blob.includes(q);
    }).slice(0, 30);

    panel.style.display = 'block';
    countEl.textContent = `找到 ${hits.length} 名学生${hits.length === 30 ? '（仅显示前30位）' : ''}`;
    if (!hits.length) {
      listEl.innerHTML = `<div style="text-align:center;padding:18px;font-size:12.5px;color:var(--text-muted);">未匹配到相关学生</div>`;
      return;
    }
    listEl.innerHTML = hits.map(s => `
      <div class="search-result-item" onclick="openSingleStudentFlash('${escapeHtml(s.studentId)}')">
        ${s.photo ? `<img class="search-avatar-thumb" src="${s.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`}
        <div style="flex:1;min-width:0;">
          <div style="font-size:14px;font-weight:800;color:var(--text-main);">${escapeHtml(s.name)} <span style="font-size:11.5px;font-weight:600;color:var(--text-sub);">${escapeHtml(s.studentId)}</span></div>
          <div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.major)} · 籍贯:${escapeHtml(s.nativePlace || '-')} · 户口:${escapeHtml(s.hukou || '-')}</div>
        </div>
        <span class="tag-chip">查看</span>
      </div>
    `).join('');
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

  function startQuickDeck(filter) {
    if (!allStudents.length) return showToast('请先导入学生数据包');
    let list = [];
    let title = '全部学生';
    if (filter === 'ALL') {
      list = allStudents;
      title = '全部学生';
    } else if (filter === 'KEY') {
      list = allStudents.filter(s => s.isKeyConcern === '是');
      title = '重点关注学生';
    } else if (filter === 'NEEDY') {
      list = allStudents.filter(s => s.isFinanciallyNeedy === '是');
      title = '困难生专场';
    } else if (filter === 'RAND20') {
      list = shuffle(allStudents).slice(0, 20);
      title = '随机20人速练';
    }
    if (!list.length) return showToast('该分类下暂无学生');
    // 未练过的优先排前面
    const ordered = filter === 'RAND20'
      ? list
      : list.slice().sort((a, b) => {
          const da = userStore.roundPracticed[a.studentId] ? 1 : 0;
          const db = userStore.roundPracticed[b.studentId] ? 1 : 0;
          return da - db;
        });
    launchSession({
      title,
      ids: applyPracticeBatch(ordered.map(s => s.studentId)),
      studyMode: appConfig.preferredMode,
      isExam: false,
      sessKey: null
    });
  }

  function startMajorPractice(majorName) {
    const list = allStudents.filter(s => (s.major || '未分专业') === majorName);
    if (!list.length) return showToast('该专业暂无学生');
    const ordered = list.slice().sort((a, b) => {
      const da = userStore.roundPracticed[a.studentId] ? 1 : 0;
      const db = userStore.roundPracticed[b.studentId] ? 1 : 0;
      return da - db;
    });
    launchSession({
      title: majorName,
      ids: applyPracticeBatch(ordered.map(s => s.studentId)),
      studyMode: appConfig.preferredMode,
      isExam: false,
      sessKey: null
    });
  }

  // ==========================================================
  // 练习 / 背题 / 抽测工作台核心引擎
  // ==========================================================
  function generateQuizQuestionsForStudent(student, fields) {
    return fields.map(fieldKey => {
      const fMeta = ALL_FIELDS.find(x => x.key === fieldKey);
      const correctVal = String(student[fieldKey] || '').trim();
      let options = [];

      if (fMeta && fMeta.binary) {
        options = fMeta.choices.slice();
      } else if (fieldKey === 'name') {
        const sameGenderMajor = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal && s.gender === student.gender && s.major === student.major).map(s => s.name);
        const sameGender = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal && s.gender === student.gender).map(s => s.name);
        const others = allStudents.filter(s => s.studentId !== student.studentId && s.name && s.name !== correctVal).map(s => s.name);
        const pool = Array.from(new Set([...shuffle(sameGenderMajor), ...shuffle(sameGender), ...shuffle(others)]));
        options = shuffle([correctVal, ...pool.slice(0, 3)]);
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
      }

      return {
        fieldKey,
        label: fMeta ? fMeta.label : fieldKey,
        correctVal,
        options,
        binary: !!(fMeta && fMeta.binary)
      };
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

  function launchSession({ title, ids, studyMode, isExam, sessKey, startIndex = 0, reviewKind = null }) {
    const validIds = ids.filter(id => studentById.has(id));
    if (!validIds.length) return showToast('没有可练习的学生记录');

    activeSession = {
      title,
      ids: validIds,
      index: Math.max(0, Math.min(validIds.length - 1, startIndex)),
      studyMode: isExam ? 'quiz' : (studyMode || 'quiz'),
      isExam: !!isExam,
      sessKey: sessKey || null,
      reviewKind: reviewKind || null,
      startedAt: Date.now(),
      elapsedSec: 0,
      // 每位学生的会话作答态：sid -> { revealed: Set, questions: [], selected: {}, submitted: bool, isAllCorrect: bool, ebRated: str }
      itemStates: {}
    };

    document.getElementById('quizView').classList.add('active');
    document.getElementById('btnToggleQuizModeInView').style.display = isExam ? 'none' : 'inline-flex';
    startQuizTimer();
    renderCurrentQuizItem();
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

  function exitQuizToHome() {
    clearInterval(quizTimerHandle);
    if (activeSession && activeSession.sessKey && !activeSession.isExam) {
      userStore.unfinishedSessions[activeSession.sessKey] = {
        ids: activeSession.ids,
        index: activeSession.index,
        studyMode: activeSession.studyMode
      };
      saveUserStore();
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

  function renderCurrentQuizItem() {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const student = studentById.get(sid);
    if (!student) return;

    const st = getOrCreateItemState(sid);
    const total = activeSession.ids.length;
    const idx = activeSession.index;

    document.getElementById('quizProgressBadge').textContent = `${idx + 1}/${total}`;
    document.getElementById('quizModeToggleLabel').textContent = { quiz: '切背题', flash: '切手写', write: '切做题' }[activeSession.studyMode] || '切模式';
    updateFavStarButton(sid);

    const nextBtn = document.getElementById('quizNextBtn');
    const bottomHint = document.getElementById('quizBottomHint');
    if (activeSession.isExam && idx === total - 1) {
      nextBtn.textContent = '交卷评分';
    } else if (idx === total - 1) {
      nextBtn.textContent = '完成本组';
    } else {
      nextBtn.textContent = '下一位';
    }
    bottomHint.textContent = activeSession.title;

    // 渲染主体
    const body = document.getElementById('quizScrollBody');
    const photoHtml = student.photo
      ? `<img src="${student.photo}" alt="学生照片" onclick="openPhotoZoom('${escapeHtml(sid)}')">`
      : `<div class="student-photo-placeholder">暂无照片<br>（学号：${escapeHtml(student.studentId)}）</div>`;

    const wrongBadge = userStore.wrongSet[sid]
      ? `<span class="tag-chip danger">错题 · 错${userStore.wrongSet[sid].wrongCount}次</span>`
      : '';

    let contentHtml = `
      <div class="student-photo-stage">
        <div class="student-photo-frame">${photoHtml}</div>
        <div class="photo-hint-bar">
          <span>${activeSession.studyMode === 'flash' ? '背题模式 · 点击下方遮罩翻看信息' : (activeSession.studyMode === 'write' ? '手写模式 · 看照片手写姓名' : (activeSession.isExam ? '空白抽测 · 请完成下方全部题目' : '做题模式 · 根据照片选出正确信息'))}</span>
          ${wrongBadge}
        </div>
      </div>
    `;

    if (activeSession.studyMode === 'flash') {
      contentHtml += renderFlashcardBody(student, st);
    } else if (activeSession.studyMode === 'write') {
      contentHtml += renderWriteBody(student, st);
    } else {
      contentHtml += renderQuizQuestionsBody(student, st);
    }

    body.innerHTML = contentHtml;
    body.scrollTop = 0;
    if (activeSession.studyMode === 'write') initHandwriteCanvas();

    // 实时保存断点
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
    const visibleFields = ALL_FIELDS.filter(f => {
      if (!f.optional) return true;
      return String(student[f.key] || '').trim() !== '';
    });

    const rowsHtml = visibleFields.map(f => {
      const val = String(student[f.key] || '').trim() || '未填写';
      const isShown = !!st.revealed[f.key];
      const isWarn = (f.key === 'isKeyConcern' || f.key === 'isFinanciallyNeedy') && val === '是';
      return `
        <div class="flash-info-row ${isShown ? 'revealed' : ''}" onclick="toggleFlashField('${f.key}')">
          <span class="flash-info-label">${escapeHtml(f.label)}</span>
          ${isShown
            ? `<span class="flash-info-value ${isWarn ? 'highlight-warn' : ''}">${escapeHtml(val)}</span>`
            : `<span class="flash-info-mask">点击显示</span>`
          }
        </div>
      `;
    }).join('');

    const allShown = visibleFields.every(f => st.revealed[f.key]);
    const ebInfo = userStore.ebbinghausWrong[student.studentId] || userStore.ebbinghausFav[student.studentId];
    const ebStage = ebInfo ? `已巩固 ${ebInfo.reviewCount || 0} 轮` : '首次识记';

    return `
      <div class="flash-info-list">${rowsHtml}</div>
      <div class="flash-toolbar">
        <button class="flat-btn sm" style="flex:1;" onclick="setAllFlashFields(${!allShown})">${allShown ? '全部隐藏' : '一键全部显示'}</button>
      </div>
      <div class="eb-feedback-box">
        <div class="eb-feedback-title">
          <span>记忆自评（联动错题本与艾宾浩斯遗忘曲线）</span>
          <span style="color:var(--primary);">${ebStage}</span>
        </div>
        <div class="eb-btn-grid">
          <button class="eb-rate-btn forget" onclick="rateFlashMemory('forget')">忘记${st.ebRated === 'forget' ? ' ✓' : ''}</button>
          <button class="eb-rate-btn fuzzy" onclick="rateFlashMemory('fuzzy')">模糊${st.ebRated === 'fuzzy' ? ' ✓' : ''}</button>
          <button class="eb-rate-btn remember" onclick="rateFlashMemory('remember')">记得${st.ebRated === 'remember' ? ' ✓' : ''}</button>
        </div>
      </div>
    `;
  }

  function toggleFlashField(fieldKey) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    st.revealed[fieldKey] = !st.revealed[fieldKey];
    renderCurrentQuizItem();
  }

  function setAllFlashFields(show) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    ALL_FIELDS.forEach(f => { st.revealed[f.key] = !!show; });
    renderCurrentQuizItem();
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
    } else {
      renderCurrentQuizItem();
    }
  }

  // ==========================================================
  // 手写模式：看照片手写姓名，可提示拼音防生僻字
  // ==========================================================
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
        tail += `
          <div style="font-size:12px;color:var(--text-sub);margin:10px 0 6px;font-weight:700;text-align:center;">对照你写的字，请自评（写错/错别字也算错）</div>
          <div class="eb-btn-grid" style="grid-template-columns:1fr 1fr;">
            <button class="eb-rate-btn forget" onclick="rateHandwrite(false)">写错了</button>
            <button class="eb-rate-btn remember" onclick="rateHandwrite(true)">写对了</button>
          </div>`;
      } else {
        tail += `<div style="margin-top:10px;padding:10px 12px;border-radius:10px;font-size:13px;font-weight:800;${hw.rated === 'ok' ? 'background:var(--correct-bg);color:var(--correct);' : 'background:var(--wrong-bg);color:var(--wrong);'}">${hw.rated === 'ok' ? '写对了！已记录本次识记成果。' : '已记入错题本与艾宾浩斯复习队列。'}</div>` + renderFullProfileCard(student);
      }
    }
    return `
      <div class="hw-guide-row">
        <span>请在下方手写该学生的姓名（共 ${nameLen} 个字）</span>
      </div>
      <div class="hw-canvas-wrap"><canvas id="hwCanvas"></canvas></div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:8px;">
        <button class="flat-btn sm" onclick="undoHandwriteStroke()">撤销</button>
        <button class="flat-btn sm" onclick="clearHandwrite()">清空</button>
        <button class="flat-btn sm soft" onclick="toggleHandwritePinyin()">${hw.hinted ? '隐藏拼音' : '提示拼音'}</button>
      </div>
      ${pinyinBox}
      ${tail}`;
  }

  function redrawHandwrite(canvas, strokes) {
    const ctx = canvas.getContext('2d');
    const dpr = canvas._dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const w = canvas.width / dpr, h = canvas.height / dpr;
    // 田字格辅助线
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
    const pos = (e) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      current = [pos(e)];
      hw.strokes.push(current);
      redrawHandwrite(canvas, hw.strokes);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!current) return;
      current.push(pos(e));
      redrawHandwrite(canvas, hw.strokes);
    });
    const end = () => { current = null; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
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
    if (!student.pinyin) {
      return showToast('该学生暂无拼音，请用最新版打包脚本重新生成数据包', 3000);
    }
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
    const qsHtml = st.questions.map((q, qIdx) => {
      const picked = st.selected[q.fieldKey];
      let cardCls = '';
      let statusTag = '';
      if (st.submitted && !activeSession.isExam) {
        const ok = picked === q.correctVal;
        cardCls = ok ? 'is-correct' : 'is-wrong';
        statusTag = ok
          ? `<span class="tag-chip correct">正确</span>`
          : `<span class="tag-chip danger">答案：${escapeHtml(q.correctVal)}</span>`;
      }

      const optsHtml = q.options.map((opt, oIdx) => {
        let btnCls = '';
        if (st.submitted && !activeSession.isExam) {
          if (opt === q.correctVal) btnCls = 'correct';
          else if (opt === picked && opt !== q.correctVal) btnCls = 'wrong';
        } else if (picked === opt) {
          btnCls = 'selected';
        }
        return `
          <button class="opt-btn ${btnCls}" onclick="selectQuizOption('${q.fieldKey}', '${escapeHtml(opt).replace(/'/g, "\\'")}')">
            <span class="opt-letter">${letters[oIdx] || oIdx + 1}</span>
            <span>${escapeHtml(opt)}</span>
          </button>
        `;
      }).join('');

      const singleCol = q.options.some(o => o.length > 9);
      return `
        <div class="subq-card ${cardCls}">
          <div class="subq-header">
            <span class="subq-title">${qIdx + 1}. 请选择该学生的【${escapeHtml(q.label)}】</span>
            ${statusTag}
          </div>
          <div class="subq-options-grid ${singleCol ? 'cols-1' : ''}">${optsHtml}</div>
        </div>
      `;
    }).join('');

    const answeredCount = Object.keys(st.selected).length;
    const totalSubQ = st.questions.length;

    let actionArea = '';
    if (!activeSession.isExam) {
      if (!st.submitted) {
        actionArea = `
          <button class="flat-btn primary" style="width:100%;margin-top:14px;" onclick="submitCurrentQuizItem()">
            提交本题批改（已选 ${answeredCount}/${totalSubQ} 项）
          </button>
        `;
      } else {
        const summaryBanner = st.isAllCorrect
          ? `<div style="margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--correct-bg);color:var(--correct);font-size:13px;font-weight:800;">全部答对！已记录本次识记成果。</div>`
          : `<div style="margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--wrong-bg);color:var(--wrong);font-size:13px;font-weight:800;">存在答错项，该学生已自动收录至错题本与艾宾浩斯复习队列。</div>`;
        actionArea = summaryBanner + renderFullProfileCard(student);
      }
    } else {
      actionArea = `
        <div style="margin-top:12px;font-size:12px;color:var(--text-sub);text-align:center;">
          本位学生已选 ${answeredCount}/${totalSubQ} 项（抽测模式交卷后统一评分）
        </div>
      `;
    }

    return `<div class="subq-list">${qsHtml}</div>${actionArea}`;
  }

  function renderFullProfileCard(student) {
    const kvs = ALL_FIELDS
      .filter(f => !f.optional || String(student[f.key] || '').trim() !== '')
      .map(f => `
        <div>
          <span class="profile-kv-label">${escapeHtml(f.label)}：</span>
          <span class="profile-kv-val">${escapeHtml(student[f.key] || '未填写')}</span>
        </div>
      `).join('');
    return `
      <div class="full-profile-card">
        <div style="font-size:13px;font-weight:800;color:var(--primary);">完整学情档案核对</div>
        <div class="full-profile-grid">${kvs}</div>
      </div>
    `;
  }

  function selectQuizOption(fieldKey, value) {
    if (!activeSession) return;
    const sid = activeSession.ids[activeSession.index];
    const st = getOrCreateItemState(sid);
    if (st.submitted && !activeSession.isExam) return;
    st.selected[fieldKey] = value;

    if (!activeSession.isExam && appConfig.autoSubmitQuiz) {
      const allPicked = st.questions.every(q => st.selected[q.fieldKey] !== undefined);
      if (allPicked) {
        submitCurrentQuizItem();
        return;
      }
    }
    renderCurrentQuizItem();
  }

  function submitCurrentQuizItem() {
    if (!activeSession || activeSession.isExam) return;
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
    st.questions.forEach(q => {
      const ok = st.selected[q.fieldKey] === q.correctVal;
      fieldResults[q.fieldKey] = ok;
      if (!ok) allOk = false;
    });
    st.submitted = true;
    st.isAllCorrect = allOk;
    recordStudentOutcome(sid, allOk, fieldResults, activeSession.reviewKind || 'quiz');
    renderCurrentQuizItem();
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
    renderCurrentQuizItem();
  }

  function handleQuizNextAction() {
    if (!activeSession) return;
    const isLast = activeSession.index >= activeSession.ids.length - 1;
    if (!isLast) {
      activeSession.index += 1;
      renderCurrentQuizItem();
      return;
    }
    if (activeSession.isExam) {
      finishMockExam();
      return;
    }
    if (activeSession.sessKey) {
      delete userStore.unfinishedSessions[activeSession.sessKey];
      saveUserStore();
    }
    showToast('本组练习已全部完成！');
    exitQuizToHome();
  }

  function openPhotoZoom(sid) {
    const st = studentById.get(sid);
    if (!st || !st.photo) return;
    document.getElementById('photoZoomImg').src = st.photo;
    openModal('photoZoomModal');
  }

  function openSheetDrawer() {
    if (!activeSession) return;
    document.getElementById('sheetDrawerTitle').textContent = `学生题卡（共 ${activeSession.ids.length} 位）`;
    const grid = document.getElementById('sheetGridContainer');
    grid.innerHTML = activeSession.ids.map((sid, idx) => {
      const st = activeSession.itemStates[sid];
      let cls = '';
      if (idx === activeSession.index) cls = 'current';
      else if (activeSession.isExam) {
        const pickedAll = st && st.questions.every(q => st.selected[q.fieldKey] !== undefined);
        if (pickedAll) cls = 'done-ok';
      } else if (st && st.isAllCorrect === true) {
        cls = 'done-ok';
      } else if (st && st.isAllCorrect === false) {
        cls = 'done-err';
      }
      return `<div class="sheet-cell ${cls}" onclick="jumpToQuizIndex(${idx})">${idx + 1}</div>`;
    }).join('');
    openModal('sheetDrawerModal');
  }

  function jumpToQuizIndex(idx) {
    if (!activeSession) return;
    activeSession.index = idx;
    closeModal('sheetDrawerModal');
    renderCurrentQuizItem();
  }

  // ==========================================================
  // TAB 2: 错题本与收藏（普通 / 错误率优先 / 艾宾浩斯）
  // ==========================================================
  function switchWrongSubTab(tab) {
    currentWrongSubTab = tab === 'fav' ? 'fav' : 'all';
    renderWrongPane();
  }

  function setReviewStrategy(strategy) {
    if (currentWrongSubTab === 'fav') {
      appConfig.favReviewMode = strategy === 'ebbinghaus' ? 'ebbinghaus' : 'normal';
    } else {
      appConfig.wrongReviewMode = strategy;
    }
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
    if (!isNaN(n) && n > 0) {
      setReviewBatchSize(n);
    }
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
    } else {
      pool = shuffle(pool);
    }
    if (batchSize > 0 && pool.length > batchSize) {
      pool = pool.slice(0, batchSize);
    }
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
    } else {
      descEl.textContent = isFav
        ? '普通收藏复习模式：按专业自选人数自由复习全部已收藏学生。'
        : '普通错题复习模式：按专业自选人数自由复习全部累计错题学生。';
    }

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

    // 顶栏全库按钮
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

    // 按专业分组卡片
    const majorMap = new Map();
    pool.forEach(s => {
      const m = s.major || '未分专业';
      if (!majorMap.has(m)) majorMap.set(m, []);
      majorMap.get(m).push(s);
    });

    container.innerHTML = Array.from(majorMap.entries()).map(([majorName, subList]) => {
      const subDue = subList.filter(s => isStudentEbbinghausDue(s.studentId, kind)).length;
      const subTarget = strategy === 'ebbinghaus' ? subDue : subList.length;
      const planned = batchSize > 0 ? Math.min(batchSize, subTarget) : subTarget;
      const sess = userStore.unfinishedSessions[sessPrefix + majorName];
      const hasSess = !!(sess && sess.ids && sess.ids.length > 0);

      let descHtml = '';
      if (strategy === 'ebbinghaus') {
        descHtml = `艾宾浩斯到期 <strong style="color:var(--primary);">${subDue}</strong> 人 · 累计 ${subList.length} 人`;
      } else if (!isFav && strategy === 'errorRate') {
        let multiWrong = 0, maxRate = 0;
        subList.forEach(s => {
          const m = getStudentErrorMetrics(s.studentId);
          if (m.wrong >= 2) multiWrong++;
          if (m.errorRate > maxRate) maxRate = m.errorRate;
        });
        descHtml = `累计错题 <strong style="color:var(--primary);">${subList.length}</strong> 人 · 反复错 ${multiWrong} 人 · 最高错误率 ${Math.round(maxRate * 100)}%`;
      } else {
        descHtml = `累计${isFav ? '收藏' : '错题'} <strong style="color:var(--primary);">${subList.length}</strong> 人 · 艾宾浩斯到期 ${subDue} 人`;
      }

      const safeMajor = escapeHtml(majorName).replace(/'/g, "\\'");
      const btnsHtml = subTarget === 0
        ? `<span style="font-size:12px;color:var(--correct);font-weight:800;">今日已清</span>`
        : hasSess
          ? `<div style="display:flex;gap:6px;flex-shrink:0;">
               <button class="flat-btn sm" onclick="startWrongOrFavByMajor('${safeMajor}', true)">重练</button>
               <button class="flat-btn primary sm" onclick="startWrongOrFavByMajor('${safeMajor}', false)">继续</button>
             </div>`
          : `<button class="flat-btn primary sm" onclick="startWrongOrFavByMajor('${safeMajor}', true)">练习 ${planned} 人</button>`;

      return `
        <div class="wrong-subject-card">
          <div style="min-width:0;flex:1;">
            <div style="font-size:14.5px;font-weight:800;color:var(--text-main);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(majorName)}</div>
            <div style="font-size:12px;color:var(--text-sub);margin-top:3px;">${descHtml}</div>
            ${hasSess ? `<div style="font-size:11px;color:var(--primary);margin-top:3px;font-weight:700;">上次练到第 ${(sess.index || 0) + 1}/${sess.ids.length} 位</div>` : ''}
          </div>
          ${btnsHtml}
        </div>
      `;
    }).join('');
  }

  function startWrongOrFavDirect(forceRestart) {
    startWrongOrFavByMajor('ALL', forceRestart);
  }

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
    if (majorName !== 'ALL') {
      pool = pool.filter(s => (s.major || '未分专业') === majorName);
    }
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

  // ==========================================================
  // TAB 3: 模拟抽测（100% 空白独立作答）
  // ==========================================================
  function renderExamPane() {
    const sel = document.getElementById('examScopeSelect');
    const prevVal = sel.value || 'ALL';
    const majors = Array.from(new Set(allStudents.map(s => s.major || '未分专业'))).sort();
    const opts = [
      `<option value="ALL">全部学生（${allStudents.length} 人）</option>`
    ];
    if (hasFieldInBank('isKeyConcern')) {
      const cnt = allStudents.filter(s => s.isKeyConcern === '是').length;
      opts.push(`<option value="KEY">重点关注学生（${cnt} 人）</option>`);
    }
    if (hasFieldInBank('isFinanciallyNeedy')) {
      const cnt = allStudents.filter(s => s.isFinanciallyNeedy === '是').length;
      opts.push(`<option value="NEEDY">困难生专场（${cnt} 人）</option>`);
    }
    majors.forEach(m => {
      const cnt = allStudents.filter(s => (s.major || '未分专业') === m).length;
      opts.push(`<option value="MAJOR:${escapeHtml(m)}">${escapeHtml(m)}（${cnt} 人）</option>`);
    });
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
    histEl.innerHTML = hist.slice(0, 20).map(item => `
      <div style="border:1.5px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--bg);display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div style="min-width:0;flex:1;">
          <div style="font-size:13.5px;font-weight:800;color:var(--text-main);">${escapeHtml(item.title)}</div>
          <div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;">
            ${new Date(item.ts).toLocaleString()} · 耗时 ${formatDuration(item.durationSec)} · 全对 ${item.correct}/${item.total} 人
          </div>
        </div>
        <span class="tag-chip ${item.rate >= 80 ? 'correct' : (item.rate >= 60 ? 'warn' : 'danger')}">${item.rate}%</span>
      </div>
    `).join('');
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
    if (appConfig.examCount > 0 && picked.length > appConfig.examCount) {
      picked = picked.slice(0, appConfig.examCount);
    }

    launchSession({
      title: `${title}（${picked.length}人）`,
      ids: picked.map(s => s.studentId),
      studyMode: 'quiz',
      isExam: true,
      sessKey: null
    });
  }

  function finishMockExam() {
    if (!activeSession || !activeSession.isExam) return;
    const ids = activeSession.ids;
    const durationSec = activeSession.elapsedSec;
    const title = activeSession.title;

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
      recordStudentOutcome(sid, allOk, fieldRes, 'exam');
    });

    const rate = ids.length ? Math.round((fullCorrectCount / ids.length) * 100) : 0;
    const fieldRates = {};
    Object.entries(fieldAgg).forEach(([k, v]) => {
      fieldRates[k] = v.total ? Math.round((v.correct / v.total) * 100) : 0;
    });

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

    lastExamWrongIds = wrongIds;
    clearInterval(quizTimerHandle);
    activeSession = null;
    document.getElementById('quizView').classList.remove('active');

    // 渲染成绩单弹窗
    const dimsHtml = Object.entries(fieldRates).map(([k, r]) => `
      <div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px;padding:6px 0;border-bottom:1px solid var(--border);">
        <span style="font-weight:700;">${escapeHtml(getFieldLabel(k))}</span>
        <span style="font-weight:800;color:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--warn)' : 'var(--wrong)')};">${r}%</span>
      </div>
    `).join('');

    document.getElementById('examResultBody').innerHTML = `
      <div style="text-align:center;padding:12px;border-radius:10px;background:var(--bg);border:1.5px solid var(--border);">
        <div style="font-size:30px;font-weight:900;color:var(--primary);">${rate}%</div>
        <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px;">全对 ${fullCorrectCount} / ${ids.length} 人 · 耗时 ${formatDuration(durationSec)}</div>
      </div>
      <div style="margin-top:10px;">
        <div style="font-size:12.5px;font-weight:800;color:var(--text-sub);margin-bottom:4px;">各维度正确率剖析</div>
        ${dimsHtml}
      </div>
      <div style="margin-top:10px;font-size:12px;color:var(--text-sub);">
        ${wrongIds.length ? `本次答错 ${wrongIds.length} 名学生，已全部自动收录至错题本。` : '全部学生均一次答对，表现非常出色！'}
      </div>
    `;
    document.getElementById('btnExamReviewWrong').style.display = wrongIds.length ? 'inline-flex' : 'none';
    openModal('examResultModal');
    renderExamPane();
  }

  function reviewExamWrongs() {
    closeModal('examResultModal');
    if (!lastExamWrongIds.length) return;
    launchSession({
      title: '本次抽测错题强化',
      ids: lastExamWrongIds,
      studyMode: 'flash',
      isExam: false,
      sessKey: null
    });
  }

  // ==========================================================
  // TAB 4: 统计
  // ==========================================================
  function renderStatsPane() {
    const body = document.getElementById('statsPaneBody');
    let totalAtt = 0, totalCor = 0;
    Object.values(userStore.studentStats || {}).forEach(st => {
      totalAtt += st.attempts || 0;
      totalCor += st.correct || 0;
    });
    const overallRate = totalAtt ? Math.round((totalCor / totalAtt) * 100) : 0;

    // 分维度正确率
    const fieldRows = ALL_FIELDS.filter(f => hasFieldInBank(f.key)).map(f => {
      const ft = userStore.fieldTotals[f.key] || { attempts: 0, correct: 0 };
      const r = ft.attempts ? Math.round((ft.correct / ft.attempts) * 100) : 0;
      return `
        <div style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;">
            <span style="font-weight:700;">${escapeHtml(f.label)}</span>
            <span style="color:var(--text-sub);font-weight:700;">${ft.attempts ? `${r}% (${ft.correct}/${ft.attempts})` : '暂无数据'}</span>
          </div>
          <div class="sub-progress-bar"><div class="sub-progress-fill" style="width:${r}%;background:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--primary)' : 'var(--wrong)')};"></div></div>
        </div>
      `;
    }).join('');

    // 预估考核分数：随机抽 10 名学生，每人 10 分，满分 100
    const est = estimateExamScore();

    // 分专业正确率
    const majorAgg = new Map();
    allStudents.forEach(s => {
      const m = s.major || '未分专业';
      if (!majorAgg.has(m)) majorAgg.set(m, { att: 0, cor: 0 });
      const st = userStore.studentStats[s.studentId];
      if (st) { majorAgg.get(m).att += st.attempts || 0; majorAgg.get(m).cor += st.correct || 0; }
    });
    const majorRows = Array.from(majorAgg.entries()).map(([m, v]) => {
      const r = v.att ? Math.round((v.cor / v.att) * 100) : 0;
      return `
        <div style="margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;">
            <span style="font-weight:700;">${escapeHtml(m)}</span>
            <span style="color:var(--text-sub);font-weight:700;">${v.att ? `${r}% (${v.cor}/${v.att})` : '暂无数据'}</span>
          </div>
          <div class="sub-progress-bar"><div class="sub-progress-fill" style="width:${r}%;background:${r >= 80 ? 'var(--correct)' : (r >= 60 ? 'var(--primary)' : 'var(--wrong)')};"></div></div>
        </div>`;
    }).join('');

    // 高频易错 Top 10
    const hardStudents = allStudents
      .map(s => ({ s, m: getStudentErrorMetrics(s.studentId) }))
      .filter(x => x.m.wrong > 0)
      .sort((a, b) => (b.m.errorRate - a.m.errorRate) || (b.m.wrong - a.m.wrong))
      .slice(0, 10);

    const hardHtml = hardStudents.length
      ? hardStudents.map(({ s, m }) => `
          <div class="search-result-item" onclick="openSingleStudentFlash('${escapeHtml(s.studentId)}')">
            ${s.photo ? `<img class="search-avatar-thumb" src="${s.photo}" alt="">` : `<div class="search-avatar-thumb"></div>`}
            <div style="flex:1;min-width:0;">
              <div style="font-size:13.5px;font-weight:800;">${escapeHtml(s.name)} <span style="font-size:11.5px;color:var(--text-sub);">${escapeHtml(s.major)}</span></div>
              <div style="font-size:11.5px;color:var(--text-sub);margin-top:2px;">答错 ${m.wrong} 次 / 共 ${m.attempts} 次</div>
            </div>
            <span class="tag-chip danger">错率 ${Math.round(m.errorRate * 100)}%</span>
          </div>
        `).join('')
      : `<div style="text-align:center;padding:18px;font-size:12.5px;color:var(--text-muted);">暂无易错学生记录</div>`;

    // 近 56 天打卡热力图
    const checkinSet = new Set(userStore.checkins || []);
    const cells = [];
    const now = new Date();
    for (let i = 55; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400 * 1000);
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const active = checkinSet.has(ds);
      cells.push(`<div class="heat-cell ${active ? 'l3' : ''}" title="${ds}${active ? ' 已打卡' : ''}"></div>`);
    }

    body.innerHTML = `
      <div class="flat-card primary-outline">
        <div class="card-title-row">
          <div class="card-title">预估考核分数</div>
          <span class="tag-chip">考核 10 名学生 · 满分 100</span>
        </div>
        ${est ? `
          <div style="display:flex;align-items:baseline;gap:6px;margin-top:6px;">
            <span style="font-size:36px;font-weight:900;color:${est.score >= 80 ? 'var(--correct)' : (est.score >= 60 ? 'var(--primary)' : 'var(--wrong)')};">${est.score}</span>
            <span style="font-size:13px;color:var(--text-sub);font-weight:700;">分（可能区间 ${est.low}–${est.high}）</span>
          </div>
          <div class="card-desc" style="margin-top:4px;">已练习 ${est.covered}/${allStudents.length} 人。按各学生历史正确率、最近一次结果与遗忘衰减估算，未练习的学生按 0 分计。${est.covered < allStudents.length ? '多练几位会更准。' : ''}</div>`
          : `<div class="card-desc" style="margin-top:6px;">导入学生数据并练习后显示预估分数。</div>`}
      </div>

      <div class="home-summary-grid" style="padding:0;">
        <div class="summary-stat-box">
          <div class="summary-stat-val primary">${allStudents.length}</div>
          <div class="summary-stat-label">学生总数</div>
        </div>
        <div class="summary-stat-box">
          <div class="summary-stat-val">${totalAtt}</div>
          <div class="summary-stat-label">累计作答</div>
        </div>
        <div class="summary-stat-box">
          <div class="summary-stat-val correct">${totalAtt ? overallRate + '%' : '--'}</div>
          <div class="summary-stat-label">综合正确率</div>
        </div>
        <div class="summary-stat-box">
          <div class="summary-stat-val">${(userStore.checkins || []).length}</div>
          <div class="summary-stat-label">打卡天数</div>
        </div>
      </div>

      <div class="flat-card">
        <div class="card-title-row">
          <div class="card-title">近 8 周学习打卡热力图</div>
          <span style="font-size:11.5px;color:var(--primary);font-weight:700;">累计 ${(userStore.checkins || []).length} 天</span>
        </div>
        <div class="heatmap-grid">${cells.join('')}</div>
      </div>

      <div class="flat-card">
        <div class="card-title-row">
          <div class="card-title">分模块正确率</div>
          <span class="tag-chip">定位薄弱项</span>
        </div>
        <div style="font-size:12px;font-weight:800;color:var(--text-sub);margin:8px 0;">按考核项目</div>
        <div>${fieldRows}</div>
        <div style="font-size:12px;font-weight:800;color:var(--text-sub);margin:12px 0 8px;border-top:1px dashed var(--border);padding-top:10px;">按专业</div>
        <div>${majorRows}</div>
      </div>

      <div class="flat-card">
        <div class="card-title-row">
          <div class="card-title">高频易错学生 Top 10</div>
          <span style="font-size:11.5px;color:var(--text-muted);">点击直接背诵</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">${hardHtml}</div>
      </div>
    `;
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

  // ==========================================================
  // TAB 5: 设置、考核字段、数据包管理、缓存导入导出
  // ==========================================================
  function renderSettingsPane() {
    applyTheme(appConfig.theme);
    const ver = getEffectiveAppVersion();
    document.getElementById('settingsTopVersionTag').textContent = `v${ver}`;
    document.getElementById('appCurrentVersionBadge').textContent = `v${ver}`;

    // 运行环境提示
    const envEl = document.getElementById('appRuntimeEnvText');
    if (window.AndroidApp) {
      envEl.textContent = `当前环境：Android 原生客户端（v${ver}，支持应用内一键下载安装更新与本地自动缓存）`;
    } else if (window.location.protocol === 'app:') {
      envEl.textContent = `当前环境：iOS 独立离线客户端（v${ver}）`;
    } else {
      envEl.textContent = `当前环境：Web / PWA 浏览器（v${ver}，纯离线 IndexedDB 本地存储）`;
    }

    // 考核字段多选网格
    renderFieldCheckGrid('settingsFieldCheckGrid');
    renderFieldCheckGrid('practiceFieldCheckGrid');

    document.getElementById('settingAutoSubmitQuiz').checked = !!appConfig.autoSubmitQuiz;
    document.getElementById('settingDailyAutoBackup').checked = appConfig.dailyAutoBackup !== false;

    // 数据包信息
    const packInfoEl = document.getElementById('settingsPackInfoText');
    if (allStudents.length) {
      const photoCount = allStudents.filter(s => !!s.photo).length;
      packInfoEl.innerHTML = `已导入：<strong>${escapeHtml(packMeta.packName || '本地学生库')}</strong><br>共 <strong>${allStudents.length}</strong> 名学生（含照片 ${photoCount} 张） · 导入时间：${escapeHtml(packMeta.importedAt || '本地')}`;
    } else {
      packInfoEl.textContent = '当前未导入学生数据包。请通过本地脚本生成 stuphoto_pack.json 后导入。';
    }

    refreshDailyBackupStatusText();
  }

  function renderFieldCheckGrid(containerId) {
    const grid = document.getElementById(containerId);
    if (!grid) return;
    grid.innerHTML = ALL_FIELDS.map(f => {
      const available = !allStudents.length || hasFieldInBank(f.key);
      const checked = appConfig.quizFields.includes(f.key) && available;
      return `
        <label class="field-check-item ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''}">
          <input type="checkbox" ${checked ? 'checked' : ''} ${!available ? 'disabled' : ''} onchange="toggleQuizField('${f.key}', this.checked)">
          <span>${escapeHtml(f.label)}${f.optional ? (available ? ' (可选)' : ' (表无此列)') : ''}</span>
        </label>
      `;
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

  // ==========================================================
  // 学生数据包导入（.json）与网页快捷导入（CSV + 多选照片）
  // ==========================================================
  function getSelectedPackImportMode() {
    const checked = document.querySelector('input[name="packImportMode"]:checked');
    return checked ? checked.value : 'replace';
  }

  async function handleImportPackFile(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;

    try {
      showToast('正在解析并写入本机 IndexedDB...');
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed.students;
      if (!Array.isArray(list) || list.length === 0) {
        throw new Error('数据包中未包含有效的 students 学生数组');
      }

      const normalized = list
        .filter(item => item && (item.studentId || item.name))
        .map((item, idx) => ({
          studentId: String(item.studentId || `STU_${idx + 1}`).trim(),
          name: String(item.name || '').trim(),
          gender: String(item.gender || '').trim(),
          major: String(item.major || '未分专业').trim(),
          nativePlace: String(item.nativePlace || '').trim(),
          hukou: String(item.hukou || '').trim(),
          pinyin: String(item.pinyin || '').trim(),
          isKeyConcern: String(item.isKeyConcern || '').trim(),
          isFinanciallyNeedy: String(item.isFinanciallyNeedy || '').trim(),
          photo: String(item.photo || '').trim()
        }));

      const mode = getSelectedPackImportMode();
      await idbSaveStudents(normalized, mode);
      await reloadStudentsFromIdb();

      const availableFields = Array.isArray(parsed.availableFields)
        ? parsed.availableFields
        : ALL_FIELDS.filter(f => allStudents.some(s => String(s[f.key] || '').trim() !== '')).map(f => f.key);

      packMeta = {
        packName: parsed.packName || file.name.replace(/\.json$/i, ''),
        importedAt: new Date().toLocaleString(),
        count: allStudents.length,
        availableFields
      };
      await idbSetKv('packMeta', packMeta);

      showToast(`成功导入 ${normalized.length} 名学生（本机共 ${allStudents.length} 人）`, 2800);
      renderHomePane();
      if (currentBottomTab === 'settings') renderSettingsPane();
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

  // 网页端快捷导入：CSV + 多选照片 / 照片压缩包 (.zip)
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

  function isZipFile(f) {
    return /\.zip$/i.test(f.name || '') || /zip/i.test(f.type || '');
  }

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

  // 纯本地 zip 解析（支持 store / deflate，兼容 Windows GBK 中文文件名，零外部依赖）
  function decodeZipEntryName(bytes, isUtf8) {
    if (isUtf8) return new TextDecoder('utf-8').decode(bytes);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
      try { return new TextDecoder('gbk').decode(bytes); } catch (e2) { return new TextDecoder('utf-8').decode(bytes); }
    }
  }

  async function inflateRawBytes(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持直接解压 zip，请升级浏览器/WebView，或先手动解压后多选照片');
    }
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
      } catch (e) {
        continue;
      }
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
        isFinanciallyNeedy: ['困难生', '是否困难生', '家庭经济困难']
      };
      const headers = rows[0].map(h => h.replace(/[\s_\-（）()：:]+/g, '').toLowerCase());
      const colMap = {};
      Object.entries(aliases).forEach(([fk, list]) => {
        for (let i = 0; i < headers.length; i++) {
          if (list.some(a => headers[i].includes(a))) { colMap[fk] = i; break; }
        }
      });
      if (colMap.studentId === undefined || colMap.name === undefined) {
        throw new Error('未识别到「学号」和「姓名」表头');
      }

      const normBool = (v) => {
        const s = String(v || '').trim();
        return ['是', '1', 'true', 'yes', '重点', '困难', '√'].some(k => s.toLowerCase().includes(k)) && !s.startsWith('非') && !s.startsWith('否') ? '是' : '否';
      };

      const students = rows.slice(1).map(r => ({
        studentId: String(r[colMap.studentId] || '').trim(),
        name: String(r[colMap.name] || '').trim(),
        gender: colMap.gender !== undefined ? String(r[colMap.gender] || '').trim() : '',
        major: colMap.major !== undefined ? (String(r[colMap.major] || '').trim() || '未分专业') : '未分专业',
        nativePlace: colMap.nativePlace !== undefined ? String(r[colMap.nativePlace] || '').trim() : '',
        hukou: colMap.hukou !== undefined ? String(r[colMap.hukou] || '').trim() : '',
        isKeyConcern: colMap.isKeyConcern !== undefined ? normBool(r[colMap.isKeyConcern]) : '',
        isFinanciallyNeedy: colMap.isFinanciallyNeedy !== undefined ? normBool(r[colMap.isFinanciallyNeedy]) : '',
        photo: ''
      })).filter(s => s.studentId && s.name);

      // 如选择了照片压缩包，先在浏览器本地解压出其中的图片
      let photoFileList = quickPhotoFiles.slice();
      for (let zi = 0; zi < quickZipFiles.length; zi++) {
        const zf = quickZipFiles[zi];
        statusEl.textContent = `正在本地解压照片压缩包：${zf.name} ...`;
        const extracted = await extractImagesFromZip(zf);
        if (!extracted.length) throw new Error(`压缩包中没有可用的图片：${zf.name}`);
        photoFileList = photoFileList.concat(extracted);
      }

      // 匹配照片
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

      await idbSaveStudents(students, getSelectedPackImportMode());
      await reloadStudentsFromIdb();
      packMeta = {
        packName: quickCsvFile.name.replace(/\.csv$/i, ''),
        importedAt: new Date().toLocaleString(),
        count: allStudents.length,
        availableFields: Object.keys(colMap)
      };
      await idbSetKv('packMeta', packMeta);

      closeModal('quickImportModal');
      showToast(`导入成功：${students.length} 人（匹配照片 ${matchedCnt} 张）`, 3000);
      renderHomePane();
      if (currentBottomTab === 'settings') renderSettingsPane();
    } catch (err) {
      statusEl.textContent = `导入失败：${err.message}`;
    }
  }

  // ==========================================================
  // 每日自动缓存保护 + 手动导出/导入缓存
  // ==========================================================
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
      await idbSetKv('dailyAutoBackup', {
        backupDate: payload.backupDate,
        savedAt: Date.now(),
        jsonStr
      });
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
    if (!found || !found.payload || !found.payload.userStore) {
      return showToast('未找到可用的每日自动缓存');
    }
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
    if (payload.userStore) {
      userStore = Object.assign(createEmptyUserStore(), payload.userStore);
    }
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
      if (!payload || !payload.userStore) {
        throw new Error('文件格式无效，缺少 userStore 学习记录字段');
      }
      applyImportedBackupPayload(payload);
      showToast('学习记录缓存导入成功！');
      renderHomePane();
      renderSettingsPane();
    } catch (err) {
      showToast(`导入缓存失败：${err.message}`, 3000);
    }
  }

  // ==========================================================
  // 新一轮重刷 & 清除本地数据二次确认
  // ==========================================================
  function openNewRoundModal() {
    openModal('newRoundModal');
  }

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

  // ==========================================================
  // 应用内更新检查（仅单向拉取 version.json / Release，零数据上传）
  // ==========================================================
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
    } finally {
      clearTimeout(t);
    }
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
        resultArea.innerHTML = `
          <div style="font-weight:800;color:var(--primary);margin-bottom:6px;">发现新版本 v${escapeHtml(remoteInfo.version)}</div>
          <button class="flat-btn primary sm" style="width:100%;" onclick="openUpdateModal()">查看更新内容并下载</button>
        `;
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
    openModal('appUpdateModal');
  }

  function dismissUpdateModal() {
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

  // ==========================================================
  // 手势与键盘翻题
  // ==========================================================
  function bindGesturesAndKeys() {
    const quizBody = document.getElementById('quizScrollBody');
    quizBody.addEventListener('touchstart', (e) => {
      if (!e.touches.length) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });

    quizBody.addEventListener('touchend', (e) => {
      if (!activeSession || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.6) {
        navigateQuiz(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
      if (!activeSession) return;
      if (e.key === 'ArrowLeft') navigateQuiz(-1);
      else if (e.key === 'ArrowRight') navigateQuiz(1);
    });
  }

  // ==========================================================
  // 初始化启动流程
  // ==========================================================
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
    } catch (e) {
      console.error('IndexedDB init error:', e);
    }

    renderHomePane();
    await checkDailyBackupRecoveryOnBoot();

    // 注册离线 Service Worker（仅 http/https 环境）
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // 暴露全局点击回调
  Object.assign(window, {
    switchBottomTab,
    jumpToFavTab,
    cycleThemeMode,
    applyTheme,
    handleDailyCheckin,
    expandInlineSearch,
    collapseInlineSearch,
    handleInlineSearch,
    openSingleStudentFlash,
    setPreferredStudyMode,
    openPracticeSettings,
    setPracticeBatch,
    refreshReviewRounds,
    undoHandwriteStroke,
    clearHandwrite,
    toggleHandwritePinyin,
    revealHandwriteAnswer,
    rateHandwrite,
    startQuickDeck,
    startMajorPractice,
    exitQuizToHome,
    toggleCurrentStudyMode,
    toggleFavoriteCurrent,
    toggleFlashField,
    setAllFlashFields,
    rateFlashMemory,
    selectQuizOption,
    submitCurrentQuizItem,
    navigateQuiz,
    handleQuizNextAction,
    openPhotoZoom,
    openSheetDrawer,
    jumpToQuizIndex,
    switchWrongSubTab,
    setReviewStrategy,
    setReviewStudyMode,
    setReviewBatchSize,
    setCustomBatchSize,
    startWrongOrFavDirect,
    startWrongOrFavByMajor,
    setExamCount,
    startMockExam,
    reviewExamWrongs,
    toggleQuizField,
    resetDefaultQuizFields,
    toggleAutoSubmitQuiz,
    handleImportPackFile,
    confirmClearStudentBank,
    openQuickImportModal,
    onQuickCsvPicked,
    onQuickPhotosPicked,
    runQuickImportInBrowser,
    toggleDailyAutoBackup,
    triggerManualDailyBackup,
    restoreFromDailyAutoBackup,
    downloadDailyBackupFile,
    exportLearningBackup,
    importLearningBackup,
    openNewRoundModal,
    confirmStartNewRound,
    openClearDataModal,
    advanceClearDataConfirm,
    checkAppUpdate,
    openUpdateModal,
    dismissUpdateModal,
    triggerApkUpdate,
    closeModal
  });

  document.addEventListener('DOMContentLoaded', boot);
})();
