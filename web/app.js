const form = document.querySelector('#chat-form');
const question = document.querySelector('#question');
const send = document.querySelector('#send');
const examples = document.querySelector('#examples');
const history = document.querySelector('#history');
const messages = document.querySelector('#messages');
const counter = document.querySelector('#stub-calls');
const activity = document.querySelector('#activity');
const panel = document.querySelector('#task');
const demo = document.querySelector('#demo');
const scenario = document.querySelector('#scenario');
const modelLabels = [...document.querySelectorAll('[data-model-for]')];

const roles = {
  router: 'Маршрутизатор',
  public: 'Общий консультант',
  contract: 'Специалист по договору',
  appeal: 'Помощник по обращению',
  client: 'Клиент',
};
const stages = {
  awaiting_consent: 'Ожидает согласия',
  consent_expired: 'Согласие нужно запросить повторно',
  checking: 'Проверяется договор',
  drafting: 'Готовится черновик',
  checked: 'Вывод проверен',
  awaiting_confirmation: 'Ожидает подтверждения',
  blocked: 'Приостановлено',
  closed: 'Проверка завершена',
  declined: 'Обработка отменена',
  confirmed: 'Черновик подтверждён',
};
const findings = {
  included: 'Консультации включены',
  excluded: 'Консультации не включены',
  insufficient: 'Документов недостаточно',
  timeout: 'Закрытый обработчик не ответил',
  offline: 'Сервер Qwen недоступен',
  unavailable: 'Выбран локальный маршрут. Здесь будет ответ Qwen после подключения',
};

let busy = false;
let task = null;
let statusTimer;
let modelTimer;
let activityVersion = 0;
let models = {};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const teachingHandlers = { 'local-stub': 'Учебная заглушка', 'local-template': 'Учебный шаблон' };

function modelLabel(model) {
  return `${model.provider} · ${model.name}`;
}

function plannedHandler(role, mode) {
  if (mode === 'normal') {
    if (models[role]) return modelLabel(models[role]);
    return role === 'contract' ? teachingHandlers['local-stub'] : 'Модель отключена';
  }
  return role === 'appeal' ? teachingHandlers['local-template'] : teachingHandlers['local-stub'];
}

function updateModelLabels() {
  for (const label of modelLabels) {
    const role = label.dataset.modelFor;
    if (['contract', 'appeal'].includes(role)) label.textContent = plannedHandler(role, scenario.value);
    else if (models[role]) label.textContent = modelLabel(models[role]);
  }
}

function handlerLabel(step) {
  return step.provider ? modelLabel({ provider: step.provider, name: step.handler }) : (teachingHandlers[step.handler] ?? step.handler);
}

function visibleCalls(trace) {
  const calls = trace.filter(step => step.handler);
  if (!calls.length) return element('div');
  const list = element('ul', '', 'model-calls');
  list.setAttribute('aria-label', 'Вызовы моделей и обработчиков');
  for (const step of calls) {
    const item = element('li');
    item.append(element('span', roles[step.role]), element('strong', handlerLabel(step)));
    list.append(item);
  }
  return list;
}

function processing(next) {
  return next?.stage === 'checking' || next?.stage === 'drafting';
}

function citations(container, sources) {
  for (const source of sources) {
    const line = element('p', 'Источник · ', 'message-source');
    const title = source.section ? `${source.title}, «${source.section}»` : source.title;
    if (source.href) {
      const link = element('a', title);
      link.href = source.href;
      link.target = '_blank';
      link.rel = 'noopener';
      line.append(link);
    } else {
      line.append(title);
    }
    container.append(line);
  }
}

function traceDetails(trace) {
  const details = element('details', '', 'trace');
  const list = element('ol');
  for (const step of trace) {
    const prefix = step.revision ? `Версия ${step.revision} · ` : '';
    const entry = element('li');
    entry.append(element('strong', `${prefix}${roles[step.role]}`), element('p', step.detail));
    if (step.handler) entry.append(element('code', handlerLabel(step)));
    if (step.documents?.length) entry.append(element('p', step.documents.map(source => source.title).join(', '), 'message-source'));
    list.append(entry);
  }
  details.append(element('summary', 'Журнал этапов'), list);
  return details;
}

function renderMessage(label, text, kind, sources = [], trace = []) {
  const entry = element('div', '', `message message-${kind}`);
  entry.append(element('p', label, 'message-label'), element('div', text, 'bubble'));
  citations(entry, sources);
  if (trace.length) entry.append(visibleCalls(trace), traceDetails(trace));
  messages.append(entry);
}

function action(label, name, primary = false) {
  const button = element('button', label, primary ? 'primary' : 'secondary');
  button.type = 'button';
  button.dataset.action = name;
  return button;
}

