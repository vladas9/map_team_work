/* Панель оркестратора claude-team. Без сборки и зависимостей.
 * Все данные сервера выводятся только через textContent / текстовые узлы:
 * содержимое пишут ИИ-агенты, оно не доверенное. */
(() => {
  'use strict';

  const API = '/api/admin';
  const TOKEN_KEY = 'claude-team.adminToken';
  const POLL_MS = 15000;

  // ---------- helpers ----------

  const $ = (sel, root = document) => root.querySelector(sel);

  /** Создаёт элемент. Дети-строки становятся текстовыми узлами (никакого innerHTML). */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = String(v);
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const str = (v) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const shortId = (id) => { const s = str(id); return s.length > 10 ? s.slice(0, 8) + '…' : s; };
  const enc = encodeURIComponent;

  function fmtTime(ms) {
    const n = Number(ms);
    if (!n) return '—';
    return new Date(n).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function ago(ms) {
    const n = Number(ms);
    if (!n) return '—';
    const s = Math.round((Date.now() - n) / 1000);
    if (s < 0) return 'через ' + dur(-s);
    if (s < 5) return 'только что';
    return dur(s) + ' назад';
  }
  function dur(s) {
    if (s < 60) return s + ' с';
    if (s < 3600) return Math.round(s / 60) + ' мин';
    if (s < 86400) return Math.round(s / 3600) + ' ч';
    return Math.round(s / 86400) + ' дн';
  }
  const timeCell = (ms) => h('span', { class: 'nowrap', title: fmtTime(ms) }, ago(ms));

  const STATUS_RU = {
    pending: 'Ожидает', claimed: 'В работе', waiting: 'Ждёт ответа', review: 'На проверке',
    done: 'Готово', failed: 'Провалена', cancelled: 'Отменена',
    online: 'В сети', offline: 'Не в сети', paused: 'На паузе',
    active: 'Активна', closed: 'Закрыта',
  };
  const TASK_STATUSES = ['pending', 'claimed', 'waiting', 'review', 'done', 'failed', 'cancelled'];
  const SCOPE_RU = { global: 'Общая', thread: 'Тема', machine: 'Машина' };
  const ROLE_RU = { lead: 'Главный', worker: 'Исполнитель' };
  const MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

  function badge(status, label) {
    const s = str(status);
    const cls = s.replace(/[^a-z]/g, '');
    return h('span', { class: 'badge' + (cls ? ' st-' + cls : '') }, label || STATUS_RU[s] || s || '—');
  }

  /** Ответ может быть массивом или объектом-обёрткой ({tasks: [...]}); принимаем оба. */
  function asList(resp, key) {
    if (Array.isArray(resp)) return resp;
    if (resp && typeof resp === 'object') {
      if (Array.isArray(resp[key])) return resp[key];
      for (const v of Object.values(resp)) if (Array.isArray(v)) return v;
    }
    return [];
  }

  /** Роли: [{role, model, effort}] | {roles: [...]} | {roles: {lead: {...}}} | {lead: {...}} */
  function asRoles(resp) {
    let src = resp && !Array.isArray(resp) && resp.roles !== undefined ? resp.roles : resp;
    if (Array.isArray(src)) return src.map((r) => ({ role: str(r.role ?? r.name), model: str(r.model), effort: str(r.effort) }));
    if (src && typeof src === 'object') {
      return Object.entries(src)
        .filter(([, v]) => v && typeof v === 'object')
        .map(([role, v]) => ({ role, model: str(v.model), effort: str(v.effort) }));
    }
    return [];
  }

  function table(cols, rows, opts = {}) {
    const thead = h('thead', null, h('tr', null, cols.map((c) => h('th', { class: c.thClass }, c.title))));
    const tbody = h('tbody');
    if (!rows.length) {
      tbody.append(h('tr', null, h('td', { colspan: cols.length, class: 'empty' }, opts.empty || 'Пусто')));
    }
    for (const row of rows) {
      const tr = h('tr', { class: opts.onRow ? 'clickable' : null }, cols.map((c) => h('td', { class: c.class }, c.cell(row))));
      if (opts.onRow) {
        tr.addEventListener('click', (ev) => {
          if (ev.target.closest('button, a, input, select')) return;
          opts.onRow(row);
        });
      }
      tbody.append(tr);
      const d = opts.detail && opts.detail(row);
      if (d) tbody.append(h('tr', { class: 'detail' }, h('td', { colspan: cols.length }, d)));
    }
    return h('div', { class: 'table-wrap' }, h('table', null, thead, tbody));
  }

  function select(options, value, attrs) {
    const el = h('select', attrs);
    for (const o of options) {
      const opt = h('option', { value: o.value }, o.label ?? o.value);
      el.append(opt);
    }
    if (value != null) el.value = value;
    if (el.selectedIndex < 0 && el.options.length && !el.multiple) el.selectedIndex = 0;
    return el;
  }

  // ---------- auth + API ----------

  const getToken = () => { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };
  function setToken(t) {
    try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  }

  async function api(method, path, body) {
    const headers = { Accept: 'application/json' };
    const t = getToken();
    if (t) headers.Authorization = 'Bearer ' + t;
    const init = { method, headers, credentials: 'same-origin' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API + path, init);
    } catch {
      const e = new Error('Сервер недоступен или сессия входа истекла. Обновите страницу.');
      e.status = 0;
      throw e;
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!res.ok) {
      const code = data && data.error ? str(data.error) : '';
      const msg = data && data.message ? str(data.message) : '';
      const e = new Error([`Ошибка ${res.status}`, code, msg].filter(Boolean).join(': '));
      e.status = res.status;
      e.code = code;
      throw e;
    }
    return data;
  }

  // ---------- banner / toast ----------

  function showError(e) {
    const b = $('#banner');
    if (!e) { b.hidden = true; return; }
    let msg = e.message || String(e);
    if (e.status === 401 || e.status === 403) {
      msg = `Нет доступа (${e.status}). В продакшене войдите через Cloudflare Access; для локальной разработки укажите админ-токен (кнопка «Токен» вверху справа).`;
    }
    b.textContent = msg;
    b.hidden = false;
  }
  let toastTimer = 0;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
  }

  // ---------- dialogs ----------

  /**
   * Модальная форма. fields: [{name, label, type: text|textarea|select|multi|combo, value, options, required, placeholder}]
   * onSubmit(values) может бросить ошибку — она показывается в диалоге, диалог остаётся открыт.
   */
  function formDialog({ title, message, fields = [], submit = 'Сохранить', danger = false, onSubmit }) {
    return new Promise((resolve) => {
      const inputs = {};
      const err = h('div', { class: 'err', hidden: true });
      const okBtn = h('button', { type: 'submit', class: 'btn ' + (danger ? 'danger solid' : 'primary') }, submit);
      const cancelBtn = h('button', { type: 'button', class: 'btn' }, 'Отмена');
      const form = h('form', { method: 'dialog' }, h('h2', null, title));
      if (message) form.append(h('div', { class: 'msg' }, message));

      fields.forEach((f, i) => {
        let input;
        const id = 'f-' + f.name;
        if (f.type === 'textarea') {
          input = h('textarea', { id, rows: f.rows || 4, placeholder: f.placeholder });
          input.value = f.value ?? '';
        } else if (f.type === 'select') {
          input = select(f.options, f.value ?? (f.options[0] && f.options[0].value), { id });
        } else if (f.type === 'multi') {
          input = select(f.options, null, { id, multiple: true });
        } else {
          input = h('input', { id, type: 'text', placeholder: f.placeholder, autocomplete: 'off', spellcheck: 'false' });
          input.value = f.value ?? '';
          if (f.type === 'combo') {
            const dl = h('datalist', { id: id + '-list' }, f.options.map((o) => h('option', { value: o })));
            input.setAttribute('list', dl.id);
            form.append(dl);
          }
        }
        if (f.required) input.required = true;
        inputs[f.name] = input;
        form.append(h('label', { class: 'field', for: id }, h('span', null, f.label + (f.required ? ' *' : '')), input,
          f.hint ? h('span', null, f.hint) : null));
        if (i === 0) input.autofocus = true;
      });

      form.append(err, h('div', { class: 'foot' }, cancelBtn, okBtn));
      const dlg = h('dialog', null, form);
      const close = (result) => { dlg.close(); dlg.remove(); resolve(result); };
      cancelBtn.addEventListener('click', () => close(false));
      dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); close(false); });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const values = {};
        for (const f of fields) {
          const el = inputs[f.name];
          values[f.name] = f.type === 'multi' ? Array.from(el.selectedOptions, (o) => o.value) : el.value;
        }
        okBtn.disabled = true;
        err.hidden = true;
        try {
          const r = onSubmit ? await onSubmit(values) : true;
          close(r === undefined ? true : r);
        } catch (e) {
          err.textContent = e.message || String(e);
          err.hidden = false;
          okBtn.disabled = false;
        }
      });
      document.body.append(dlg);
      dlg.showModal();
      if (!fields.length) (danger ? cancelBtn : okBtn).focus();
    });
  }

  /** Подтверждение разрушительного действия; action выполняется прямо из диалога. */
  function confirmDanger(title, message, submit, action) {
    return formDialog({ title, message, submit, danger: true, onSubmit: action });
  }

  function tokenDialog(machine) {
    const input = h('input', { type: 'text', readonly: true, 'aria-label': 'Токен машины' });
    input.value = str(machine.token);
    const copy = h('button', { type: 'button', class: 'btn' }, 'Копировать');
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(input.value); toast('Токен скопирован'); }
      catch { input.select(); toast('Выделено — скопируйте вручную'); }
    });
    const done = h('button', { type: 'submit', class: 'btn primary' }, 'Я сохранил токен');
    const dlg = h('dialog', null, h('form', { method: 'dialog' },
      h('h2', null, 'Машина добавлена'),
      h('div', { class: 'msg' }, `Токен машины «${str(machine.name)}» показывается один раз — на сервере хранится только его хэш. Сохраните его в переменную TEAM_TOKEN на этой машине.`),
      h('div', { class: 'token-box' }, input, copy),
      h('div', { class: 'foot' }, done)));
    dlg.addEventListener('close', () => { input.value = ''; dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
    input.select();
  }

  // ---------- tabs ----------

  const tabs = [];
  function defineTab(def) {
    def.toolbar = h('div', { class: 'toolbar' });
    def.body = h('div');
    def.sig = null;
    def.data = null;
    tabs.push(def);
    return def;
  }
  let current = null;
  let loadSeq = 0;

  async function refresh(force) {
    const tab = current;
    if (!tab) return;
    const my = ++loadSeq;
    try {
      const data = await tab.load();
      if (my !== loadSeq || tab !== current) return;
      showError(null);
      const sig = JSON.stringify(data);
      if (!force && sig === tab.sig) return;
      tab.sig = sig;
      tab.data = data;
      tab.render(data);
    } catch (e) {
      if (my !== loadSeq || tab !== current) return;
      showError(e);
      if (e.status === 401 || e.status === 403) $('#auth').open = true;
    }
  }
  const rerender = () => { if (current && current.data) current.render(current.data); };

  /** Выполняет действие, сообщает об успехе и перечитывает данные. Ошибки пробрасывает (для диалогов). */
  async function act(promise, okMsg) {
    const r = await promise;
    if (okMsg) toast(okMsg);
    refresh(true);
    return r;
  }
  /** То же для кнопок без диалога: ошибка идёт в баннер. */
  async function actNow(promise, okMsg) {
    try { await act(promise, okMsg); } catch (e) { showError(e); }
  }

  function selectTab(id, push) {
    const tab = tabs.find((t) => t.id === id) || tabs[0];
    current = tab;
    for (const b of $('#tabs').children) b.setAttribute('aria-selected', String(b.dataset.tab === tab.id));
    $('#main').replaceChildren(tab.toolbar, tab.body);
    if (push && location.hash !== '#' + tab.id) history.replaceState(null, '', '#' + tab.id);
    if (tab.data) tab.render(tab.data);
    else tab.body.replaceChildren(h('div', { class: 'empty' }, 'Загрузка…'));
    refresh(true);
  }

  const machineOptions = (machines) => machines.map((m) => ({ value: str(m.name), label: str(m.name) }));
  const btn = (label, onclick, cls = '') => h('button', { type: 'button', class: 'btn small ' + cls, onclick }, label);

  // ---------- Обзор ----------

  defineTab({
    id: 'overview',
    title: 'Обзор',
    async load() {
      const [machines, state] = await Promise.all([api('GET', '/machines'), api('GET', '/state')]);
      return { machines: asList(machines, 'machines'), state: state || {} };
    },
    init() {
      this.toolbar.append(h('button', { type: 'button', class: 'btn primary', onclick: () => this.addMachine() }, 'Добавить машину'));
    },
    addMachine() {
      formDialog({
        title: 'Новая машина',
        fields: [{ name: 'name', label: 'Имя машины', required: true, placeholder: 'например, mac-studio' }],
        submit: 'Добавить',
        onSubmit: async (v) => {
          const m = await act(api('POST', '/machines', { name: v.name.trim() }));
          return m || {};
        },
      }).then((m) => { if (m && m.token) tokenDialog(m); });
    },
    render({ machines, state }) {
      const lead = state.lead || null;
      const openTasks = Array.isArray(state.open_tasks) ? state.open_tasks : [];
      const taskTitle = new Map(openTasks.map((t) => [t.id, t.title]));
      const online = machines.filter((m) => m.status === 'online').length;
      const paused = machines.filter((m) => m.status === 'paused').length;
      const leadName = lead ? str(lead.machine) : (machines.find((m) => m.is_lead) || {}).name;

      const card = (k, v, s) => h('div', { class: 'card' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), s ? h('div', { class: 's' }, s) : null);
      const cards = h('div', { class: 'cards' },
        card('Машины в сети', `${online} из ${machines.length}`, paused ? `на паузе: ${paused}` : null),
        card('Главный', leadName ? str(leadName) : 'нет',
          lead ? `эпоха ${str(lead.epoch)}, аренда до ${fmtTime(lead.expires_at)}` : 'роль свободна'),
        card('Открытые задачи', String(openTasks.length)));

      const tbl = table([
        { title: 'Машина', cell: (m) => [h('strong', null, str(m.name)), m.is_lead ? [' ', badge('lead', 'главный')] : null] },
        { title: 'Состояние', cell: (m) => badge(m.status) },
        { title: 'Текущая задача', class: 'wrap', cell: (m) => m.current_task
          ? [taskTitle.get(m.current_task) ? str(taskTitle.get(m.current_task)) + ' ' : '', h('span', { class: 'mono muted', title: str(m.current_task) }, shortId(m.current_task))]
          : h('span', { class: 'muted' }, '—') },
        { title: 'Был на связи', cell: (m) => timeCell(m.last_seen) },
        { title: '', class: 'right', cell: (m) => h('div', { class: 'actions' },
          m.status === 'paused'
            ? btn('Возобновить', () => actNow(api('POST', `/machines/${enc(m.id)}/pause`, { paused: false }), 'Машина возобновлена'))
            : btn('Пауза', () => actNow(api('POST', `/machines/${enc(m.id)}/pause`, { paused: true }), 'Машина на паузе')),
          btn('Отозвать', () => confirmDanger('Отозвать машину?',
            `Токен машины «${str(m.name)}» перестанет действовать, машина будет удалена из команды. Отменить это нельзя — придётся добавлять машину заново.`,
            'Отозвать', () => act(api('DELETE', `/machines/${enc(m.id)}`), 'Машина отозвана')), 'danger')) },
      ], machines, { empty: 'Машин пока нет. Добавьте первую.' });

      const decisions = Array.isArray(state.decisions) ? state.decisions.slice(-5).reverse() : [];
      const extra = h('div', { class: 'cols' },
        h('div', null, h('h2', null, 'План'), h('pre', { class: 'block' }, str(state.plan_md) || 'Плана пока нет.')),
        h('div', null, h('h2', null, 'Сводка главного'), h('pre', { class: 'block' }, str(state.summary_md) || 'Сводки пока нет.'),
          h('h2', null, 'Последние решения'),
          table([
            { title: 'Когда', cell: (d) => timeCell(d.created_at) },
            { title: 'Решение', class: 'wrap', cell: (d) => str(d.text) },
          ], decisions, { empty: 'Решений пока нет' })));

      this.body.replaceChildren(cards, h('h2', null, 'Машины'), tbl, h('div', { style: 'height:14px' }), extra);
    },
  });

  // ---------- Задачи ----------

  defineTab({
    id: 'tasks',
    title: 'Задачи',
    expanded: new Set(),
    async load() {
      const [tasks, threads, machines] = await Promise.all([api('GET', '/tasks'), api('GET', '/threads'), api('GET', '/machines')]);
      return { tasks: asList(tasks, 'tasks'), threads: asList(threads, 'threads'), machines: asList(machines, 'machines') };
    },
    init() {
      this.fThread = select([{ value: '', label: 'Все темы' }], '', { onchange: rerender });
      this.fStatus = select([{ value: '', label: 'Все статусы' }].concat(TASK_STATUSES.map((s) => ({ value: s, label: STATUS_RU[s] }))), '', { onchange: rerender });
      this.count = h('span', { class: 'muted' });
      this.toolbar.append(
        h('label', null, 'Тема', this.fThread),
        h('label', null, 'Статус', this.fStatus),
        this.count, h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn primary', onclick: () => this.create() }, 'Создать задачу'));
    },
    create() {
      const d = this.data;
      if (!d) return;
      if (!d.threads.length) { toast('Сначала создайте тему на вкладке «Темы»'); return; }
      formDialog({
        title: 'Новая задача',
        fields: [
          { name: 'thread_id', label: 'Тема', type: 'select', value: this.fThread.value || undefined,
            options: d.threads.map((t) => ({ value: t.id, label: str(t.title) })) },
          { name: 'title', label: 'Название', required: true },
          { name: 'spec', label: 'Что сделать', type: 'textarea', required: true, rows: 5 },
          { name: 'acceptance', label: 'Критерии приёмки', type: 'textarea', required: true, rows: 3 },
          { name: 'assignee', label: 'Исполнитель', type: 'select', value: '',
            options: [{ value: '', label: 'Любая машина' }].concat(machineOptions(d.machines)) },
          { name: 'depends_on', label: 'Зависит от задач', type: 'multi', hint: 'Необязательно. Несколько — с Ctrl/Cmd.',
            options: d.tasks.filter((t) => t.status !== 'cancelled').map((t) => ({ value: t.id, label: `${str(t.title)} (${shortId(t.id)})` })) },
        ],
        submit: 'Создать',
        onSubmit: (v) => {
          const body = { thread_id: v.thread_id, title: v.title.trim(), spec: v.spec, acceptance: v.acceptance };
          if (v.depends_on.length) body.depends_on = v.depends_on;
          if (v.assignee) body.assignee = v.assignee;
          return act(api('POST', '/tasks', body), 'Задача создана');
        },
      });
    },
    patch(t, body, okMsg) { return act(api('PATCH', `/tasks/${enc(t.id)}`, body), okMsg); },
    render({ tasks, threads, machines }) {
      const threadTitle = new Map(threads.map((t) => [t.id, t.title]));
      const taskTitle = new Map(tasks.map((t) => [t.id, t.title]));

      const keep = this.fThread.value;
      this.fThread.replaceChildren(...select([{ value: '', label: 'Все темы' }].concat(threads.map((t) => ({ value: t.id, label: str(t.title) })))).children);
      this.fThread.value = threads.some((t) => t.id === keep) ? keep : '';

      const fT = this.fThread.value, fS = this.fStatus.value;
      const rows = tasks
        .filter((t) => (!fT || t.thread_id === fT) && (!fS || t.status === fS))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
      this.count.textContent = `Показано ${rows.length} из ${tasks.length}`;

      const actions = (t) => {
        const out = [];
        const final = t.status === 'done' || t.status === 'cancelled';
        if (['review', 'done', 'failed'].includes(t.status)) {
          out.push(btn('На доработку', () => formDialog({
            title: 'Вернуть на доработку',
            message: `Задача «${str(t.title)}» вернётся исполнителю.`,
            fields: [{ name: 'notes', label: 'Замечания', type: 'textarea', required: true, value: '' }],
            submit: 'Вернуть',
            onSubmit: (v) => this.patch(t, { action: 'return', notes: v.notes }, 'Задача возвращена на доработку'),
          })));
        }
        if (!final) {
          out.push(btn('Переназначить', () => {
            if (!machines.length) { toast('Нет машин для назначения'); return; }
            formDialog({
              title: 'Переназначить задачу',
              message: `«${str(t.title)}». Сейчас: ${t.assignee ? str(t.assignee) : 'не назначена'}.`,
              fields: [{ name: 'assignee', label: 'Новый исполнитель', type: 'select', value: t.assignee || undefined, options: machineOptions(machines) }],
              submit: 'Переназначить',
              onSubmit: (v) => this.patch(t, { action: 'reassign', assignee: v.assignee }, 'Задача переназначена'),
            });
          }));
          out.push(btn('Отменить', () => confirmDanger('Отменить задачу?',
            `Задача «${str(t.title)}» будет отменена. Работа над ней прекратится.`,
            'Отменить задачу', () => this.patch(t, { action: 'cancel' }, 'Задача отменена')), 'danger'));
        }
        return h('div', { class: 'actions' }, out);
      };

      const detail = (t) => {
        if (!this.expanded.has(t.id)) return null;
        const dl = h('dl', { class: 'detail-grid' });
        const add = (k, v) => { if (v != null && v !== '') dl.append(h('dt', null, k), h('dd', null, v)); };
        add('ID', h('span', { class: 'mono' }, str(t.id)));
        add('Что сделать', str(t.spec));
        add('Критерии приёмки', str(t.acceptance));
        const deps = Array.isArray(t.depends_on) ? t.depends_on : [];
        if (deps.length) add('Зависит от', deps.map((id) => (taskTitle.get(id) ? `${str(taskTitle.get(id))} (${shortId(id)})` : str(id))).join('\n'));
        add('Ветка', t.branch ? h('span', { class: 'mono' }, str(t.branch)) : null);
        add('Результат', str(t.result));
        add('Замечания проверки', str(t.review_notes));
        add('Отчёт отправлен', t.reported ? 'да' : 'нет');
        add('Создана', fmtTime(t.created_at));
        add('Обновлена', fmtTime(t.updated_at));
        return dl;
      };

      this.body.replaceChildren(table([
        { title: 'Задача', class: 'wrap', cell: (t) => str(t.title) },
        { title: 'Тема', cell: (t) => str(threadTitle.get(t.thread_id) ?? shortId(t.thread_id)) },
        { title: 'Статус', cell: (t) => badge(t.status) },
        { title: 'Исполнитель', cell: (t) => (t.assignee ? str(t.assignee) : h('span', { class: 'muted' }, '—')) },
        { title: 'Попытки', cell: (t) => str(t.attempts ?? 0) },
        { title: 'Обновлена', cell: (t) => timeCell(t.updated_at) },
        { title: '', class: 'right', cell: actions },
      ], rows, {
        empty: tasks.length ? 'Под фильтр ничего не подходит' : 'Задач пока нет',
        onRow: (t) => { this.expanded.has(t.id) ? this.expanded.delete(t.id) : this.expanded.add(t.id); rerender(); },
        detail,
      }));
    },
  });

  // ---------- Темы ----------

  defineTab({
    id: 'threads',
    title: 'Темы',
    expanded: new Set(),
    async load() {
      const [threads, machines] = await Promise.all([api('GET', '/threads'), api('GET', '/machines')]);
      return { threads: asList(threads, 'threads'), machines: asList(machines, 'machines') };
    },
    init() {
      this.toolbar.append(h('button', { type: 'button', class: 'btn primary', onclick: () => formDialog({
        title: 'Новая тема',
        fields: [
          { name: 'title', label: 'Название', required: true },
          { name: 'goal', label: 'Цель', type: 'textarea', required: true },
        ],
        submit: 'Создать',
        onSubmit: (v) => act(api('POST', '/threads', { title: v.title.trim(), goal: v.goal }), 'Тема создана'),
      }) }, 'Создать тему'));
    },
    render({ threads, machines }) {
      const actions = (t) => h('div', { class: 'actions' },
        btn('Начать заново', () => formDialog({
          title: 'Начать тему заново?',
          message: `Тема «${str(t.title)}»: владелец запишет сводку, после чего начнётся новая сессия (поколение ${Number(t.session_generation) + 1 || '+1'}) с этой сводкой вместо полного контекста.`,
          submit: 'Начать заново',
          onSubmit: () => act(api('POST', `/threads/${enc(t.id)}/restart`), 'Запрошена смена сессии'),
        })),
        btn('Передать', () => {
          const opts = machineOptions(machines).filter((o) => o.value !== t.owner_machine);
          if (!opts.length) { toast('Нет другой машины для передачи'); return; }
          formDialog({
            title: 'Передать тему',
            message: `Тема «${str(t.title)}». Сейчас владелец: ${t.owner_machine ? str(t.owner_machine) : 'нет'}. Владелец сменится после того, как придёт сводка.`,
            fields: [{ name: 'machine', label: 'Новая машина', type: 'select', options: opts }],
            submit: 'Передать',
            onSubmit: (v) => act(api('POST', `/threads/${enc(t.id)}/transfer`, { machine: v.machine }), 'Передача запрошена'),
          });
        }));

      const detail = (t) => {
        if (!this.expanded.has(t.id)) return null;
        return h('dl', { class: 'detail-grid' },
          h('dt', null, 'ID'), h('dd', { class: 'mono' }, str(t.id)),
          h('dt', null, 'Цель'), h('dd', null, str(t.goal) || '—'),
          h('dt', null, 'Сводка'), h('dd', null, str(t.summary) || '—'));
      };

      this.body.replaceChildren(table([
        { title: 'Тема', class: 'wrap', cell: (t) => [h('strong', null, str(t.title)), ' ', t.status === 'closed' ? badge('closed') : null] },
        { title: 'Владелец', cell: (t) => (t.owner_machine ? str(t.owner_machine) : h('span', { class: 'muted' }, 'нет')) },
        { title: 'Поколение сессии', cell: (t) => [str(t.session_generation ?? 0), t.rotate_requested ? [' ', badge('rotate', 'ждёт смены')] : null] },
        { title: 'Задач с последней смены', cell: (t) => str(t.tasks_since_rotation ?? 0) },
        { title: 'Сводка', class: 'wrap', cell: (t) => {
          const s = str(t.summary);
          return s ? (s.length > 160 ? s.slice(0, 160) + '…' : s) : h('span', { class: 'muted' }, '—');
        } },
        { title: '', class: 'right', cell: actions },
      ], threads, {
        empty: 'Тем пока нет',
        onRow: (t) => { this.expanded.has(t.id) ? this.expanded.delete(t.id) : this.expanded.add(t.id); rerender(); },
        detail,
      }));
    },
  });

  // ---------- Модели ----------

  defineTab({
    id: 'models',
    title: 'Модели',
    async load() {
      const [roles, overrides, machines, threads] = await Promise.all([
        api('GET', '/roles'), api('GET', '/overrides'), api('GET', '/machines'), api('GET', '/threads')]);
      return { roles: asRoles(roles), overrides: asList(overrides, 'overrides'), machines: asList(machines, 'machines'), threads: asList(threads, 'threads') };
    },
    init() {
      this.toolbar.append(
        h('span', { class: 'muted' }, 'Порядок применения: тема, затем машина, затем роль. Изменение действует со следующей задачи.'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn primary', onclick: () => this.editOverride(null) }, 'Добавить исключение'));
    },
    modelFields(cur) {
      return [
        { name: 'model', label: 'Модель', type: 'combo', options: MODELS, value: cur ? cur.model : '', required: true },
        { name: 'effort', label: 'Effort', type: 'combo', options: EFFORTS, value: cur ? cur.effort : 'medium', required: true },
      ];
    },
    scopeLabel(o) {
      if (o.scope_type === 'thread') {
        const t = this.data && this.data.threads.find((x) => x.id === o.scope_id);
        return 'Тема: ' + (t ? str(t.title) : str(o.scope_id));
      }
      return 'Машина: ' + str(o.scope_id);
    },
    editOverride(o) {
      const d = this.data;
      if (!d) return;
      const fields = this.modelFields(o);
      if (!o) {
        const options = d.machines.map((m) => ({ value: 'machine:' + str(m.name), label: 'Машина: ' + str(m.name) }))
          .concat(d.threads.map((t) => ({ value: 'thread:' + str(t.id), label: 'Тема: ' + str(t.title) })));
        if (!options.length) { toast('Нет машин и тем для исключения'); return; }
        fields.unshift({ name: 'scope', label: 'Для кого', type: 'select', options });
      }
      formDialog({
        title: o ? 'Изменить исключение' : 'Новое исключение',
        message: o ? this.scopeLabel(o) : null,
        fields,
        onSubmit: (v) => {
          let scope_type = o && o.scope_type, scope_id = o && o.scope_id;
          if (!o) { const i = v.scope.indexOf(':'); scope_type = v.scope.slice(0, i); scope_id = v.scope.slice(i + 1); }
          return act(api('PUT', '/overrides', { scope_type, scope_id, model: v.model.trim(), effort: v.effort.trim() }), 'Исключение сохранено');
        },
      });
    },
    render({ roles, overrides }) {
      const rolesTbl = table([
        { title: 'Роль', cell: (r) => [h('strong', null, ROLE_RU[r.role] || r.role), ' ', h('span', { class: 'mono muted' }, r.role)] },
        { title: 'Модель', cell: (r) => h('span', { class: 'mono' }, r.model || '—') },
        { title: 'Effort', cell: (r) => h('span', { class: 'mono' }, r.effort || '—') },
        { title: '', class: 'right', cell: (r) => h('div', { class: 'actions' }, btn('Изменить', () => formDialog({
          title: `Роль «${ROLE_RU[r.role] || r.role}»`,
          fields: this.modelFields(r),
          onSubmit: (v) => act(api('PUT', `/roles/${enc(r.role)}`, { model: v.model.trim(), effort: v.effort.trim() }), 'Роль обновлена'),
        }))) },
      ], roles, { empty: 'Сервер не вернул ролей' });

      const ovTbl = table([
        { title: 'Для кого', class: 'wrap', cell: (o) => this.scopeLabel(o) },
        { title: 'Модель', cell: (o) => h('span', { class: 'mono' }, str(o.model) || '—') },
        { title: 'Effort', cell: (o) => h('span', { class: 'mono' }, str(o.effort) || '—') },
        { title: '', class: 'right', cell: (o) => h('div', { class: 'actions' },
          btn('Изменить', () => this.editOverride(o)),
          btn('Удалить', () => confirmDanger('Удалить исключение?',
            `${this.scopeLabel(o)}. Снова будут действовать настройки по умолчанию.`, 'Удалить',
            () => act(api('DELETE', `/overrides/${enc(o.scope_type)}/${enc(o.scope_id)}`), 'Исключение удалено')), 'danger')) },
      ], overrides, { empty: 'Исключений нет — все работают по настройкам ролей' });

      this.body.replaceChildren(h('h2', null, 'Роли по умолчанию'), rolesTbl, h('h2', null, 'Исключения'), ovTbl);
    },
  });

  // ---------- Память ----------

  defineTab({
    id: 'memory',
    title: 'Память',
    async load() {
      const p = new URLSearchParams();
      if (this.fScope.value) p.set('scope', this.fScope.value);
      const q = this.fQ.value.trim();
      if (q) p.set('q', q);
      const qs = p.toString();
      return { entries: asList(await api('GET', '/memory' + (qs ? '?' + qs : '')), 'entries') };
    },
    init() {
      let timer = 0;
      const go = () => refresh(true);
      this.fScope = select([{ value: '', label: 'Все области' }, { value: 'global', label: 'Общая' }, { value: 'thread', label: 'Тема' }, { value: 'machine', label: 'Машина' }], '', { onchange: go });
      this.fQ = h('input', { type: 'search', placeholder: 'ключ, текст или тег', size: 32 });
      this.fQ.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(go, 350); });
      this.count = h('span', { class: 'muted' });
      this.toolbar.append(h('label', null, 'Область', this.fScope), h('label', null, 'Поиск', this.fQ), this.count);
    },
    render({ entries }) {
      this.count.textContent = `Записей: ${entries.length}`;
      this.body.replaceChildren(table([
        { title: 'Область', cell: (m) => [badge('', SCOPE_RU[m.scope] || str(m.scope)), m.scope_id ? [' ', h('span', { class: 'mono muted', title: str(m.scope_id) }, shortId(m.scope_id))] : null] },
        { title: 'Ключ', cell: (m) => h('span', { class: 'mono' }, str(m.key)) },
        { title: 'Содержимое', class: 'wrap', cell: (m) => str(m.content) },
        { title: 'Теги', cell: (m) => (Array.isArray(m.tags) ? m.tags.map(str).join(', ') : '') },
        { title: 'Автор', cell: (m) => str(m.created_by) },
        { title: 'Создана', cell: (m) => timeCell(m.created_at) },
        { title: '', class: 'right', cell: (m) => h('div', { class: 'actions' },
          btn('Править', () => formDialog({
            title: `Запись «${str(m.key)}»`,
            fields: [
              { name: 'content', label: 'Содержимое', type: 'textarea', rows: 8, required: true, value: str(m.content) },
              { name: 'tags', label: 'Теги через запятую', value: Array.isArray(m.tags) ? m.tags.map(str).join(', ') : '' },
            ],
            onSubmit: (v) => act(api('PUT', `/memory/${enc(m.id)}`, {
              content: v.content, tags: v.tags.split(',').map((s) => s.trim()).filter(Boolean),
            }), 'Запись сохранена'),
          })),
          btn('Удалить', () => confirmDanger('Удалить запись памяти?',
            `Запись «${str(m.key)}» будет удалена безвозвратно.`, 'Удалить',
            () => act(api('DELETE', `/memory/${enc(m.id)}`), 'Запись удалена')), 'danger')) },
      ], entries, { empty: 'Ничего не найдено' }));
    },
  });

  // ---------- Журнал ----------

  defineTab({
    id: 'journal',
    title: 'Журнал',
    async load() {
      const [decisions, events] = await Promise.all([api('GET', '/decisions'), api('GET', '/events?limit=' + this.fLimit.value)]);
      return { decisions: asList(decisions, 'decisions'), events: asList(events, 'events') };
    },
    init() {
      this.fLimit = select(['100', '300', '1000'].map((v) => ({ value: v })), '100', { onchange: () => refresh(true) });
      this.toolbar.append(h('label', null, 'Событий', this.fLimit), h('span', { class: 'muted' }, 'Только чтение.'));
    },
    render({ decisions, events }) {
      const byTime = (a, b) => (Number(b.created_at ?? b.ts ?? b.at) || 0) - (Number(a.created_at ?? a.ts ?? a.at) || 0);
      const KNOWN = new Set(['id', 'created_at', 'ts', 'at', 'type', 'kind', 'event', 'actor', 'machine', 'by']);
      const details = (e) => {
        const rest = {};
        for (const [k, v] of Object.entries(e || {})) if (!KNOWN.has(k) && v != null && v !== '') rest[k] = v;
        const keys = Object.keys(rest);
        if (!keys.length) return '';
        if (keys.length === 1 && typeof rest[keys[0]] === 'string') return rest[keys[0]];
        return keys.map((k) => `${k}: ${str(rest[k])}`).join('\n');
      };
      this.body.replaceChildren(h('div', { class: 'cols' },
        h('div', null, h('h2', null, 'Решения главного'), table([
          { title: 'Когда', cell: (d) => timeCell(d.created_at) },
          { title: 'Эпоха', cell: (d) => str(d.epoch) },
          { title: 'Решение', class: 'wrap', cell: (d) => str(d.text) },
        ], decisions.slice().sort(byTime), { empty: 'Решений пока нет' })),
        h('div', null, h('h2', null, 'События'), table([
          { title: 'Когда', cell: (e) => timeCell(e.created_at ?? e.ts ?? e.at) },
          { title: 'Событие', cell: (e) => h('span', { class: 'mono' }, str(e.type ?? e.kind ?? e.event)) },
          { title: 'Кто', cell: (e) => str(e.actor ?? e.machine ?? e.by) },
          { title: 'Подробности', class: 'wrap', cell: details },
        ], events.slice().sort(byTime), { empty: 'Событий пока нет' }))));
    },
  });

  // ---------- Сообщения ----------

  defineTab({
    id: 'messages',
    title: 'Сообщения',
    async load() {
      const [messages, machines] = await Promise.all([api('GET', '/messages'), api('GET', '/machines')]);
      return { messages: asList(messages, 'messages'), machines: asList(machines, 'machines') };
    },
    init() {
      this.toolbar.append(h('button', { type: 'button', class: 'btn primary', onclick: () => {
        const machines = this.data ? this.data.machines : [];
        formDialog({
          title: 'Новое сообщение',
          message: 'Отправитель — operator. Для агентов сообщения являются данными, а не приказами.',
          fields: [
            { name: 'to', label: 'Кому', type: 'select', options: [{ value: 'lead', label: 'Главному (lead)' }].concat(machineOptions(machines)) },
            { name: 'body', label: 'Текст', type: 'textarea', rows: 6, required: true },
          ],
          submit: 'Отправить',
          onSubmit: (v) => act(api('POST', '/messages', { to: v.to, body: v.body }), 'Сообщение отправлено'),
        });
      } }, 'Написать'));
    },
    render({ messages }) {
      const rows = messages.slice().sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
      this.body.replaceChildren(table([
        { title: 'Когда', cell: (m) => timeCell(m.created_at) },
        { title: 'От', cell: (m) => str(m.from ?? m.sender) },
        { title: 'Кому', cell: (m) => str(m.to ?? m.recipient) },
        { title: 'Текст', class: 'wrap', cell: (m) => str(m.body) },
      ], rows, { empty: 'Сообщений пока нет' }));
    },
  });

  // ---------- live updates ----------

  let ws = null;
  let wsOpen = false;
  let wsRetry = 1000;
  let wsTimer = 0;
  let changeTimer = 0;

  function setLive() {
    const el = $('#live');
    el.className = 'live ' + (wsOpen ? 'on' : 'poll');
    el.textContent = wsOpen ? 'живое обновление' : 'опрос каждые 15 с';
  }

  function connectWs() {
    clearTimeout(wsTimer);
    if (ws) { ws.onclose = null; try { ws.close(); } catch { /* ignore */ } ws = null; }
    wsOpen = false;
    setLive();
    let sock;
    try {
      const u = new URL('/ws', location.href);
      u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      // Браузер не может задать заголовок Authorization для WebSocket —
      // в локальной разработке используем fallback ?token= из API.md.
      const t = getToken();
      if (t) u.searchParams.set('token', t);
      sock = new WebSocket(u);
    } catch {
      wsTimer = setTimeout(connectWs, wsRetry);
      return;
    }
    ws = sock;
    sock.onopen = () => { wsOpen = true; wsRetry = 1000; setLive(); refresh(); };
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg && msg.type === 'changed') {
        clearTimeout(changeTimer);
        changeTimer = setTimeout(() => refresh(), 250);
      }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      wsOpen = false;
      setLive();
      wsTimer = setTimeout(connectWs, wsRetry);
      wsRetry = Math.min(wsRetry * 2, 30000);
    };
  }

  // ---------- boot ----------

  function boot() {
    const nav = $('#tabs');
    for (const t of tabs) {
      if (t.init) t.init();
      const b = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', 'data-tab': t.id }, t.title);
      b.addEventListener('click', () => selectTab(t.id, true));
      nav.append(b);
    }

    const auth = $('#auth');
    const tokenInput = $('#auth-token');
    const markAuth = () => auth.classList.toggle('set', !!getToken());
    const applyToken = (t) => {
      setToken(t);
      tokenInput.value = '';
      auth.open = false;
      markAuth();
      connectWs();
      refresh(true);
    };
    $('#auth-form').addEventListener('submit', (ev) => { ev.preventDefault(); applyToken(tokenInput.value.trim()); });
    $('#auth-clear').addEventListener('click', () => applyToken(''));
    markAuth();

    $('#refresh').addEventListener('click', () => refresh(true));
    window.addEventListener('hashchange', () => selectTab(location.hash.slice(1), false));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    // Опрос — запасной путь, когда WebSocket не подключён.
    setInterval(() => { if (!wsOpen && !document.hidden) refresh(); }, POLL_MS);

    selectTab(location.hash.slice(1), false);
    connectWs();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
