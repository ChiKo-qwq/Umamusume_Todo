(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const names = { characters: '角色管理', events: '出摊计划', shop: '店铺设置', voting: '御守投票' };
  const statuses = { none: '未制作', doing: '制作中', done: '已制作' };
  const state = {
    password: '', unlocked: false, session: 0, view: 'characters', loginBusy: false,
    items: [], version: -1, itemsLoaded: false, signature: '', filter: 'all', search: '', missingTranslations: false,
    pending: new Map(), failures: new Map(), writeEpoch: 0, polling: false,
    baseline: null, draft: null, settingsError: false, loadingSettings: false,
    saving: false, conflict: false, editor: null, pausedEditor: null, toastTimer: null,
    translationEditor: null, pausedTranslationEditor: null,
    voting: null, votingMonth: '', loadingVoting: false, votingRequest: 0, votingError: '',
    votingBinding: null, generatingBinding: false, votingBindingError: '',
  };
  const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
  const clone = (value) => JSON.parse(JSON.stringify(value));
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function draftContent(value) {
    return value ? JSON.stringify({ shopUrl: value.shopUrl, events: value.events }) : '';
  }
  function dirty() { return draftContent(state.draft) !== draftContent(state.baseline); }
  function notice(text) {
    $('global-notice-text').textContent = text;
    $('global-notice').hidden = !text;
  }
  function toast(text) {
    clearTimeout(state.toastTimer);
    $('toast').textContent = text;
    $('toast').hidden = false;
    state.toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
  }
  async function request(url, { method = 'GET', body, password = state.password } = {}) {
    const headers = {};
    if (password) headers['X-Password'] = password;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'same-origin' });
    } catch {
      throw Object.assign(new Error('连接失败，请检查网络后重试。'), { status: 0 });
    }
    let data;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const messages = {
        400: '提交内容未通过检查，请确认活动名称、日期和店铺链接。',
        401: '管理密码已失效，请重新登录。',
        409: '服务器已有更新，草稿已保留。请重新载入最新配置后再编辑。',
        413: '配置内容过大，请减少出摊计划或缩短文字后重试。',
        503: '服务器暂时无法读取或保存配置，请稍后重试。',
      };
      if (url.startsWith('/api/admin/translations')) Object.assign(messages, {
        400: '译名格式无效，请填写最多 100 字且不含换行或控制字符的文字。',
        409: '译名已有更新，请重新载入最新译名后核对。',
        413: '译名内容过大，请缩短文字后重试。',
        503: '服务器暂时无法读取或保存译名，请稍后重试。',
      });
      if (url.startsWith('/api/admin/voting')) Object.assign(messages, {
        400: '投票月份无效，请选择列表中的月份。',
        409: '投票群已绑定，请刷新查看最新状态。',
        503: '投票数据暂时不可用，请稍后重试或检查服务器数据文件。',
      });
      const safeValidation = response.status === 400 && typeof data?.error === 'string' && data.error.startsWith('QQ 机器人配置无效：') ? data.error.slice('QQ 机器人配置无效：'.length) : '';
      throw Object.assign(new Error(safeValidation || messages[response.status] || '服务器暂时无法完成请求，请稍后重试。'), { status: response.status, current: data?.current });
    }
    if (!data || typeof data !== 'object') throw new Error('服务器返回内容异常，请稍后重试。');
    return data;
  }
  function returnToLogin(message, reset = false) {
    state.unlocked = false;
    state.password = '';
    state.session += 1;
    state.pending.clear();
    state.polling = false;
    state.loadingSettings = false;
    state.saving = false;
    state.voting = null;
    state.votingMonth = '';
    state.loadingVoting = false;
    state.votingRequest += 1;
    state.votingError = '';
    state.votingBinding = null;
    state.generatingBinding = false;
    state.votingBindingError = '';
    $('voting-binding-command').value = '';
    renderVoting();
    if (!reset && state.editor) state.pausedEditor = { ...state.editor, fields: editorValue() };
    if ($('event-dialog').open) $('event-dialog').close();
    state.editor = null;
    if (!reset && state.translationEditor) state.pausedTranslationEditor = {
      id: state.translationEditor.id, value: $('translation-name').value,
      initial: state.translationEditor.initial,
    };
    if ($('translation-dialog').open) $('translation-dialog').close();
    state.translationEditor = null;
    if (reset) {
      state.baseline = null;
      state.draft = null;
      state.items = [];
      state.version = -1;
      state.signature = '';
      state.itemsLoaded = false;
      state.conflict = false;
      state.failures.clear();
      state.pausedEditor = null;
      state.pausedTranslationEditor = null;
    }
    $('admin-screen').hidden = true;
    $('login-screen').hidden = false;
    $('login-password').value = '';
    $('login-error').textContent = message || '';
    $('login-error').hidden = !message;
    $('login-password').focus();
  }
  function authFailure(error) {
    if (error.status !== 401) return false;
    returnToLogin('管理密码已失效，请重新登录。未发布的设置草稿会保留。');
    return true;
  }
  function setView(view) {
    if (!names[view]) return;
    state.view = view;
    for (const name of Object.keys(names)) $('view-' + name).hidden = name !== view;
    document.querySelectorAll('.nav-item').forEach((button) => {
      const active = button.dataset.view === view;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    $('current-view-name').textContent = names[view];
    renderSavebar();
    if (view === 'voting') loadVoting();
  }
  const votingDateFormat = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  function votingTime(value) { return votingDateFormat.format(new Date(value)); }
  function votingMonthLabel(value) {
    const [year, month] = value.split('-');
    return year + '年' + Number(month) + '月';
  }
  function selectedVoting() {
    const data = state.voting;
    return data && data.selectedMonth === (state.votingMonth || data.currentMonth) ? data : null;
  }
  function renderVoting() {
    const data = state.voting;
    const selected = selectedVoting();
    const busy = state.loadingVoting;
    $('voting-group-status').textContent = data ? data.groupBound ? '已绑定' : '未绑定' : '尚未读取';
    $('voting-group-status').className = 'voting-status' + (data?.groupBound ? ' open' : '');
    $('voting-group-description').textContent = data?.groupBound
      ? '已完成目标群绑定，机器人将在每月投票开始时发送公告。'
      : '点击生成口令后，在群 790740680 内 @机器人完成绑定。请核对群号后再发送。';
    const unavailableBot = data && (!data.bot?.enabled || !data.bot?.configured);
    if (unavailableBot) $('voting-group-description').textContent += ' 当前机器人接入尚未启用或配置不完整，请先检查服务器接入配置。';
    const bindingButton = $('generate-voting-binding');
    bindingButton.hidden = Boolean(data?.groupBound);
    bindingButton.disabled = !data || unavailableBot || state.generatingBinding;
    bindingButton.textContent = state.generatingBinding ? '正在生成…' : state.votingBinding ? '重新生成绑定口令' : '生成绑定口令';
    $('voting-binding').hidden = !state.votingBinding || Boolean(data?.groupBound);
    $('voting-binding-command').value = state.votingBinding?.command || '';
    $('voting-binding-expiry').textContent = state.votingBinding
      ? '口令在 ' + votingTime(state.votingBinding.expiresAt) + ' 失效（10 分钟内有效）。重新生成后旧口令失效。' : '';
    $('voting-binding-error').hidden = !state.votingBindingError;
    $('voting-binding-error').textContent = state.votingBindingError;
    if (data) {
      const months = [...new Set([data.currentMonth, ...data.months])].sort().reverse();
      const signature = months.join('|') + '|' + data.currentMonth;
      const select = $('voting-month');
      if (select.dataset.months !== signature) {
        const options = document.createDocumentFragment();
        for (const month of months) {
          const option = node('option', '', votingMonthLabel(month) + (month === data.currentMonth ? '（当月）' : ''));
          option.value = month;
          options.append(option);
        }
        select.replaceChildren(options);
        select.dataset.months = signature;
      }
      select.value = state.votingMonth || data.currentMonth;
      select.disabled = false;
    } else {
      $('voting-month').replaceChildren(node('option', '', '等待投票数据'));
      delete $('voting-month').dataset.months;
      $('voting-month').disabled = true;
    }
    $('refresh-voting').disabled = busy;
    $('refresh-voting').textContent = busy ? '正在刷新…' : '刷新结果';
    $('voting-load-error').hidden = !state.votingError;
    $('voting-load-error').textContent = state.votingError + (selected ? ' 以下保留上次读取的结果。' : '');
    $('voting-total').textContent = selected ? String(selected.totalVotes) : '—';
    $('voting-candidates').textContent = selected ? String(selected.results.length) : '—';
    $('voting-period-status').textContent = selected ? selected.isOpen ? '投票进行中' : Date.now() < Date.parse(selected.startAt) ? '尚未开始' : '投票已截止' : busy ? '正在读取…' : '暂无数据';
    $('voting-period-status').className = 'voting-status' + (selected?.isOpen ? ' open' : '');
    $('voting-period').textContent = selected ? votingTime(selected.startAt) + ' — ' + votingTime(selected.endAt) + '（北京时间）' : '';
    const rows = document.createDocumentFragment();
    const results = selected ? [...selected.results].sort((a, b) => b.votes - a.votes || collator.compare(a.name, b.name)) : [];
    let rank = 0;
    results.forEach((result, index) => {
      if (!index || result.votes !== results[index - 1].votes) rank = index + 1;
      const row = node('tr');
      row.append(node('td', 'voting-rank', String(rank)), node('td', 'voting-character', result.name), node('td', 'voting-count', String(result.votes)));
      rows.append(row);
    });
    $('voting-results-body').replaceChildren(rows);
    $('voting-results').hidden = results.length === 0;
    $('voting-results-caption').textContent = selected ? votingMonthLabel(selected.selectedMonth) + '投票排名' : '投票排名';
    $('voting-empty').hidden = results.length > 0;
    $('voting-empty-title').textContent = selected ? '本月暂无投票' : busy ? '正在读取投票结果…' : '暂时无法读取投票结果';
    $('voting-empty-description').textContent = selected
      ? selected.isOpen ? '群成员可 @机器人发送“/投票 马娘名字”参与。' : '此月份还没有投票记录。'
      : '可以查看当月与以往月份的投票情况。';
    $('voting-results-panel').setAttribute('aria-busy', String(busy));
    const announcement = selected?.announcement;
    let announcementText = '';
    if (selected) {
      if (announcement?.status === 'sent') announcementText = '本月公告已发送' + (announcement.sentAt ? ' · ' + votingTime(announcement.sentAt) : '');
      else if (announcement?.status === 'failed') announcementText = '本月公告发送失败，投票期间会自动重试。请检查 QQ 主动发言权限及服务器日志。';
      else if (!data.groupBound) announcementText = '本月公告未发送 · 请先绑定投票群。';
      else if (unavailableBot) announcementText = '本月公告未发送 · 机器人接入未启用或配置不完整。';
      else if (!selected.isOpen && Date.now() >= Date.parse(selected.endAt)) announcementText = '本月公告未发送 · 本月投票已截止。';
      else announcementText = '本月公告等待发送 · 每月 1 日 00:00 自动发送。';
    }
    $('voting-announcement').textContent = announcementText;
    $('voting-sync').textContent = state.votingError ? '连接中断 · 正在重试' : busy ? '正在同步…' : selected ? '已同步 · 自动更新' : '';
  }
  async function loadVoting({ force = false } = {}) {
    if (!state.unlocked || (state.loadingVoting && !force)) return;
    const session = state.session;
    const requestId = ++state.votingRequest;
    const month = state.votingMonth;
    state.loadingVoting = true;
    renderVoting();
    try {
      const data = await request('/api/admin/voting' + (month ? '?month=' + encodeURIComponent(month) : ''));
      if (session !== state.session || requestId !== state.votingRequest) return;
      const validMonth = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
      if (!validMonth(data.currentMonth) || !validMonth(data.selectedMonth) || !Array.isArray(data.months) || !data.months.every(validMonth) ||
          (month && data.selectedMonth !== month) || typeof data.groupBound !== 'boolean' || typeof data.isOpen !== 'boolean' ||
          !Number.isSafeInteger(data.totalVotes) || data.totalVotes < 0 || !Number.isFinite(Date.parse(data.startAt)) || !Number.isFinite(Date.parse(data.endAt)) ||
          !Array.isArray(data.results) || data.results.some((result) => !result || typeof result.name !== 'string' || !Number.isSafeInteger(result.votes) || result.votes < 0)) {
        throw new Error('投票数据格式异常，请稍后重试。');
      }
      state.voting = data;
      state.votingError = '';
      if (data.groupBound) { state.votingBinding = null; state.votingBindingError = ''; }
    } catch (error) {
      if (session !== state.session || requestId !== state.votingRequest) return;
      if (authFailure(error)) return;
      state.votingError = error.message;
    } finally {
      if (session === state.session && requestId === state.votingRequest) {
        state.loadingVoting = false;
        renderVoting();
      }
    }
  }
  async function generateVotingBinding() {
    if (!state.unlocked || !state.voting || state.voting.groupBound || state.generatingBinding) return;
    const session = state.session;
    state.generatingBinding = true;
    state.votingBindingError = '';
    renderVoting();
    try {
      const data = await request('/api/admin/voting/binding', { method: 'POST', body: {} });
      if (session !== state.session) return;
      if (typeof data.command !== 'string' || !data.command.startsWith('/绑定投票群 ') || !Number.isFinite(Date.parse(data.expiresAt))) throw new Error('绑定口令响应异常，请重新生成。');
      state.votingBinding = { command: data.command, expiresAt: data.expiresAt };
    } catch (error) {
      if (session !== state.session) return;
      if (authFailure(error)) return;
      state.votingBindingError = error.message;
      if (error.status === 409) loadVoting({ force: true });
    } finally {
      if (session === state.session) {
        state.generatingBinding = false;
        renderVoting();
        if (state.votingBinding) { $('voting-binding-command').focus(); $('voting-binding-command').select(); }
      }
    }
  }
  function itemName(item) { return item.chineseSimplified || item.chineseTraditional || item.japanese || item.english || '未命名角色'; }
  function translationSource(item) {
    return item.chineseSimplifiedSource || (!item.chineseSimplified ? 'missing' : /[（(]繁[）)]$/.test(item.chineseSimplified) ? 'traditional' : 'automatic');
  }
  function missingTranslation(item) { return ['traditional', 'missing'].includes(translationSource(item)); }
  function renderCharacters() {
    const counts = { none: 0, doing: 0, done: 0 };
    state.items.forEach((item) => { counts[item.status in statuses ? item.status : 'none'] += 1; });
    $('stat-total').textContent = state.itemsLoaded ? state.items.length : '—';
    Object.keys(counts).forEach((key) => { $('stat-' + key).textContent = state.itemsLoaded ? counts[key] : '—'; });
    $('nav-character-count').textContent = state.itemsLoaded ? state.items.length : '—';
    $('missing-translation-count').textContent = state.itemsLoaded ? String(state.items.filter(missingTranslation).length) : '—';
    const query = state.search.trim().toLocaleLowerCase();
    const items = state.items.filter((item) => (state.filter === 'all' || item.status === state.filter) && (!state.missingTranslations || missingTranslation(item)) && (!query || [item.chineseSimplified, item.chineseTraditional, item.japanese, item.english].some((value) => String(value || '').toLocaleLowerCase().includes(query))))
      .sort((a, b) => collator.compare(itemName(a), itemName(b)));
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const row = node('li', 'character-row');
      const name = node('div', 'character-name');
      name.append(node('strong', '', itemName(item)), node('small', '', item.english || ''));
      const translation = node('div', 'character-translation');
      const source = translationSource(item);
      translation.append(node('span', 'translation-source ' + source, source === 'manual' ? '手动设置' : source === 'automatic' ? '自动获取' : '待补译'));
      const editTranslation = node('button', 'edit-translation', '编辑译名');
      editTranslation.type = 'button';
      editTranslation.setAttribute('aria-label', '编辑' + itemName(item) + '的简体译名');
      editTranslation.addEventListener('click', () => openTranslationEditor(item.id));
      translation.append(editTranslation);
      name.append(translation);
      const aliases = node('div', 'character-aliases');
      aliases.append(node('span', '', item.japanese || '—'), node('span', '', item.chineseTraditional || '—'));
      const control = node('div', 'role-control');
      const pending = state.pending.has(item.id);
      const value = pending ? state.pending.get(item.id) : item.status;
      const select = node('select', 'role-select ' + (value in statuses ? value : 'none'));
      select.setAttribute('aria-label', itemName(item) + '的制作状态');
      Object.entries(statuses).forEach(([key, label]) => {
        const option = node('option', '', label);
        option.value = key;
        select.append(option);
      });
      select.value = value in statuses ? value : 'none';
      select.disabled = pending;
      select.addEventListener('change', () => saveRole(item.id, select.value));
      control.append(select);
      if (pending) control.append(node('span', 'role-save-state', '正在保存…'));
      else if (state.failures.has(item.id)) {
        const error = node('span', 'role-save-state error', '保存失败，已还原');
        const retry = node('button', 'role-retry', '重试');
        retry.type = 'button';
        retry.addEventListener('click', () => saveRole(item.id, state.failures.get(item.id)));
        error.append(retry);
        control.append(error);
      }
      row.append(name, aliases, control);
      fragment.append(row);
    }
    $('character-list').replaceChildren(fragment);
    $('visible-character-count').textContent = state.itemsLoaded ? items.length : '—';
    $('characters-empty').hidden = !state.itemsLoaded || items.length !== 0;
  }
  async function loadItems() {
    if (!state.unlocked || state.polling || state.pending.size || state.translationEditor?.saving) return;
    const session = state.session;
    const epoch = state.writeEpoch;
    state.polling = true;
    try {
      const data = await request('/api/items');
      if (session !== state.session || epoch !== state.writeEpoch || state.pending.size || state.translationEditor?.saving) return;
      if (!Array.isArray(data.items) || !Number.isSafeInteger(data.version)) throw new Error('角色清单格式异常。');
      if (data.version < state.version) return;
      const signature = JSON.stringify(data.items);
      const changed = signature !== state.signature || !state.itemsLoaded;
      state.items = data.items;
      state.version = data.version;
      state.signature = signature;
      state.itemsLoaded = true;
      $('characters-load-error').hidden = true;
      $('character-sync').textContent = '已同步 · 自动更新';
      if (changed) renderCharacters();
    } catch (error) {
      if (session !== state.session) return;
      if (authFailure(error)) return;
      $('character-sync').textContent = '连接中断 · 正在重试';
      $('characters-load-error').hidden = state.itemsLoaded;
    } finally {
      if (session === state.session) state.polling = false;
    }
  }
  async function saveRole(id, status) {
    const item = state.items.find((entry) => entry.id === id);
    if (!state.unlocked || !item || state.pending.has(id) || !(status in statuses)) return;
    if (item.status === status) { state.failures.delete(id); renderCharacters(); return; }
    const session = state.session;
    state.writeEpoch += 1;
    state.pending.set(id, status);
    state.failures.delete(id);
    renderCharacters();
    try {
      const saved = await request('/api/items/' + encodeURIComponent(id), { method: 'POST', body: { status } });
      if (session !== state.session) return;
      if (!(saved.status in statuses) || !Number.isSafeInteger(saved.version)) throw new Error('保存响应异常。');
      item.status = saved.status;
      state.version = Math.max(state.version, saved.version);
      state.signature = JSON.stringify(state.items);
      $('character-sync').textContent = '已保存 · 自动更新';
    } catch (error) {
      if (session !== state.session) return;
      if (authFailure(error)) return;
      state.failures.set(id, status);
      notice('角色状态保存失败，已恢复之前的状态。可在该角色旁重试。');
    } finally {
      if (session === state.session) {
        state.pending.delete(id);
        state.writeEpoch += 1;
        renderCharacters();
      }
    }
  }
  function translationDirty() {
    const editor = state.translationEditor;
    if (editor) return editor.initial !== $('translation-name').value;
    return Boolean(state.pausedTranslationEditor && state.pausedTranslationEditor.initial !== state.pausedTranslationEditor.value);
  }
  function renderTranslationEditor() {
    const editor = state.translationEditor;
    if (!editor) return;
    const item = editor.item;
    $('translation-english').textContent = item.english || '—';
    $('translation-japanese').textContent = item.japanese || '—';
    $('translation-traditional').textContent = item.chineseTraditional || '未获取到繁体译名';
    const automatic = item.chineseSimplifiedAutomatic ?? item.chineseSimplified ?? '';
    $('translation-automatic').textContent = !automatic || /[（(]繁[）)]$/.test(automatic) ? '未找到简体译名，暂用繁体名' : automatic;
    $('translation-current').textContent = itemName(item) + (translationSource(item) === 'manual' ? '（手动设置）' : '');
    $('translation-loading').hidden = !editor.loading && !editor.message;
    $('translation-loading').textContent = editor.loading ? '正在读取最新译名…' : editor.message || '';
    $('translation-form-error').hidden = !editor.error;
    $('translation-form-error').textContent = editor.error || '';
    const busy = editor.loading || editor.saving;
    $('translation-name').disabled = busy || !editor.ready;
    $('save-translation').disabled = busy || !editor.ready || editor.conflict;
    $('save-translation').textContent = editor.saving ? '正在保存…' : '保存译名';
    $('restore-translation').hidden = !item.chineseSimplifiedOverride;
    $('restore-translation').disabled = busy || !editor.ready || editor.conflict;
    $('reload-translation').hidden = !editor.error && !editor.conflict;
    $('reload-translation').disabled = busy;
    $('close-translation-dialog').disabled = editor.saving;
    $('cancel-translation').disabled = editor.saving;
  }
  async function loadTranslationEditor(editor, { preserveDraft = false } = {}) {
    if (!state.unlocked || state.translationEditor !== editor || editor.loading || editor.saving) return;
    const session = state.session;
    editor.loading = true;
    editor.error = '';
    editor.message = '';
    renderTranslationEditor();
    try {
      const data = await request('/api/admin/translations');
      if (session !== state.session || state.translationEditor !== editor) return;
      if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.items)) throw new Error('译名数据格式异常。');
      const item = data.items.find((entry) => entry.id === editor.id);
      if (!item) throw new Error('该角色已不在清单中，请关闭窗口后刷新清单。');
      editor.item = item;
      editor.revision = data.revision;
      editor.ready = true;
      editor.conflict = false;
      if (preserveDraft) editor.message = '已载入最新译名，输入内容已保留。请核对“当前生效”后再保存。';
      else {
        $('translation-name').value = item.chineseSimplifiedOverride || (missingTranslation(item) ? '' : item.chineseSimplified || '');
        editor.initial = $('translation-name').value;
      }
    } catch (error) {
      if (session !== state.session || state.translationEditor !== editor) return;
      if (authFailure(error)) return;
      editor.error = error.message + ' 输入内容已保留。';
    } finally {
      if (session === state.session && state.translationEditor === editor) {
        editor.loading = false;
        renderTranslationEditor();
        if (editor.ready) $('translation-name').focus();
      }
    }
  }
  function openTranslationEditor(id, paused = null) {
    if (!state.unlocked || state.translationEditor || state.editor) return;
    const item = state.items.find((entry) => entry.id === id);
    if (!item) return;
    $('translation-name').value = paused ? paused.value : item.chineseSimplifiedOverride || (missingTranslation(item) ? '' : item.chineseSimplified || '');
    const editor = {
      id, item: { ...item }, initial: paused ? paused.initial : $('translation-name').value,
      revision: null, ready: false, loading: false, saving: false, conflict: false, error: '', message: '',
    };
    state.translationEditor = editor;
    renderTranslationEditor();
    $('translation-dialog').showModal();
    loadTranslationEditor(editor, { preserveDraft: Boolean(paused) });
  }
  function closeTranslationEditor() {
    if (!state.translationEditor || state.translationEditor.saving) return;
    if (translationDirty() && !confirm('放弃本次译名修改？')) return;
    $('translation-dialog').close();
    state.translationEditor = null;
  }
  async function saveTranslation(restore = false) {
    const editor = state.translationEditor;
    if (!state.unlocked || !editor || !editor.ready || editor.loading || editor.saving || editor.conflict) return;
    if (restore) $('translation-name').value = '';
    const chineseSimplified = $('translation-name').value.trim();
    if ([...chineseSimplified].length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(chineseSimplified)) {
      editor.error = '译名最多 100 字，不能包含换行或控制字符。';
      renderTranslationEditor();
      return;
    }
    const session = state.session;
    editor.saving = true;
    editor.error = '';
    editor.message = '';
    state.writeEpoch += 1;
    renderTranslationEditor();
    try {
      const data = await request('/api/admin/translations/' + encodeURIComponent(editor.id), {
        method: 'POST', body: { revision: editor.revision, chineseSimplified },
      });
      if (session !== state.session || state.translationEditor !== editor) return;
      if (!Number.isSafeInteger(data.revision) || !data.item || data.item.id !== editor.id || typeof data.item.chineseSimplified !== 'string') throw new Error('译名保存响应异常，请重新载入后核对。');
      const item = state.items.find((entry) => entry.id === editor.id);
      if (item) {
        const previousStatus = item.status;
        Object.assign(item, data.item);
        item.status = previousStatus;
      }
      state.signature = JSON.stringify(state.items);
      $('translation-dialog').close();
      state.translationEditor = null;
      renderCharacters();
      toast(chineseSimplified ? '译名已保存，网页与机器人查询已更新。' : '已恢复自动译名，网页与机器人查询已更新。');
    } catch (error) {
      if (session !== state.session || state.translationEditor !== editor) return;
      if (authFailure(error)) return;
      if (error.status === 409) {
        editor.conflict = true;
        if (error.current?.item?.id === editor.id) editor.item = error.current.item;
        editor.error = '译名已被其他人修改，输入内容已保留。请重新载入最新译名，核对后再保存。';
      } else if (error.status === 400) editor.error = '译名未通过检查，请填写最多 100 字且不含换行或控制字符的文字。输入内容已保留。';
      else editor.error = error.message + ' 输入内容已保留，可重试或重新载入后核对。';
    } finally {
      if (session === state.session) {
        editor.saving = false;
        state.writeEpoch += 1;
        if (state.translationEditor === editor) renderTranslationEditor();
        else loadItems();
      }
    }
  }
  function configSnapshot(data) {
    if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.events) || typeof data.shopUrl !== 'string') throw new Error('配置格式异常。');
    return {
      revision: data.revision,
      updatedAt: data.updatedAt || null,
      shopUrl: data.shopUrl,
      events: data.events.map((event) => ({ id: event.id, name: event.name, startDate: event.startDate, endDate: event.endDate || '', booth: event.booth || '', confirmed: event.confirmed !== false })),
    };
  }
  function updateBotStatus(bot) {
    const enabled = Boolean(bot && bot.enabled);
    const configured = Boolean(bot && bot.configured);
    $('bot-status-text').textContent = !enabled ? '接入配置未启用' : configured ? '接入配置已启用' : '接入配置待配置';
    $('bot-status-dot').className = 'status-dot' + (enabled ? (configured ? ' enabled' : ' warning') : '');
  }
  async function loadSettings({ preserveDraft = false } = {}) {
    if (!state.unlocked || state.loadingSettings || state.saving) return;
    const session = state.session;
    state.loadingSettings = true;
    renderSettings();
    try {
      const data = await request('/api/admin/bot');
      if (session !== state.session) return;
      const snapshot = configSnapshot(data);
      updateBotStatus(data.bot);
      if (preserveDraft && state.draft && (dirty() || state.pausedEditor)) {
        if (snapshot.revision !== state.baseline.revision) {
          state.conflict = true;
          notice('服务器配置已有更新，你的未发布草稿已保留。重新载入会以服务器版本替换草稿。');
        } else notice('已重新登录，之前未发布的设置草稿已恢复。');
      } else {
        state.baseline = snapshot;
        state.draft = clone(snapshot);
        state.conflict = false;
      }
      state.settingsError = false;
      renderSettings();
    } catch (error) {
      if (session !== state.session) return;
      if (authFailure(error)) return;
      state.settingsError = true;
      notice(error.message + (state.draft ? ' 当前草稿已保留。' : ' 角色管理仍可使用。'));
      renderSettings();
    } finally {
      if (session === state.session) { state.loadingSettings = false; renderSettings(); }
    }
  }
  function todayInShanghai() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const get = (type) => parts.find((part) => part.type === type).value;
    return get('year') + '-' + get('month') + '-' + get('day');
  }
  function dateLabel(date) {
    const [year, month, day] = date.split('-');
    return year + '年' + Number(month) + '月' + Number(day) + '日';
  }
  function renderEvents() {
    const events = state.draft ? [...state.draft.events].sort((a, b) => a.startDate.localeCompare(b.startDate) || collator.compare(a.name, b.name)) : [];
    const today = todayInShanghai();
    const confirmed = events.filter((event) => event.confirmed).length;
    $('nav-event-count').textContent = state.draft ? events.length : '—';
    $('event-summary').textContent = state.draft ? '共 ' + events.length + ' 场计划 · ' + confirmed + ' 场已确认参加' : state.settingsError ? '配置暂时不可用' : '正在加载计划…';
    const fragment = document.createDocumentFragment();
    for (const event of events) {
      const row = node('li', 'event-row');
      const details = node('div', 'event-details');
      const line = node('div', 'event-name-line');
      const ended = (event.endDate || event.startDate) < today;
      const label = !event.confirmed ? '未确认' : ended ? '已结束' : event.startDate > today ? '未开始' : '进行中';
      line.append(node('h3', '', event.name), node('span', 'event-status' + (!event.confirmed ? ' unconfirmed' : ended ? ' past' : ''), label));
      const range = dateLabel(event.startDate) + (event.endDate && event.endDate !== event.startDate ? ' — ' + dateLabel(event.endDate) : '');
      details.append(line, node('p', '', range), node('p', '', '摊位号：' + (event.booth || '待公布')));
      const actions = node('div', 'event-actions');
      const edit = node('button', '', '编辑');
      edit.type = 'button';
      edit.disabled = state.saving || state.loadingSettings;
      edit.setAttribute('aria-label', '编辑' + event.name);
      edit.addEventListener('click', () => openEditor(event.id));
      const remove = node('button', 'delete-event', '删除');
      remove.type = 'button';
      remove.disabled = state.saving || state.loadingSettings;
      remove.setAttribute('aria-label', '删除' + event.name);
      remove.addEventListener('click', () => {
        if (state.saving || state.loadingSettings || !confirm('删除“' + event.name + '”？保存并发布后才会从机器人回复中移除。')) return;
        state.draft.events = state.draft.events.filter((entry) => entry.id !== event.id);
        renderEvents(); renderSavebar();
        toast('计划已从草稿移除，请保存并发布。');
      });
      actions.append(edit, remove);
      row.append(details, actions);
      fragment.append(row);
    }
    $('event-list').replaceChildren(fragment);
    $('events-empty').hidden = !state.draft || events.length !== 0;
    $('events-unavailable').hidden = Boolean(state.draft) || !state.settingsError;
    const addDisabled = !state.draft || state.saving || state.loadingSettings || events.length >= 200;
    $('add-event').disabled = addDisabled;
    $('add-first-event').disabled = addDisabled;
    $('add-event').title = events.length >= 200 ? '最多可保存 200 场计划' : '';
  }
  function validShop(value) {
    if (!value || value.length > 2048 || /\s/.test(value)) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
    } catch { return false; }
  }
  function shopTooLong(value) {
    try { return new TextEncoder().encode('URA守札社 淘宝店铺\n' + new URL(value).toString()).length > 1800; }
    catch { return false; }
  }
  function renderShop() {
    const value = state.draft ? state.draft.shopUrl : '';
    if ($('shop-url').value !== value) $('shop-url').value = value;
    $('shop-url').disabled = !state.draft || state.saving || state.loadingSettings;
    $('shop-preview-url').textContent = '这是我们的淘宝店铺！\n' + (value.trim() || '尚未填写店铺链接');
    const valid = validShop(value.trim());
    $('open-shop').setAttribute('aria-disabled', String(!valid));
    if (valid) $('open-shop').href = value.trim();
    else $('open-shop').removeAttribute('href');
  }
  function renderSavebar() {
    const changed = dirty();
    $('settings-savebar').hidden = !['events', 'shop'].includes(state.view);
    $('settings-savebar').classList.toggle('dirty', changed);
    $('settings-savebar').classList.toggle('conflict', state.conflict);
    $('settings-save-state').textContent = state.saving ? '正在发布…' : state.loadingSettings ? '正在载入配置…' : state.conflict ? '服务器已有更新 · 草稿已保留' : changed ? '有未发布的修改' : state.draft ? '当前配置已载入' : '配置暂时不可用';
    $('settings-save-detail').textContent = state.conflict ? '重新载入会替换当前草稿，请先确认需要保留的内容。' : changed ? '出摊计划与店铺设置会一起发布，下一次查询即生效。' : state.baseline && state.baseline.updatedAt ? '上次发布：' + new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(state.baseline.updatedAt)) + '（北京时间）' : '出摊计划与店铺设置会一起发布。';
    $('publish-settings').disabled = !state.draft || !changed || state.saving || state.loadingSettings || state.conflict;
    $('publish-settings').textContent = state.saving ? '正在发布…' : '保存并发布';
    $('reload-settings').disabled = state.saving || state.loadingSettings;
    document.querySelectorAll('.reload-settings').forEach((button) => { button.disabled = state.saving || state.loadingSettings; });
  }
  function renderSettings() { renderEvents(); renderShop(); renderSavebar(); }
  function newId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      return 'event_' + Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, '0')).join('');
    }
    return 'event_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14);
  }
  function editorValue() {
    return { name: $('event-name').value, startDate: $('event-start').value, endDate: $('event-end').value, booth: $('event-booth').value, confirmed: $('event-confirmed').checked };
  }
  function editorDirty() {
    return Boolean(state.editor ? state.editor.initial !== JSON.stringify(editorValue()) : state.pausedEditor && state.pausedEditor.initial !== JSON.stringify(state.pausedEditor.fields));
  }
  function openEditor(id = null) {
    if (!state.draft || state.saving || state.loadingSettings) return;
    if (!id && state.draft.events.length >= 200) { notice('最多可以保存 200 场出摊计划。'); return; }
    const event = id ? state.draft.events.find((entry) => entry.id === id) : { name: '', startDate: '', endDate: '', booth: '', confirmed: true };
    if (!event) return;
    $('event-dialog-title').textContent = id ? '编辑出摊计划' : '新增出摊计划';
    $('event-name').value = event.name;
    $('event-start').value = event.startDate;
    $('event-end').value = event.endDate || '';
    $('event-end').min = event.startDate || '';
    $('event-booth').value = event.booth || '';
    $('event-confirmed').checked = event.confirmed !== false;
    $('event-form-error').hidden = true;
    state.editor = { id, initial: JSON.stringify(editorValue()) };
    $('event-dialog').showModal();
    $('event-name').focus();
  }
  function closeEditor() {
    if (editorDirty() && !confirm('放弃本次活动编辑？已经加入列表的草稿不会受影响。')) return;
    $('event-dialog').close(); state.editor = null;
  }
  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0, 4) === '0000') return false;
    const date = new Date(value + 'T00:00:00Z');
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  function saveEditor(event) {
    event.preventDefault();
    if (!state.editor || !state.draft || state.saving) return;
    const form = editorValue();
    form.name = form.name.trim(); form.booth = form.booth.trim();
    let error = '';
    if (!form.name || form.name.length > 200 || /[\u0000-\u001f\u007f]/.test(form.name)) error = '请输入 1–200 字的活动名称，避免换行或控制字符。';
    else if (!validDate(form.startDate) || (form.endDate && !validDate(form.endDate))) error = '请填写有效的开始日期和结束日期。';
    else if (form.endDate && form.endDate < form.startDate) error = '结束日期不能早于开始日期。';
    else if (form.booth.length > 100 || /[\u0000-\u001f\u007f]/.test(form.booth)) error = '摊位号不能超过 100 字，避免换行或控制字符。';
    if (error) { $('event-form-error').textContent = error; $('event-form-error').hidden = false; return; }
    const id = state.editor.id || newId();
    const index = state.draft.events.findIndex((entry) => entry.id === id);
    const next = { id, ...form };
    if (index >= 0) state.draft.events[index] = next;
    else state.draft.events.push(next);
    state.editor = null;
    $('event-dialog').close();
    renderSettings();
    toast('计划已加入草稿，点击“保存并发布”后生效。');
  }
  async function publish() {
    if (!state.draft || !dirty() || state.saving || state.loadingSettings || state.conflict) return;
    const shopUrl = state.draft.shopUrl.trim();
    if (!validShop(shopUrl) || shopTooLong(shopUrl)) {
      setView('shop');
      $('shop-url-error').textContent = shopTooLong(shopUrl) ? '店铺链接过长，机器人完整回复不能超过 1800 字节，请使用更短的链接。' : '请填写完整 HTTPS 链接（最多 2048 字），地址中不能包含账号、密码或空白。';
      $('shop-url-error').hidden = false;
      $('shop-url').focus();
      return;
    }
    const session = state.session;
    const payload = { revision: state.baseline.revision, shopUrl, events: clone(state.draft.events) };
    state.saving = true;
    renderSettings();
    try {
      const data = await request('/api/admin/bot', { method: 'POST', body: payload });
      if (session !== state.session) return;
      state.baseline = configSnapshot(data);
      state.draft = clone(state.baseline);
      state.conflict = false;
      state.settingsError = false;
      updateBotStatus(data.bot);
      notice('');
      toast('已保存并发布，下一次机器人查询即生效。');
    } catch (error) {
      if (session !== state.session) return;
      if (authFailure(error)) return;
      state.conflict = error.status === 409;
      notice(error.message + (error.status === 409 ? '' : ' 未发布草稿已保留。'));
    } finally {
      if (session === state.session) { state.saving = false; renderSettings(); }
    }
  }
  function reloadSettings() {
    if (state.saving || state.loadingSettings) return;
    if (dirty() && !confirm('重新载入将放弃尚未发布的出摊计划和店铺修改，使用服务器最新版本。确定继续？')) return;
    notice('');
    loadSettings();
  }
  async function login(event) {
    event.preventDefault();
    if (state.loginBusy) return;
    const password = $('login-password').value;
    if (!password) return;
    state.loginBusy = true;
    $('login-submit').disabled = true;
    $('login-submit').textContent = '正在验证…';
    $('login-error').hidden = true;
    try {
      await request('/api/verify', { method: 'POST', body: {}, password });
      state.password = password;
      state.unlocked = true;
      state.session += 1;
      state.settingsError = false;
      $('login-password').value = '';
      $('login-screen').hidden = true;
      $('admin-screen').hidden = false;
      notice('');
      setView(state.view);
      renderCharacters(); renderSettings();
      const session = state.session;
      // 登录按钮只等待密码验证；资料读取不能阻塞退出后的下一次登录。
      loadItems();
      if (state.pausedTranslationEditor) {
        const paused = state.pausedTranslationEditor;
        state.pausedTranslationEditor = null;
        openTranslationEditor(paused.id, paused);
      }
      loadSettings({ preserveDraft: true }).then(() => {
        if (session !== state.session || !state.unlocked) return;
        if (state.pausedEditor && state.draft) {
          const saved = state.pausedEditor;
          openEditor(saved.id);
          if (state.editor) {
            state.pausedEditor = null;
            $('event-name').value = saved.fields.name;
            $('event-start').value = saved.fields.startDate;
            $('event-end').value = saved.fields.endDate;
            $('event-end').min = saved.fields.startDate;
            $('event-booth').value = saved.fields.booth;
            $('event-confirmed').checked = saved.fields.confirmed;
            state.editor.initial = saved.initial;
          }
        }
      });
    } catch (error) {
      $('login-error').textContent = error.status === 401 ? '密码不正确，请重新输入。' : error.message;
      $('login-error').hidden = false;
      $('login-password').focus();
    } finally {
      state.loginBusy = false;
      $('login-submit').disabled = false;
      $('login-submit').textContent = '登录';
    }
  }
  $('login-form').addEventListener('submit', login);
  document.querySelectorAll('.nav-item').forEach((button) => button.addEventListener('click', () => setView(button.dataset.view)));
  $('dismiss-notice').addEventListener('click', () => notice(''));
  $('role-filters').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-filter]');
    if (!button) return;
    state.filter = button.dataset.filter;
    $('role-filters').querySelectorAll('button').forEach((entry) => {
      entry.classList.toggle('selected', entry === button);
      entry.setAttribute('aria-pressed', String(entry === button));
    });
    renderCharacters();
  });
  $('character-search').addEventListener('input', (event) => { state.search = event.target.value; renderCharacters(); });
  $('missing-translations').addEventListener('change', (event) => { state.missingTranslations = event.target.checked; renderCharacters(); });
  $('retry-characters').addEventListener('click', () => loadItems());
  $('refresh-voting').addEventListener('click', () => loadVoting());
  $('voting-month').addEventListener('change', () => {
    state.votingMonth = $('voting-month').value === state.voting?.currentMonth ? '' : $('voting-month').value;
    state.votingError = '';
    loadVoting({ force: true });
  });
  $('generate-voting-binding').addEventListener('click', generateVotingBinding);
  $('translation-form').addEventListener('submit', (event) => { event.preventDefault(); saveTranslation(); });
  $('restore-translation').addEventListener('click', () => saveTranslation(true));
  $('close-translation-dialog').addEventListener('click', closeTranslationEditor);
  $('cancel-translation').addEventListener('click', closeTranslationEditor);
  $('translation-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeTranslationEditor(); });
  $('reload-translation').addEventListener('click', () => {
    if (state.translationEditor) loadTranslationEditor(state.translationEditor, { preserveDraft: true });
  });
  $('add-event').addEventListener('click', () => openEditor());
  $('add-first-event').addEventListener('click', () => openEditor());
  $('close-event-dialog').addEventListener('click', closeEditor);
  $('cancel-event').addEventListener('click', closeEditor);
  $('event-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeEditor(); });
  $('event-form').addEventListener('submit', saveEditor);
  $('event-start').addEventListener('input', () => { $('event-end').min = $('event-start').value; });
  $('shop-url').addEventListener('input', () => {
    if (!state.draft || state.saving || state.loadingSettings) return;
    state.draft.shopUrl = $('shop-url').value;
    $('shop-url-error').hidden = true;
    renderShop(); renderSavebar();
  });
  $('publish-settings').addEventListener('click', publish);
  $('reload-settings').addEventListener('click', reloadSettings);
  document.querySelectorAll('.reload-settings').forEach((button) => button.addEventListener('click', reloadSettings));
  $('logout').addEventListener('click', () => {
    if (state.saving || state.pending.size || state.translationEditor?.saving) { notice('正在保存修改，请稍候再退出。'); return; }
    if ((dirty() || editorDirty() || translationDirty()) && !confirm('有尚未保存的修改。退出将放弃这些草稿，确定退出？')) return;
    returnToLogin('', true);
  });
  window.addEventListener('beforeunload', (event) => {
    if (dirty() || editorDirty() || translationDirty() || state.pending.size || state.saving || state.translationEditor?.saving) {
      event.preventDefault(); event.returnValue = '';
    }
  });
  function refreshVisible() {
    if (!state.unlocked || document.visibilityState === 'hidden') return;
    loadItems();
    if (state.view === 'voting') loadVoting();
  }
  setInterval(refreshVisible, 5000);
  window.addEventListener('focus', refreshVisible);
  document.addEventListener('visibilitychange', refreshVisible);
})();
