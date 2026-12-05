import { randomUUID } from 'node:crypto';
import { sources } from './config.mjs';
import { AppError, chooseRoute, publicAnswer, readSource } from './models.mjs';
import { checkContract, writeAppeal } from './private-models.mjs';

const consentLifetime = 10 * 60 * 1000;
const contractRef = 'ФК-24017';
const topic = 'Запись на индивидуальную консультацию';
const condition = 'Индивидуальные консультации включены в договор';
const section = 'Индивидуальные консультации';
const scenarios = new Set(['normal', 'included', 'excluded', 'missing', 'timeout', 'offline']);
const blockedFindings = new Set(['timeout', 'offline', 'unavailable']);
const editions = {
  'ДП-1': {
    source: sources.included,
    finding: 'included',
    statement: 'В абонемент включены две индивидуальные консультации с тренером по 45 минут.',
    consultations: { count: 2, durationMinutes: 45 },
  },
  'ДП-2': {
    source: sources.excluded,
    finding: 'excluded',
    statement: 'Индивидуальные консультации с тренером не включены в абонемент и оплачиваются отдельно.',
  },
};

function event(role, action, detail, { handler, provider, documents } = {}) {
  return { role, action, detail, ...(handler && { handler }), ...(provider && { provider }), ...(documents && { documents }) };
}

function record(task, role, action, detail, options) {
  task.trace.push({ revision: task.revision, ...event(role, action, detail, options) });
  if (task.trace.length > 80) task.trace.shift();
}

