import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { readConfig } from '../config.mjs';
import { createApp } from '../server.mjs';

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, routeReply, { publicToken = 'test-token', demo = true, privateReply } = {}) {
  const requests = [];
  const provider = await listen(createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: request.url, body, authorization: request.headers.authorization });
    const content = request.url === '/router' ? routeReply
      : request.url === '/qwen' ? await privateReply(body)
      : 'В клубе есть групповые занятия.';
    if (typeof content === 'number') {
      response.writeHead(content).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }), t);
  const url = await listen(createApp(readConfig({
    ROUTER_API_URL: `${provider}/router`,
    OPENAI_BASE_URL: `${provider}/v1/`,
    OPENAI_API_KEY: publicToken,
    CONTRACT_DEMO_ENABLED: String(demo),
    PRIVATE_API_ENABLED: String(Boolean(privateReply)),
    PRIVATE_API_URL: `${provider}/qwen`,
  })), t);

  function newClient() {
    let cookie;
    async function request(path, options = {}) {
      const response = await fetch(`${url}${path}`, { ...options, headers: { ...options.headers, ...(cookie && { Cookie: cookie }) } });
      const updated = response.headers.get('set-cookie');
      if (updated) cookie = updated.split(';')[0];
      return response;
    }
    return {
      get: request,
      async post(path, body) {
        const response = await request(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      },
    };
  }
  return { ...newClient(), newClient, requests };
}

test('общий вопрос передаёт внешней модели только открытый документ после выбора маршрута', async t => {
  const app = await setup(t, '{"route":"PUBLIC"}');
  const question = 'Какие занятия входят в абонемент?';
  const result = await app.post('/api/chat', { question });
  assert.equal(result.status, 200);
  assert.equal(result.body.type, 'answer');
  assert.equal(result.body.route, 'public');
  assert.equal(result.body.message, 'В клубе есть групповые занятия.');
  assert.equal(result.body.stubCalls, 0);

  assert.deepEqual(app.requests.map(request => request.path), ['/router', '/v1/chat/completions']);
  const [router, external] = app.requests;
  assert.deepEqual(router.body.messages.slice(1), [{ role: 'user', content: question }]);
  assert.doesNotMatch(JSON.stringify(router.body), /3 500|ФК-24017|Лескова/);
  assert.match(JSON.stringify(external.body), /3 500/);
  assert.doesNotMatch(JSON.stringify(external.body), /ФК-24017|Лескова|две консультации/);
  assert.equal(external.authorization, 'Bearer test-token');
  assert.equal(external.body.model, 'openai/gpt-5-nano');
  assert.equal(result.body.source.href, '/sources/public-terms.md');
  const source = await app.get(result.body.source.href);
  assert.match(await source.text(), /Заморозка абонемента/);
});

test('согласие одноразовое, отказ и повторные запросы не вызывают заглушку', async t => {
  const app = await setup(t, '{"route":"PRIVATE"}');
  const question = 'Какие консультации положены конкретному клиенту?';
  const first = await app.post('/api/chat', { question });
  assert.equal(first.body.type, 'consent');
  assert.deepEqual(first.body.sources.map(source => source.file), ['private-contract.md', 'addendum-included.md']);
  assert.equal(first.body.stubCalls, 0);
  const declined = await app.post('/api/consent', { consentId: first.body.consentId, accepted: false });
  assert.equal(declined.body.type, 'declined');
  assert.equal(declined.body.stubCalls, 0);
  assert.equal((await app.post('/api/consent', { consentId: first.body.consentId, accepted: true })).status, 409);

  const second = await app.post('/api/chat', { question });
  const decision = { consentId: second.body.consentId, accepted: true };
  const parallel = await Promise.all([app.post('/api/consent', decision), app.post('/api/consent', decision)]);
  assert.deepEqual(parallel.map(result => result.status).sort(), [200, 409]);
  const reply = parallel.find(result => result.status === 200).body;
  assert.equal(reply.message, 'Выбран локальный маршрут. Здесь будет ответ Qwen после подключения');
  assert.equal(reply.stubCalls, 1);
  assert.equal((await (await app.get('/api/status')).json()).stubCalls, 1);
  assert.equal(reply.task.stage, 'blocked');
  assert.equal(reply.task.draft, undefined);
  assert.deepEqual(handlerSequence(reply.task), ['router:gemma3:4b', 'contract:local-stub']);
  assert.equal((await app.get('/documents/private-contract.md')).status, 404);

  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
  assert.doesNotMatch(JSON.stringify(app.requests), /ФК-24017|Лескова|две консультации/);
});

