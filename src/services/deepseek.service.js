const axios = require('axios');
const logger = require('../utils/logger');

// Cliente minimo de la API de DeepSeek (compatible con el formato de OpenAI).
// La clave va SOLO en la variable de entorno DEEPSEEK_API_KEY (Railway > Variables).

const BASE_URL = () => (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
const MODEL = () => process.env.DEEPSEEK_MODEL || 'deepseek-chat';

// Tope de llamadas por hora para controlar el gasto
const MAX_CALLS_PER_HOUR = parseInt(process.env.DEEPSEEK_MAX_CALLS_PER_HOUR || '30', 10);
const calls = [];

function enabled() {
  return !!process.env.DEEPSEEK_API_KEY;
}

/**
 * @param {Array<{role:string, content:string}>} messages
 * @param {{json?: boolean, maxTokens?: number}} opts
 * @returns {Promise<string>} contenido de la respuesta
 */
async function chat(messages, { json = false, maxTokens = 2000 } = {}) {
  if (!enabled()) throw new Error('DEEPSEEK_API_KEY no configurada en Railway');

  const now = Date.now();
  while (calls.length && now - calls[0] > 3600000) calls.shift();
  if (calls.length >= MAX_CALLS_PER_HOUR) throw new Error('Se alcanzo el limite de consultas a la IA por hora. Intenta mas tarde.');
  calls.push(now);

  try {
    const res = await axios.post(`${BASE_URL()}/chat/completions`, {
      model: MODEL(),
      messages,
      temperature: 0.3,
      max_tokens: maxTokens,
      ...(json ? { response_format: { type: 'json_object' } } : {})
    }, {
      headers: { Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`, 'Content-Type': 'application/json' },
      timeout: 120000
    });
    const content = res.data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Respuesta vacia de DeepSeek');
    const u = res.data.usage || {};
    logger.info(`DeepSeek: ${u.prompt_tokens || '?'} tokens entrada, ${u.completion_tokens || '?'} salida`);
    return content;
  } catch (err) {
    const status = err.response?.status;
    const msg = err.response?.data?.error?.message;
    if (status === 401) throw new Error('DeepSeek rechazo la API key (401). Revisa DEEPSEEK_API_KEY.');
    if (status === 402) throw new Error('La cuenta de DeepSeek no tiene saldo (402).');
    if (status === 429) throw new Error('DeepSeek esta limitando las consultas (429). Intenta en unos minutos.');
    throw new Error(status ? `DeepSeek HTTP ${status}${msg ? ': ' + msg : ''}` : err.message);
  }
}

module.exports = { enabled, chat, model: MODEL };
