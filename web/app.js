const form = document.querySelector('#chat-form');
const question = document.querySelector('#question');
const send = document.querySelector('#send');
const examples = document.querySelector('#examples');
const history = document.querySelector('#history');
const messages = document.querySelector('#messages');
const counter = document.querySelector('#stub-calls');
const activity = document.querySelector('#activity');
const consentTemplate = document.querySelector('#consent-template');

const roles = {
  public: 'Общий консультант',
  private: 'Помощник по личным условиям',
};
let busy = false;
let waitingForConsent = false;

function updateCounter(result) {
  if (Number.isInteger(result.stubCalls)) counter.textContent = result.stubCalls;
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const response = await fetch(`/api/${path}`, options);
  const result = await response.json();
  updateCounter(result);
  if (!response.ok) {
    const error = new Error(result.message);
    error.status = response.status;
    throw error;
  }
  return result;
}

function scrollToLatest() {
  history.scrollTop = history.scrollHeight;
}

function renderMessage(label, text, kind, source) {
  const entry = document.createElement('div');
  entry.className = `message message-${kind}`;
  const heading = document.createElement('p');
  heading.className = 'message-label';
  heading.textContent = label;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  entry.append(heading, bubble);
  if (source) {
    const citation = document.createElement('p');
    citation.className = 'message-source';
    citation.textContent = `Источник · ${source.title}`;
    entry.append(citation);
  }
  messages.append(entry);
  scrollToLatest();
}

function renderFailure(error) {
  renderMessage('Система', error.status ? error.message : 'Нет связи с приложением. Попробуйте снова.', 'system');
}

function syncComposer() {
  question.disabled = busy || waitingForConsent;
  send.disabled = busy || waitingForConsent;
}

function setActivity(text = '') {
  busy = Boolean(text);
  activity.textContent = text;
  activity.hidden = !busy;
  syncComposer();
}

function showConsent(result) {
  waitingForConsent = true;
  const card = consentTemplate.content.firstElementChild.cloneNode(true);
  card.querySelector('.source strong').textContent = result.source.title;
  card.querySelector('.source code').textContent = result.source.file;
  const actions = [...card.querySelectorAll('button')];
  for (const button of actions) {
    button.addEventListener('click', async () => {
      const accepted = button.dataset.accept === 'true';
      for (const action of actions) action.disabled = true;
      setActivity(accepted ? 'Открываю личный договор…' : 'Отменяю обработку…');
      try {
        const outcome = await api('consent', { consentId: result.consentId, accepted });
        card.remove();
        waitingForConsent = false;
        renderMessage(roles.private, outcome.message, 'assistant', outcome.source);
      } catch (error) {
        if (error.status) {
          card.remove();
          waitingForConsent = false;
        } else {
          for (const action of actions) action.disabled = false;
        }
        renderFailure(error);
      } finally {
        setActivity();
        if (!waitingForConsent) question.focus();
      }
    });
  }
  messages.append(card);
  actions[0].focus({ preventScroll: true });
  scrollToLatest();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || waitingForConsent || !question.value.trim()) return;
  const text = question.value.trim();
  question.value = '';
  examples.hidden = true;
  renderMessage('Вы', text, 'user');
  setActivity('Подбираю маршрут…');
  try {
    const result = await api('chat', { question: text });
    if (result.type === 'consent') {
      showConsent(result);
    } else {
      renderMessage(roles[result.route], result.message, 'assistant', result.source);
    }
  } catch (error) {
    question.value = text;
    renderFailure(error);
  } finally {
    setActivity();
    if (!waitingForConsent) question.focus();
  }
});

question.addEventListener('keydown', (event) => {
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

api('status').catch(() => {
  if (counter.textContent === '…') counter.textContent = '—';
});
