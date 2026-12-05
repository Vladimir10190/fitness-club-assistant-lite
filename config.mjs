export const sources = {
  public: {
    title: 'Общие условия абонемента',
    file: 'public-terms.md',
    href: '/sources/public-terms.md',
  },
  private: {
    title: 'Личный договор',
    file: 'private-contract.md',
  },
  included: {
    title: 'Дополнение ДП-1',
    file: 'addendum-included.md',
  },
  excluded: {
    title: 'Дополнение ДП-2',
    file: 'addendum-excluded.md',
  },
};

const routeFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'route_decision',
    strict: true,
    schema: {
      type: 'object',
      properties: { route: { type: 'string', enum: ['PUBLIC', 'PRIVATE'] } },
      required: ['route'],
      additionalProperties: false,
    },
  },
};

function positiveInteger(value, name, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`${name} должно быть целым числом от 1 до ${max}.`);
  }
  return number;
}

function apiConfig(env, prefix, defaults) {
  const url = new URL(env[`${prefix}_URL`] ?? defaults.url);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`${prefix}_URL должен использовать HTTP или HTTPS.`);
  }
  const optionString = env[`${prefix}_OPTIONS`];
  const options = optionString === undefined ? defaults.options : JSON.parse(optionString);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(`${prefix}_OPTIONS должен быть JSON-объектом.`);
  }
  return {
    url,
    model: env[`${prefix}_MODEL`] ?? defaults.model,
    token: env[`${prefix}_TOKEN`] ?? '',
    timeout: positiveInteger(env[`${prefix}_TIMEOUT_MS`] ?? defaults.timeout, `${prefix}_TIMEOUT_MS`, 2_147_483_647),
    options,
  };
}

function completionsUrl(baseUrl) {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url;
}

export function readConfig(env = process.env) {
  const publicEnv = {
    ...env,
    PUBLIC_API_URL: env.OPENAI_BASE_URL ? completionsUrl(env.OPENAI_BASE_URL) : env.PUBLIC_API_URL,
    PUBLIC_API_TOKEN: env.OPENAI_API_KEY ?? env.PUBLIC_API_TOKEN,
  };
  const privateApi = env.PRIVATE_API_ENABLED === 'false' ? null : apiConfig(env, 'PRIVATE_API', {
    url: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen3:4b',
    timeout: 120000,
    options: { temperature: 0, reasoning_effort: 'none', max_tokens: 550 },
  });
  if (privateApi && !['127.0.0.1', '[::1]', 'localhost'].includes(privateApi.url.hostname)) {
    throw new Error('PRIVATE_API_URL должен указывать на локальный адрес Ollama.');
  }
  return {
    port: positiveInteger(env.PORT ?? 3000, 'PORT', 65535),
    contractDemo: env.CONTRACT_DEMO_ENABLED === 'true',
    private: privateApi,
    router: apiConfig(env, 'ROUTER_API', {
      url: 'http://127.0.0.1:11434/v1/chat/completions',
      model: 'gemma3:4b',
      timeout: 120000,
      options: { temperature: 0, max_tokens: 64, response_format: routeFormat },
    }),
    public: apiConfig(publicEnv, 'PUBLIC_API', {
      url: 'https://api.vsellm.ru/v1/chat/completions',
      model: 'openai/gpt-5-nano',
      timeout: 60000,
      options: { max_completion_tokens: 600, reasoning_effort: 'minimal' },
    }),
  };
}