function lastReference(message, prefix) {
  const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${prefix}[\\s\\-–‑−]?(\\d+)(?!\\d)`, 'giu');
  const last = [...message.matchAll(pattern)].at(-1);
  return last ? `${prefix}-${last[1]}` : undefined;
}

function selectDocuments(message, scenario, previous) {
  const requestedContract = lastReference(message, 'ФК') ?? previous?.contractRef ?? contractRef;
  const specifiedEdition = lastReference(message, 'ДП');
  const requestedEdition = specifiedEdition
    ?? (previous?.scenario === scenario ? previous.editionRef : undefined)
    ?? (scenario === 'excluded' ? 'ДП-2' : 'ДП-1');
  const knownContract = requestedContract === contractRef;
  const edition = knownContract && scenario !== 'missing' ? editions[requestedEdition] : undefined;
  const documents = [...(knownContract ? [sources.private] : []), ...(edition ? [edition.source] : [])];
  const resultScenario = ['included', 'excluded'].includes(scenario) ? (edition?.finding ?? scenario) : scenario;
  return { scenario: resultScenario, contractRef: requestedContract, editionRef: requestedEdition, documents };
}

function shortCommand(message) {
  const normalized = message.toLowerCase().replace(/[.,!?…]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(?:(?:а|что) )?по дополнению$/u.test(normalized)) return 'basis';
  if (/^(?:(?:тогда|пожалуйста) )?(?:составь(?:те)?|подготовь(?:те)?|напиши(?:те)?) (?:запрос|обращение)(?: пожалуйста)?$/u.test(normalized)) return 'draft';
  if (['нет', 'нет не надо', 'не надо'].includes(normalized)) return 'no';
  if (/^(?:нет )?(?:я )?(?:отказать(?:ся)?|отказываюсь(?: от обработки(?: документов)?)?|не разрешаю(?: обработку(?: документов)?)?|не соглас(?:ен|на)(?: на обработку(?: документов)?)?|не даю согласия(?: на обработку(?: документов)?)?)$/u.test(normalized)) return 'decline';
  return null;
}

function wantsDraft(message) {
  return /(?:подготов|состав|напиш|напис|сдела|оформ)\p{L}*\s+(?:(?:мне|для меня|пожалуйста)\s+)?(?:черновик|запрос|обращени|заявлен)/iu.test(message);
}

function explanation(outcome) {
  const text = {
    excluded: 'Условие не выполнено. Черновик записи не создан.',
    insufficient: 'Черновик записи не создан.',
    timeout: 'Закрытый обработчик не ответил. Поручение приостановлено.',
    offline: 'Сервер Qwen недоступен. Поручение приостановлено до локальной проверки.',
    unavailable: 'Выбран локальный маршрут. Здесь будет ответ Qwen после подключения',
  };
  return outcome.reason ? `${outcome.reason} ${text[outcome.finding]}` : text[outcome.finding];
}

async function openContractDocuments(scope, onRead) {
  const opened = await Promise.allSettled(scope.documents.map(readSource));
  const documents = opened.flatMap((result, index) => result.status === 'fulfilled'
    ? [{ source: scope.documents[index], text: result.value }]
    : []);
  const available = documents.map(({ source }) => source);
  if (available.length) onRead(available);
  return documents;
}

function missingContract(documents) {
  const basis = documents.map(({ source }) => source);
  const reason = basis.includes(sources.private)
    ? 'Для вывода не хватает действующего дополнения.'
    : 'Для вывода не хватает основного договора.';
  return { finding: 'insufficient', reason, basis };
}

function createContractStub() {
  let calls = 0;
  return {
    get calls() { return calls; },
    async check(scope, onRead) {
      calls += 1;
      if (scope.scenario === 'normal') return { finding: 'unavailable', basis: [] };
      if (scope.scenario === 'timeout') return { finding: 'timeout', basis: [] };
      if (scope.scenario === 'offline') return { finding: 'offline', basis: [] };

      const documents = await openContractDocuments(scope, onRead);
      if (documents.length !== 2) return missingContract(documents);

      const edition = editions[scope.editionRef];
      if (!documents[0].text.includes(scope.contractRef) || !documents[1].text.includes(edition.statement)) {
        return { finding: 'insufficient', reason: 'В комплекте не найдено основание для учебного вывода.', basis: documents.map(({ source }) => source) };
      }
      return {
        finding: edition.finding,
        reason: edition.statement,
        basis: [{ ...edition.source, section }],
        consultations: edition.consultations,
      };
    },
  };
}

function sampleDraft({ topic, contractRef, consultations }) {
  return `Тема: ${topic}\n\nЗдравствуйте!\n\nПо договору № ${contractRef} в мой абонемент включены индивидуальные консультации с тренером (${consultations.count}, по ${consultations.durationMinutes} минут). Прошу предложить даты и время для записи на одну из них.\n\nСпасибо!`;
}

function expireConsent(task) {
  if (task.consent?.expiresAt <= Date.now()) {
    delete task.consent;
    delete task.question;
    task.stage = 'consent_expired';
    task.pending = { step: 'contract_check', status: 'awaiting_revision' };
    record(task, 'contract', 'consent_expired', 'Запрос согласия истёк. Для продолжения уточните поручение.');
  }
}

function summarize(task) {
  if (!task) return null;
  expireConsent(task);
  return {
    topic: task.topic,
    condition: task.condition,
    revision: task.revision,
    stage: task.stage,
    intent: task.intent,
    scenario: task.scope.scenario,
    documents: task.scope.documents,
    conclusion: task.conclusion,
    pending: task.pending,
    draftIssue: task.draftIssue,
    consentId: task.consent?.id,
    draft: task.draft,
    trace: task.trace,
  };
}

function consentResponse(task) {
  return { type: 'consent', role: 'contract', route: 'private', consentId: task.consent.id, sources: task.scope.documents };
}

function decline(task) {
  const hadDraft = Boolean(task.draft);
  const hadCheck = task.trace.some(step => step.revision === task.revision && step.action === 'check');
  delete task.consent;
  delete task.question;
  delete task.draft;
  delete task.draftIssue;
  task.conclusion = null;
  task.stage = 'declined';
  task.pending = null;
  record(task, 'client', 'decline', 'Клиент отказался от обработки.');
  let message = 'Обработка отменена. Документы не переданы обработчику.';
  if (hadCheck) message = 'Дальнейшая обработка прекращена.';
  if (hadDraft) message += ' Черновик аннулирован.';
  return { type: 'declined', route: 'private', role: 'contract', message };
}

function continueTask(task, command, startDraft) {
  const answer = { type: 'answer', route: 'private', role: 'contract' };
  if (!task) {
    return { ...answer, role: 'router', message: 'Уточните, о каком договоре или дополнении идёт речь и какое обращение нужно подготовить.' };
  }

  record(task, 'client', 'reference', command === 'basis' ? 'Клиент сослался на выбранное дополнение.' : 'Клиент запросил черновик текущего поручения.');
  if (task.consent) {
    if (command === 'draft') task.intent = 'draft';
    return { ...consentResponse(task), message: 'Для продолжения подтвердите обработку уже выбранного комплекта.' };
  }
  if (task.stage === 'declined' || task.stage === 'consent_expired') {
    return { ...answer, message: 'Проверка остановлена. Чтобы вернуться к ней, уточните условия поручения и подтвердите новый запрос согласия.' };
  }
  if (task.conclusion.finding !== 'included') {
    return { ...answer, message: explanation(task.conclusion), sources: task.conclusion.basis };
  }

  const sources = task.conclusion.basis;
  if (command === 'basis') return { ...answer, message: task.conclusion.reason, sources };
  if (task.draftIssue) return { ...answer, role: 'appeal', message: task.draftIssue, sources };
  if (!task.draft) {
    task.intent = 'draft';
    return startDraft(task);
  }
  const message = task.stage === 'confirmed'
    ? 'Черновик уже подтверждён и сохранён в поручении.'
    : 'Черновик уже подготовлен по текущему выводу. Проверьте и подтвердите его.';
  return { ...answer, role: 'appeal', message, sources };
}

export function createWorkflow(config) {
  const specialist = createContractStub();
  const local = config.private ? { name: config.private.model, provider: 'Ollama' } : null;
  const models = {
    router: { name: config.router.model, provider: 'Ollama' },
    public: { name: config.public.model, provider: new URL(config.public.url).hostname === 'api.vsellm.ru' ? 'VseLLM' : 'Внешний API' },
    contract: local,
    appeal: local,
  };

  async function modelCall(session, role, request) {
    session.activity = { role, ...models[role] };
    try {
      return await request();
    } finally {
      session.activity = null;
    }
  }

  function modelTrace(role, documents) {
    return { handler: models[role].name, provider: models[role].provider, documents };
  }

  async function runSpecialist(session, task) {
    const onRead = documents => record(task, 'contract', 'read', 'Прочитаны согласованные локальные документы.', { documents });
    if (!local || task.scope.scenario !== 'normal') {
      record(task, 'contract', 'check', 'Запрошен результат закрытого обработчика.', { handler: 'local-stub' });
      return specialist.check(task.scope, onRead);
    }

    const documents = await openContractDocuments(task.scope, onRead);
    if (documents.length !== 2) return missingContract(documents);
    const basis = documents.map(({ source }) => source);
    record(task, 'contract', 'check', 'Согласованный комплект передан специалисту.', modelTrace('contract', basis));
    try {
      return await modelCall(session, 'contract', () => checkContract(config.private, {
        question: task.question, contractRef: task.scope.contractRef, documents,
      }));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.kind === 'invalid' || error.kind === 'empty') {
        return { finding: 'insufficient', reason: 'Qwen вернула ответ без проверяемого вывода.', basis };
      }
      return { finding: error.kind === 'timeout' ? 'timeout' : 'offline', basis: [] };
    }
  }

  async function handoffToAppeal(session, task) {
    const { reason, consultations, basis } = task.conclusion;
    const handoff = { topic: task.topic, contractRef: task.scope.contractRef, consultations };
    record(task, 'contract', 'handoff', `${reason} Условие выполнено, передан итог проверки.`, { documents: basis });
    let text;
    if (local && task.scope.scenario === 'normal') {
      task.stage = 'drafting';
      task.pending = { step: 'write_draft', status: 'drafting' };
      record(task, 'appeal', 'draft', 'Для черновика переданы только подтверждённые поля.', modelTrace('appeal'));
      try {
        text = await modelCall(session, 'appeal', () => writeAppeal(config.private, handoff));
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        task.stage = 'blocked';
        task.pending = { step: 'write_draft', status: 'blocked' };
        task.draftIssue = `${error.message.replace(/\.$/u, '')}. Подготовка черновика приостановлена.`;
        record(task, 'appeal', 'blocked', task.draftIssue);
        return { type: 'answer', role: 'appeal', route: 'private', message: task.draftIssue, sources: basis };
      }
    } else {
      text = sampleDraft(handoff);
      record(task, 'appeal', 'draft', 'Учебный черновик подготовлен по шаблону.', { handler: 'local-template' });
    }
    task.draft = { id: randomUUID(), text };
    task.stage = 'awaiting_confirmation';
    task.pending = { step: 'confirm_draft', status: 'awaiting_confirmation' };
    return { type: 'draft', role: 'appeal', route: 'private', message: 'Консультации включены. Проверьте черновик обращения.', sources: basis };
  }

  function stop(task, outcome) {
    const blocked = blockedFindings.has(outcome.finding);
    task.stage = blocked ? 'blocked' : 'closed';
    task.pending = blocked ? { step: 'contract_check', status: 'blocked' } : null;
    record(task, 'contract', blocked ? 'blocked' : 'closed', explanation(outcome), { documents: outcome.basis });
    return { type: 'answer', role: 'contract', route: 'private', message: explanation(outcome), sources: outcome.basis };
  }

  async function ask(session, input) {
    if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > 1000) {
      throw new AppError(400, 'Введите вопрос длиной до 1000 символов.');
    }
    const message = input.question.trim();
    const previous = session.task;
    const scenario = input.scenario ?? previous?.scope.scenario ?? 'normal';
    if (!scenarios.has(scenario) || (scenario !== 'normal' && !config.contractDemo)) {
      throw new AppError(400, 'Учебный сценарий недоступен.');
    }
    const command = shortCommand(message);
    if (previous) {
      expireConsent(previous);
      if (command === 'decline' || (command === 'no' && previous.consent)) return decline(previous);
    }
    if ((command === 'basis' || command === 'draft') && (!previous || scenario === previous.scope.scenario)) {
      return continueTask(previous, command, task => handoffToAppeal(session, task));
    }
    const route = previous ? 'private' : await modelCall(session, 'router', () => chooseRoute(config.router, message));
    if (route === 'public') {
      const answer = await modelCall(session, 'public', () => publicAnswer(config.public, message));
      return {
        type: 'answer', role: 'public', route, message: answer.content, source: answer.source,
        trace: [
          event('router', 'route', 'Выбран общий консультант.', modelTrace('router')),
          event('public', 'answer', 'Обработан открытый вопрос.', modelTrace('public', [answer.source])),
        ],
      };
    }

    const task = {
      topic, condition, revision: (previous?.revision ?? 0) + 1,
      intent: previous?.intent === 'draft' || command === 'draft' || wantsDraft(message) ? 'draft' : 'check',
      stage: 'awaiting_consent', scope: selectDocuments(message, scenario, previous?.scope), question: message,
      conclusion: null, pending: { step: 'contract_check', status: 'awaiting_consent' },
      trace: previous?.trace ?? [],
    };
    session.task = task;
    if (previous) {
      record(task, 'client', 'revision', 'Клиент уточнил условия. Прежний вывод и подтверждение аннулированы.');
      record(task, 'router', 'continuation', 'Сохранено закрытое поручение. Требуется новая проверка.');
    } else {
      record(task, 'router', 'route', 'Выбран специалист по договору.', modelTrace('router'));
    }
    record(task, 'contract', 'selection', 'Специалист определил комплект по реквизитам поручения.', { documents: task.scope.documents });
    if (!task.scope.documents.length) {
      task.conclusion = { finding: 'insufficient', reason: 'Договор с указанным номером отсутствует в учебном комплекте.', basis: [] };
      delete task.question;
      return stop(task, task.conclusion);
    }
    task.consent = { id: randomUUID(), expiresAt: Date.now() + consentLifetime };
    return consentResponse(task);
  }

  async function decide(session, { consentId, accepted } = {}) {
    if (typeof consentId !== 'string' || typeof accepted !== 'boolean') {
      throw new AppError(400, 'Укажите решение по запросу согласия.');
    }
    const task = session.task;
    if (!task?.consent || task.consent.id !== consentId || task.consent.expiresAt <= Date.now()) {
      throw new AppError(409, 'Запрос согласия уже закрыт или истёк. Уточните поручение.');
    }
    if (!accepted) return decline(task);
    delete task.consent;
    record(task, 'client', 'consent', 'Клиент разрешил обработку выбранных документов.');

    task.stage = 'checking';
    task.pending = { step: 'contract_check', status: 'checking' };
    const outcome = await runSpecialist(session, task);
    delete task.question;
    task.conclusion = outcome;
    if (outcome.finding !== 'included') return stop(task, outcome);
    if (task.intent === 'draft') return handoffToAppeal(session, task);
    task.stage = 'checked';
    task.pending = null;
    record(task, 'contract', 'finding', outcome.reason, { documents: outcome.basis });
    return { type: 'answer', role: 'contract', route: 'private', message: outcome.reason, sources: outcome.basis };
  }

  function confirm(session, { draftId } = {}) {
    const task = session.task;
    if (typeof draftId !== 'string' || task?.draft?.id !== draftId || task.stage !== 'awaiting_confirmation') {
      throw new AppError(409, 'Черновик уже подтверждён или устарел после уточнения.');
    }
    task.stage = 'confirmed';
    task.pending = null;
    record(task, 'client', 'confirmed', 'Клиент подтвердил черновик. Реальной отправки не было.');
    return { type: 'confirmed', role: 'appeal', route: 'private', message: 'Черновик подтверждён и сохранён в поручении. Отправка не выполнялась.' };
  }

  return { ask, decide, confirm, models, snapshot: session => summarize(session.task), get stubCalls() { return specialist.calls; } };
}