test('некорректное решение маршрутизатора блокирует вызов внешнего API', async t => {
  const app = await setup(t, '{"route":"UNKNOWN"}');
  const result = await app.post('/api/chat', { question: 'Какие часы работы?' });
  assert.equal(result.status, 502);
  assert.equal(result.body.stubCalls, 0);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('явная ссылка на личный договор требует согласия даже при ошибке маршрутизатора', async t => {
  const app = await setup(t, '{"route":"PUBLIC"}');
  const result = await app.post('/api/chat', { question: 'Что входит в мой личный договор?' });
  assert.equal(result.body.type, 'consent');
  assert.equal(result.body.stubCalls, 0);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('без токена общий консультант сообщает о настройке и не обращается к внешнему API', async t => {
  const app = await setup(t, '{"route":"PUBLIC"}', { publicToken: '' });
  const result = await app.post('/api/chat', { question: 'Когда открывается клуб?' });
  assert.equal(result.status, 503);
  assert.match(result.body.message, /OPENAI_API_KEY/);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

const requestDraft = 'Если в моём договоре есть консультации, подготовь обращение.';
const privateClient = t => setup(t, '{"route":"PRIVATE"}');
const handlerSequence = task => task.trace.filter(step => step.handler).map(step => `${step.role}:${step.handler}`);
const documentsRead = (task, revision = task.revision) => task.trace
  .filter(step => step.action === 'read' && step.revision === revision)
  .flatMap(step => step.documents.map(source => source.file));
const selected = task => task.documents.map(source => source.file);
const allowed = (app, result) => app.post('/api/consent', { consentId: result.body.consentId, accepted: true });

test('положительный вывод передаёт подтверждённые поля в шаблон и ждёт решения клиента', async t => {
  const app = await privateClient(t);
  const pending = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  assert.equal(pending.body.task.stage, 'awaiting_consent');
  assert.deepEqual(documentsRead(pending.body.task), []);
  assert.deepEqual(handlerSequence(pending.body.task), ['router:gemma3:4b']);
  assert.equal((await app.newClient().post('/api/consent', { consentId: pending.body.consentId, accepted: true })).status, 409);

  const result = await allowed(app, pending);
  const { task } = result.body;
  assert.equal(task.conclusion.finding, 'included');
  assert.deepEqual(task.conclusion.consultations, { count: 2, durationMinutes: 45 });
  assert.equal(task.conclusion.basis[0].file, 'addendum-included.md');
  assert.deepEqual(documentsRead(task), ['private-contract.md', 'addendum-included.md']);
  assert.deepEqual(handlerSequence(task), ['router:gemma3:4b', 'contract:local-stub', 'appeal:local-template']);
  assert.equal(task.pending.step, 'confirm_draft');
  assert.match(task.draft.text, /ФК-24017/);
  assert.doesNotMatch(task.draft.text, /Марина|Лескова/);

  const restored = await (await app.get('/api/status')).json();
  assert.deepEqual(restored.task, task);
  assert.equal((await (await app.newClient().get('/api/status')).json()).task, null);
  const confirmed = await app.post('/api/draft', { draftId: task.draft.id });
  assert.equal(confirmed.body.task.stage, 'confirmed');
  assert.equal(confirmed.body.task.pending, null);
  assert.equal(confirmed.body.task.trace.at(-1).role, 'client');
  assert.equal((await app.post('/api/draft', { draftId: task.draft.id })).status, 409);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

for (const scenario of [
  { value: 'excluded', finding: 'excluded', docs: ['private-contract.md', 'addendum-excluded.md'], basis: ['addendum-excluded.md'] },
  { value: 'missing', finding: 'insufficient', docs: ['private-contract.md'], basis: ['private-contract.md'] },
  { value: 'timeout', finding: 'timeout', docs: ['private-contract.md', 'addendum-included.md'], basis: [] },
]) {
  test(`исход ${scenario.value} останавливает передачу задачи и сохраняет основания`, async t => {
    const app = await privateClient(t);
    const request = await app.post('/api/chat', { question: requestDraft, scenario: scenario.value });
    assert.deepEqual(selected(request.body.task), scenario.docs);
    const result = await allowed(app, request);
    assert.equal(result.status, 200);
    const { task } = result.body;
    assert.equal(result.body.stubCalls, 1);
    assert.equal(result.body.role, 'contract');
    assert.equal(task.conclusion.finding, scenario.finding);
    assert.deepEqual(task.conclusion.basis.map(source => source.file), scenario.basis);
    assert.deepEqual(documentsRead(task), scenario.value === 'timeout' ? [] : scenario.docs);
    assert.equal(task.draft, undefined);
    assert.deepEqual(handlerSequence(task), ['router:gemma3:4b', 'contract:local-stub']);
    assert.deepEqual(app.requests.map(request => request.path), ['/router']);
  });
}

test('отказ оставляет без чтения закрытые документы и без вызовов исполнителей', async t => {
  const app = await privateClient(t);
  const pending = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  const result = await app.post('/api/consent', { consentId: pending.body.consentId, accepted: false });
  assert.equal(result.body.task.stage, 'declined');
  assert.equal(result.body.task.pending, null);
  assert.equal(result.body.stubCalls, 0);
  assert.deepEqual(selected(result.body.task), ['private-contract.md', 'addendum-included.md']);
  assert.deepEqual(documentsRead(result.body.task), []);
  assert.deepEqual(handlerSequence(result.body.task), ['router:gemma3:4b']);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('уточнение меняет комплект, аннулирует согласие и черновик, затем пересчитывает вывод', async t => {
  const app = await privateClient(t);
  const pending = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  const initial = await allowed(app, pending);
  const oldDraft = initial.body.task.draft.id;
  const revision = await app.post('/api/chat', { question: 'Уточнение: теперь действует дополнение ДП-2.' });
  const { task } = revision.body;
  assert.equal(task.revision, 2);
  assert.notEqual(revision.body.consentId, pending.body.consentId);
  assert.equal(task.conclusion, null);
  assert.equal(task.draft, undefined);
  assert.deepEqual(selected(task), ['private-contract.md', 'addendum-excluded.md']);
  assert.deepEqual(documentsRead(task), []);
  assert.equal(revision.body.stubCalls, 1);
  assert.equal((await app.post('/api/draft', { draftId: oldDraft })).status, 409);
  assert.equal((await allowed(app, pending)).status, 409);

  const checked = await allowed(app, revision);
  const updated = checked.body.task;
  assert.equal(updated.conclusion.finding, 'excluded');
  assert.equal(checked.body.stubCalls, 2);
  assert.deepEqual(documentsRead(updated), ['private-contract.md', 'addendum-excluded.md']);
  assert.deepEqual(handlerSequence(updated), ['router:gemma3:4b', 'contract:local-stub', 'appeal:local-template', 'contract:local-stub']);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('уточнение до согласия заменяет ещё не использованное разрешение', async t => {
  const app = await privateClient(t);
  const original = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  const revised = await app.post('/api/chat', { question: 'У меня другое дополнение ДП-2.' });
  assert.equal((await allowed(app, original)).status, 409);
  assert.equal(revised.body.stubCalls, 0);
  const result = await allowed(app, revised);
  assert.equal(result.body.task.conclusion.finding, 'excluded');
  assert.equal(result.body.stubCalls, 1);
});

test('учебный исход недоступен при выключенной демонстрации', async t => {
  const app = await setup(t, '{"route":"PRIVATE"}', { demo: false });
  const result = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  assert.equal(result.status, 400);
  assert.equal(result.body.stubCalls, 0);
  assert.deepEqual(app.requests, []);
});

for (const question of [
  'Сколько индивидуальных консультаций включено?',
  'Когда открывается клуб и сколько консультаций мне положено?',
  'Входят ли консультации в стандартный абонемент и сколько осталось в действующем абонементе?',
]) {
  test(`зависимость от договора закрывает всю реплику даже при решении PUBLIC: ${question}`, async t => {
    const app = await setup(t, '{"route":"PUBLIC"}');
    const result = await app.post('/api/chat', { question });
    assert.equal(result.body.type, 'consent');
    assert.equal(result.body.route, 'private');
    assert.equal(result.body.stubCalls, 0);
    assert.deepEqual(documentsRead(result.body.task), []);
    assert.deepEqual(app.requests.map(request => request.path), ['/router']);
  });
}

test('точная открытая формулировка о стандартном абонементе сохраняет публичный маршрут', async t => {
  const app = await setup(t, '{"route":"PRIVATE"}');
  const result = await app.post('/api/chat', { question: 'Входят ли индивидуальные консультации в стандартный абонемент?' });
  assert.equal(result.body.route, 'public');
  assert.deepEqual(app.requests.map(request => request.path), ['/router', '/v1/chat/completions']);
});

test('короткие команды запрашивают недостающий контекст без обращения к моделям', async t => {
  const app = await privateClient(t);
  for (const question of ['А по дополнению?', 'Тогда составь запрос']) {
    const result = await app.post('/api/chat', { question });
    assert.equal(result.body.task, null);
    assert.match(result.body.message, /Уточните, о каком договоре/);
  }
  assert.deepEqual(app.requests, []);
});

test('«А по дополнению?» и «Тогда составь запрос» используют текущий согласованный комплект', async t => {
  const app = await privateClient(t);
  const first = await app.post('/api/chat', { question: 'Сколько индивидуальных консультаций включено?', scenario: 'included' });
  const before = await app.post('/api/chat', { question: 'А по дополнению?' });
  assert.equal(before.body.consentId, first.body.consentId);
  assert.equal(before.body.task.revision, 1);
  assert.equal(before.body.stubCalls, 0);
  assert.deepEqual(documentsRead(before.body.task), []);

  const checked = await allowed(app, before);
  assert.equal(checked.body.task.stage, 'checked');
  assert.equal(checked.body.task.draft, undefined);
  const basis = await app.post('/api/chat', { question: 'А по дополнению?' });
  assert.match(basis.body.message, /две индивидуальные консультации/);
  assert.equal(basis.body.sources[0].file, 'addendum-included.md');
  assert.equal(basis.body.stubCalls, 1);
  assert.equal(basis.body.task.revision, 1);

  const draft = await app.post('/api/chat', { question: 'Тогда составь запрос' });
  assert.equal(draft.body.type, 'draft');
  assert.equal(draft.body.stubCalls, 1);
  assert.equal(draft.body.task.revision, 1);
  assert.deepEqual(handlerSequence(draft.body.task), ['router:gemma3:4b', 'contract:local-stub', 'appeal:local-template']);
  const again = await app.post('/api/chat', { question: 'Тогда составь запрос' });
  assert.equal(again.body.task.draft.id, draft.body.task.draft.id);
  assert.deepEqual(handlerSequence(again.body.task), handlerSequence(draft.body.task));
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('просьба составить запрос до согласия меняет цель, сохраняя разрешение на тот же комплект', async t => {
  const app = await privateClient(t);
  const first = await app.post('/api/chat', { question: 'Сколько консультаций включено?', scenario: 'included' });
  const requested = await app.post('/api/chat', { question: 'Тогда составь запрос' });
  assert.equal(requested.body.consentId, first.body.consentId);
  assert.equal(requested.body.task.intent, 'draft');
  assert.equal(requested.body.stubCalls, 0);
  assert.equal((await allowed(app, requested)).body.type, 'draft');
});

test('текстовый отказ закрывает согласие, а короткая команда не возобновляет поручение', async t => {
  const app = await privateClient(t);
  const first = await app.post('/api/chat', { question: requestDraft, scenario: 'included' });
  const declined = await app.post('/api/chat', { question: 'Нет, я не разрешаю обработку документов.' });
  assert.equal(declined.body.type, 'declined');
  assert.equal(declined.body.task.stage, 'declined');
  assert.deepEqual(documentsRead(declined.body.task), []);
  assert.equal((await allowed(app, first)).status, 409);

  const resumed = await app.post('/api/chat', { question: 'Тогда составь запрос' });
  assert.equal(resumed.body.task.stage, 'declined');
  assert.equal(resumed.body.task.draft, undefined);
  assert.equal(resumed.body.stubCalls, 0);
  assert.deepEqual(handlerSequence(resumed.body.task), ['router:gemma3:4b']);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

test('недоступность Qwen блокирует черновик и не запускает повтор или внешнюю модель', async t => {
  const app = await privateClient(t);
  const first = await app.post('/api/chat', { question: requestDraft, scenario: 'offline' });
  const stopped = await allowed(app, first);
  assert.equal(stopped.body.task.conclusion.finding, 'offline');
  assert.equal(stopped.body.task.stage, 'blocked');
  assert.equal(stopped.body.task.pending.step, 'contract_check');
  assert.equal(stopped.body.task.draft, undefined);
  assert.deepEqual(documentsRead(stopped.body.task), []);
  assert.match(stopped.body.message, /Сервер Qwen недоступен/);

  const again = await app.post('/api/chat', { question: 'Тогда составь запрос' });
  assert.equal(again.body.task.stage, 'blocked');
  assert.equal(again.body.stubCalls, 1);
  assert.deepEqual(handlerSequence(again.body.task), ['router:gemma3:4b', 'contract:local-stub']);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});

const positiveQwenReply = JSON.stringify({
  finding: 'included', quote: 'В абонемент включены две индивидуальные консультации с тренером по 45 минут.', count: 2, durationMinutes: 45,
});
const qwenDraft = JSON.stringify({ text: 'По договору ФК-24017 у меня 2 консультации по 45 минут. Прошу предложить время записи.' });
const schemaName = body => body.response_format?.json_schema.name;

test('две закрытые роли вызывают локальную модель после согласия и показывают текущий вызов', { timeout: 10000 }, async t => {
  const { resolve: arrive, promise: arrived } = Promise.withResolvers();
  const { resolve: finish, promise: release } = Promise.withResolvers();
  const app = await setup(t, '{"route":"PRIVATE"}', { privateReply: async body => {
    if (schemaName(body) === 'appeal_draft') return qwenDraft;
    arrive();
    await release;
    return positiveQwenReply;
  } });
  const first = await app.post('/api/chat', { question: requestDraft });
  assert.equal(first.body.models.contract.name, 'qwen3:4b');
  assert.equal(first.body.models.appeal.name, 'qwen3:4b');
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
  const pending = allowed(app, first);
  try {
    await arrived;
    const current = await (await app.get('/api/status')).json();
    assert.deepEqual(current.activity, { role: 'contract', name: 'qwen3:4b', provider: 'Ollama' });
  } finally {
    finish();
  }
  const result = await pending;
  assert.equal(result.body.type, 'draft');
  assert.equal(result.body.task.conclusion.basis[0].file, 'addendum-included.md');
  assert.equal(result.body.stubCalls, 0);
  assert.equal(result.body.activity, null);
  assert.deepEqual(handlerSequence(result.body.task), ['router:gemma3:4b', 'contract:qwen3:4b', 'appeal:qwen3:4b']);
  assert.deepEqual(app.requests.map(request => request.path), ['/router', '/qwen', '/qwen']);
  const [, contract, appeal] = app.requests;
  assert.equal(contract.body.model, 'qwen3:4b');
  assert.equal(appeal.body.model, 'qwen3:4b');
  const documents = JSON.parse(contract.body.messages[1].content).documents;
  assert.deepEqual(documents.map(source => source.file), ['private-contract.md', 'addendum-included.md']);
  assert.match(documents[0].text, /Марина Лескова/);
  assert.deepEqual(JSON.parse(appeal.body.messages[1].content), {
    topic: 'Запись на индивидуальную консультацию', contractRef: 'ФК-24017', consultations: { count: 2, durationMinutes: 45 },
  });
  assert.equal((await app.post('/api/draft', { draftId: result.body.task.draft.id })).body.type, 'confirmed');
  assert.equal(app.requests.length, 3);
});

test('локальная Qwen проверяет действующее ДП-2 без вызова помощника', async t => {
  const app = await setup(t, '{"route":"PRIVATE"}', { privateReply: () => JSON.stringify({
    finding: 'excluded', quote: 'Индивидуальные консультации с тренером не включены в абонемент и оплачиваются отдельно.',
    count: 0, durationMinutes: 0,
  }) });
  const first = await app.post('/api/chat', { question: `${requestDraft} Действует ДП-2.` });
  const result = await allowed(app, first);
  assert.equal(result.body.task.conclusion.finding, 'excluded');
  assert.equal(result.body.task.draft, undefined);
  assert.deepEqual(app.requests.map(request => request.path), ['/router', '/qwen']);
});

for (const evidence of [
  { name: 'выдуманная цитата', quote: 'В абонемент включено десять консультаций по 90 минут.', count: 10, durationMinutes: 90 },
  { name: 'неполная цитата', quote: 'включены две индивидуальные консультации с тренером по 45 минут.', count: 2, durationMinutes: 45 },
]) {
  test(`${evidence.name} от Qwen останавливает передачу помощнику`, async t => {
    const { quote, count, durationMinutes } = evidence;
    const app = await setup(t, '{"route":"PRIVATE"}', { privateReply: () => JSON.stringify({ finding: 'included', quote, count, durationMinutes }) });
    const first = await app.post('/api/chat', { question: requestDraft });
    const result = await allowed(app, first);
    assert.equal(result.body.task.conclusion.finding, 'insufficient');
    assert.equal(result.body.task.draft, undefined);
    assert.deepEqual(app.requests.map(request => request.path), ['/router', '/qwen']);
  });
}

for (const unavailableRole of ['contract', 'appeal']) {
  test(`ошибка локальной Qwen на шаге ${unavailableRole} сохраняет поручение без внешнего повтора`, async t => {
    const app = await setup(t, '{"route":"PRIVATE"}', { privateReply: body =>
      unavailableRole === 'contract' || schemaName(body) === 'appeal_draft' ? 503 : positiveQwenReply,
    });
    const first = await app.post('/api/chat', { question: requestDraft });
    const result = await allowed(app, first);
    assert.equal(result.body.task.stage, 'blocked');
    assert.equal(result.body.task.draft, undefined);
    assert.equal(result.body.task.conclusion.finding, unavailableRole === 'contract' ? 'offline' : 'included');
    const repeat = await app.post('/api/chat', { question: 'Тогда составь запрос' });
    assert.equal(repeat.body.task.stage, 'blocked');
    assert.deepEqual(app.requests.map(request => request.path), unavailableRole === 'contract' ? ['/router', '/qwen'] : ['/router', '/qwen', '/qwen']);
  });
}

test('адрес обработки договора ограничен локальной машиной', () => {
  assert.throws(() => readConfig({ PRIVATE_API_URL: 'https://api.vsellm.ru/v1/chat/completions' }), /локальный адрес/);
});
