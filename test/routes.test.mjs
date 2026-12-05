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

async function setup(t, routeReply, publicToken = 'test-token') {
  const requests = [];
  const provider = await listen(createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: request.url, body, authorization: request.headers.authorization });
    const content = request.url === '/router' ? routeReply : 'В клубе есть групповые занятия.';
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }), t);
  const url = await listen(createApp(readConfig({
    ROUTER_API_URL: `${provider}/router`,
    OPENAI_BASE_URL: `${provider}/v1/`,
    OPENAI_API_KEY: publicToken,
  })), t);

  return {
    requests,
    get: path => fetch(`${url}${path}`),
    async post(path, body) {
      const response = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
  };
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
  assert.equal(external.body.model, 'qwen/qwen3.7-flash');
});

test('согласие одноразовое, отказ и повторные запросы не вызывают заглушку', async t => {
  const app = await setup(t, '{"route":"PRIVATE"}');
  const question = 'Какие консультации положены конкретному клиенту?';
  const first = await app.post('/api/chat', { question });
  assert.equal(first.body.type, 'consent');
  assert.deepEqual(first.body.source, { title: 'Личный договор', file: 'private-contract.md' });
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
  assert.deepEqual(await (await app.get('/api/status')).json(), { stubCalls: 1 });
  assert.equal((await app.get('/documents/private-contract.md')).status, 404);

  assert.deepEqual(app.requests.map(request => request.path), ['/router', '/router']);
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
  const app = await setup(t, '{"route":"PUBLIC"}', '');
  const result = await app.post('/api/chat', { question: 'Когда открывается клуб?' });
  assert.equal(result.status, 503);
  assert.match(result.body.message, /OPENAI_API_KEY/);
  assert.deepEqual(app.requests.map(request => request.path), ['/router']);
});
