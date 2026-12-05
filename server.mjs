import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { readConfig, sources } from './config.mjs';
import { AppError, readSource } from './models.mjs';
import { createWorkflow } from './workflow.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const sessionSeconds = 2 * 60 * 60;

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new AppError(415, 'Ожидается запрос в формате JSON.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 8192) {
      request.resume();
      throw new AppError(413, 'Запрос слишком длинный.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'Не удалось прочитать запрос.');
  }
}

export function createApp(config) {
  const sessions = new Map();
  const workflow = createWorkflow(config);
  const operations = new Map([
    ['/api/chat', workflow.ask],
    ['/api/consent', workflow.decide],
    ['/api/draft', workflow.confirm],
    ['/api/reset', session => { session.task = null; return { type: 'reset' }; }],
  ]);

  function getSession(request, response) {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!session.busy && session.expiresAt <= now) sessions.delete(id);
    }
    let id = /(?:^|;\s*)pulse_session=([\da-f-]{36})(?:;|$)/i.exec(request.headers.cookie ?? '')?.[1];
    let session = sessions.get(id);
    if (!session) {
      id = randomUUID();
      session = { task: null, busy: false };
      sessions.set(id, session);
    }
    session.expiresAt = now + sessionSeconds * 1000;
    response.setHeader('Set-Cookie', `pulse_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionSeconds}`);
    return session;
  }

  function state(session) {
    return {
      stubCalls: workflow.stubCalls,
      contractDemo: config.contractDemo,
      models: workflow.models,
      activity: session?.activity ?? null,
      task: session ? workflow.snapshot(session) : null,
    };
  }

  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    let session;
    try {
      const host = request.headers.host;
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host ?? '') ||
          (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        throw new AppError(403, 'Откройте приложение по локальному адресу.');
      }
      const pathname = new URL(request.url, `http://${host}`).pathname;
      if (request.method === 'GET' && assets.has(pathname)) {
        const [file, contentType] = assets.get(pathname);
        const contents = await readFile(new URL(`./web/${file}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': contentType });
        response.end(contents);
        return;
      }
      if (request.method === 'GET' && pathname === sources.public.href) {
        const contents = await readSource(sources.public);
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(contents);
        return;
      }
      if (request.method === 'GET' && pathname === '/api/status') {
        session = getSession(request, response);
        json(response, 200, state(session));
        return;
      }
      if (request.method === 'POST' && operations.has(pathname)) {
        const input = await readJson(request);
        session = getSession(request, response);
        if (session.busy) throw new AppError(409, 'Дождитесь завершения текущего шага.');
        session.busy = true;
        try {
          const outcome = await operations.get(pathname)(session, input ?? {});
          json(response, 200, { ...outcome, ...state(session) });
        } finally {
          session.busy = false;
        }
        return;
      }
      throw new AppError(404, 'Страница не найдена.');
    } catch (error) {
      const known = error instanceof AppError;
      json(response, known ? error.status : 500, {
        message: known ? error.message : 'Приложение не смогло завершить запрос.',
        ...state(session),
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readConfig();
  createApp(config).listen(config.port, '127.0.0.1', () => {
    console.log(`Фитнес-ассистент открыт на http://127.0.0.1:${config.port}`);
  });
}
