import { readConfig, sources } from '../config.mjs';
import { publicAnswer, publicSection, readSource } from '../models.mjs';

const config = readConfig();
const question = 'Сколько раз и на какой срок можно заморозить абонемент «Актив»? Где и когда подать заявку?';
const card = (await readSource(sources.public)).trim();
const variants = [
  ['full', card],
  ['selected', publicSection(card, 'Заморозка абонемента')],
];
const results = [];

for (const [context, content] of variants) {
  const result = await publicAnswer(config.public, question, content);
  results.push({
    context,
    contextCharacters: [...content].length,
    ...result,
    checks: {
      once: /один\s+раз|1\s+раз|однократно/iu.test(result.content),
      upToSevenCalendarDays: /до\s+(?:7|семи)\s+календарн\p{L}*\s+дн\p{L}*/iu.test(result.content),
      application: /стойк/iu.test(result.content) && /до\s+начала\s+заморозк/iu.test(result.content),
      citation: result.content.includes('[1]') && result.source.href === sources.public.href,
    },
  });
}

console.log(JSON.stringify({ date: new Date().toISOString(), model: config.public.model, question, results }, null, 2));
if (results.some(result => Object.values(result.checks).includes(false))) process.exitCode = 1;