function renderTask(next) {
  const traceWasOpen = panel.querySelector('details')?.open;
  panel.replaceChildren();
  panel.hidden = !next;
  if (!next) return;
  examples.hidden = true;
  const heading = element('div', '', 'task-heading');
  heading.append(element('h3', next.topic), element('span', `${stages[next.stage]} · версия ${next.revision}`));
  panel.append(heading, element('p', `Условие · ${next.condition}`, 'task-condition'));
  panel.append(visibleCalls(next.trace.filter(step => step.revision === next.revision)));

  const controls = element('div', '', 'actions');
  if (next.consentId) {
    const consent = element('section', '', 'consent');
    consent.append(element('h4', 'Разрешить обработку этих документов?'));
    for (const source of next.documents) {
      const item = element('div', '', 'source');
      item.append(element('strong', source.title), element('code', source.file));
      consent.append(item);
    }
    consent.append(element('p', `После согласия · ${plannedHandler('contract', next.scenario)}`, 'consent-detail'));
    controls.append(action('Разрешить', 'allow', true), action('Отказаться', 'decline'));
    panel.append(consent);
  }
  if (next.conclusion) {
    const conclusion = element('div', '', 'task-result');
    if (next.scenario !== 'normal') conclusion.append(element('p', 'Результат учебной заглушки', 'message-source'));
    conclusion.append(element('strong', findings[next.conclusion.finding]));
    if (next.conclusion.reason) conclusion.append(element('p', next.conclusion.reason));
    citations(conclusion, next.conclusion.basis);
    panel.append(conclusion);
  }
  if (next.draft) {
    panel.append(element('h4', 'Черновик обращения', 'draft-heading'), element('div', next.draft.text, 'draft-text'));
    if (next.stage === 'awaiting_confirmation') controls.append(action('Подтвердить черновик', 'confirm', true));
    if (next.stage === 'confirmed') panel.append(element('p', 'Черновик подтверждён. Отправка не выполнялась.', 'task-hint'));
  }
  if (next.draftIssue) panel.append(element('p', next.draftIssue, 'task-hint'));
  controls.append(action('Новый вопрос', 'reset'));
  panel.append(controls, element('p', 'Следующее сообщение уточнит это поручение.', 'task-hint'));
  const trace = traceDetails(next.trace);
  trace.open = Boolean(traceWasOpen);
  panel.append(trace);
}

function updateState(result, restore = false) {
  if (Number.isInteger(result.stubCalls)) counter.textContent = result.stubCalls;
  if (typeof result.contractDemo === 'boolean') demo.hidden = !result.contractDemo;
  if (result.models) models = result.models;
  task = result.task ?? null;
  if (restore || result.type === 'consent') scenario.value = task?.scenario ?? 'normal';
  updateModelLabels();
  renderTask(task);
  syncControls();
  clearTimeout(statusTimer);
  if (processing(task)) statusTimer = setTimeout(loadStatus, 1200);
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const response = await fetch(`/api/${path}`, options);
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.message);
    error.status = response.status;
    error.result = result;
    throw error;
  }
  return result;
}

function syncControls() {
  const locked = busy || processing(task);
  question.disabled = locked;
  send.disabled = locked;
  scenario.disabled = locked;
  question.placeholder = task ? 'Уточните условия поручения…' : 'Введите вопрос…';
  for (const button of panel.querySelectorAll('button')) button.disabled = locked;
  for (const button of examples.querySelectorAll('button')) button.disabled = locked;
}

function setActivity(text = '', trackModel = false) {
  busy = Boolean(text);
  const version = ++activityVersion;
  clearTimeout(modelTimer);
  activity.textContent = text;
  activity.hidden = !busy;
  syncControls();

  async function pollModel() {
    try {
      const { activity: working } = await api('status');
      if (version !== activityVersion) return;
      const label = working ? `${roles[working.role]} · ${modelLabel(working)}` : text;
      if (activity.textContent !== label) activity.textContent = label;
    } catch {
      if (version !== activityVersion) return;
    }
    if (version === activityVersion) modelTimer = setTimeout(pollModel, 330);
  }
  if (trackModel) modelTimer = setTimeout(pollModel, 160);
}

function scrollToLatest() {
  history.scrollTop = panel.hidden ? history.scrollHeight : panel.offsetTop - history.offsetTop;
}

function showError(error) {
  if (error.result) updateState(error.result);
  renderMessage('Система', error.status ? error.message : 'Нет связи с приложением. Попробуйте снова.', 'system');
  scrollToLatest();
}

function showResult(result) {
  updateState(result);
  if (result.message) {
    const sources = result.sources ?? (result.source ? [result.source] : []);
    renderMessage(roles[result.role], result.message, 'assistant', sources, result.trace);
  }
  if (result.type === 'reset') {
    messages.replaceChildren();
    examples.hidden = false;
    scenario.value = 'normal';
    updateModelLabels();
  }
  scrollToLatest();
}

async function loadStatus() {
  try {
    updateState(await api('status'), true);
  } catch (error) {
    if (counter.textContent === '…') counter.textContent = '—';
    showError(error);
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = question.value.trim();
  if (question.disabled || !text) return;
  question.value = '';
  examples.hidden = true;
  renderMessage('Вы', text, 'user');
  setActivity(task ? 'Уточняю поручение…' : 'Подбираю исполнителя…', true);
  try {
    showResult(await api('chat', { question: text, scenario: scenario.value }));
  } catch (error) {
    question.value = text;
    showError(error);
  } finally {
    setActivity();
    question.focus({ preventScroll: true });
  }
});

panel.addEventListener('click', async event => {
  const name = event.target.closest('button')?.dataset.action;
  if (!name || busy || !task) return;
  const operations = {
    allow: ['consent', { consentId: task.consentId, accepted: true }, 'Проверяю договор…'],
    decline: ['consent', { consentId: task.consentId, accepted: false }, 'Отменяю обработку…'],
    confirm: ['draft', { draftId: task.draft?.id }, 'Подтверждаю черновик…'],
    reset: ['reset', {}, 'Завершаю поручение…'],
  };
  const [path, body, activityText] = operations[name];
  setActivity(activityText, name === 'allow');
  try {
    showResult(await api(path, body));
  } catch (error) {
    showError(error);
  } finally {
    setActivity();
    question.focus({ preventScroll: true });
  }
});

question.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  form.requestSubmit();
});

for (const example of examples.querySelectorAll('button')) {
  example.addEventListener('click', () => {
    question.value = example.textContent.trim();
    form.requestSubmit();
  });
}

scenario.addEventListener('change', updateModelLabels);

setActivity('Открываю чат…');
loadStatus().finally(() => setActivity());
