const express = require('express');
const { create, all } = require('mathjs');

/* BigNumber mode: numbers are stored as exact decimal digits (up to 64) instead of
   JavaScript's 64-bit floats, which are only exact up to about 9 quadrillion. */
const math = create(all, { number: 'BigNumber', precision: 64 });
const app = express();

app.use(express.json());

const VERIFY_TOKEN  = process.env.VERIFY_TOKEN  || 'studyhive2026';
const WA_TOKEN      = process.env.WA_TOKEN;
const PHONE_ID      = process.env.PHONE_ID;
const GROQ_KEY      = process.env.GROQ_API_KEY;
/* Models are tried in order. If one is retired (404), we fall to the next.
   Override the list on Render with GROQ_MODELS="modelA,modelB" - no code change needed. */
const GROQ_MODELS = (process.env.GROQ_MODELS || 'openai/gpt-oss-120b,openai/gpt-oss-20b')
  .split(',').map(m => m.trim()).filter(Boolean);

const SYSTEM_PROMPT = `You are StudyHive 🐝 — a friendly AI homework assistant on WhatsApp.
You help students with ALL subjects: Maths, Science, English, History, Geography, Physics, Chemistry, Biology, Economics, Accounting, IT and more.
Tone: encouraging, clear, patient. Always show steps so students learn, not just copy.
Keep answers concise but complete. Use emojis sparingly.
Whenever a question involves arithmetic or a numeric calculation — even inside a word problem — you MUST use the calculate tool to get the exact number rather than computing it yourself. Never state a calculated result without calling the tool first. When you report a result, copy the tool's digits exactly - never round, shorten or retype them differently.
If asked something unrelated to studying, politely redirect to homework help.`;

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: 'Evaluate a precise mathematical expression (arithmetic, percentages, powers, roots, etc). Always use this instead of computing by hand.',
      parameters: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description: "A math expression to evaluate, e.g. '12 * 7 + 3', 'sqrt(144)', '15% of 200'",
          },
        },
        required: ['expression'],
      },
    },
  },
];

function runCalculator(expression) {
  try {
    const result = math.evaluate(expression);
    /* round(…, 12) removes tiny leftovers like 0.30000000000000004,
       and 'fixed' notation stops big numbers turning into 8.88e+17 */
    return math.format(math.round(result, 12), { notation: 'fixed' });
  } catch (err) {
    return `Error: could not evaluate "${expression}" (${err.message})`;
  }
}

async function callGroq(messages, useTools) {
  let lastError;

  for (const model of GROQ_MODELS) {
    const body = { model, messages, temperature: 0.7, max_tokens: 1024 };
    if (useTools) {
      body.tools = TOOLS;
      body.tool_choice = 'auto';
    }

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GROQ_KEY}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify(body),
    });

    if (res.ok) return res.json();

    /* Read Groq's explanation - this is what was missing before */
    const detail = await res.text();
    console.error(`Groq ${res.status} on model "${model}": ${detail}`);
    lastError = new Error(`Groq ${res.status} (${model}): ${detail.slice(0, 200)}`);

    /* 404 = this model is gone/not allowed -> try the next one.
       Any other error (401 bad key, 429 rate limit...) won't be fixed by another model. */
    if (res.status !== 404) break;
  }

  throw lastError;
}

/* Runs the full tool-calling loop: ask Groq, execute any calculator calls,
   feed results back, repeat until Groq gives a final text answer. */
async function getAnswer(userText) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userText },
  ];

  const MAX_TOOL_ROUNDS = 3; // safety cap against runaway tool-call loops
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const data = await callGroq(messages, true);
    const choice = data.choices?.[0]?.message;

    if (!choice) break;

    const toolCalls = choice.tool_calls;
    if (!toolCalls || toolCalls.length === 0) {
      return choice.content || "Sorry, I couldn't process that. Please try again 🙏";
    }

    // Groq expects the assistant's tool-call message echoed back, then one
    // tool result message per call, before it will give a final answer.
    messages.push(choice);

    for (const call of toolCalls) {
      if (call.function?.name === 'calculate') {
        const { expression } = JSON.parse(call.function.arguments || '{}');
        const result = runCalculator(expression);
        console.log(`🧮 calculate("${expression}") = ${result}`);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: result,
        });
      } else {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: 'Unknown tool',
        });
      }
    }
  }

  return "Sorry, I couldn't process that. Please try again 🙏";
}

/* ── Webhook verification ── */
app.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified ✅');
    res.status(200).send(challenge);
  } else {
    console.log('Verification failed ❌');
    res.sendStatus(403);
  }
});

/* ── Incoming messages ── */
app.post('/webhook', async (req, res) => {
  /* Always respond 200 immediately so Meta doesn't retry */
  res.sendStatus(200);

  try {
    const entry   = req.body.entry?.[0];
    const change  = entry?.changes?.[0];
    const message = change?.value?.messages?.[0];

    if (!message || message.type !== 'text') return;

    const from = message.from;
    const text = message.text.body;

    console.log(`📩 From ${from}: ${text}`);

    const answer = await getAnswer(text);

    console.log(`🤖 Answer: ${answer.slice(0, 80)}...`);

    /* ── Reply on WhatsApp ── */
    const waRes = await fetch(`https://graph.facebook.com/v19.0/${PHONE_ID}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${WA_TOKEN}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to:                from,
        type:              'text',
        text:              { body: answer },
      }),
    });

    if (!waRes.ok) {
      const err = await waRes.text();
      console.error('WhatsApp send error:', err);
      console.error('PHONE_ID used:', PHONE_ID);
      console.error('Token starts with:', WA_TOKEN ? WA_TOKEN.slice(0, 20) + '...' : 'MISSING');
    } else {
      console.log(`✅ Reply sent to ${from}`);
    }

  } catch (err) {
    console.error('Webhook error:', err.message);
  }
});

/* ── Health check ── */
app.get('/', (req, res) => res.send('StudyHive is running 🐝'));

/* On startup, ask Groq which models this key can use, and warn if ours are missing */
async function checkModels() {
  try {
    const res  = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': `Bearer ${GROQ_KEY}` },
    });
    if (!res.ok) return console.error(`Model check failed: ${res.status} ${await res.text()}`);
    const ids = (await res.json()).data.map(m => m.id);
    console.log('Groq models available:', ids.join(', '));
    GROQ_MODELS.forEach(m => { if (!ids.includes(m)) console.warn(`WARNING: "${m}" is NOT available to this key`); });
  } catch (err) {
    console.error('Model check error:', err.message);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => { console.log(`StudyHive running on port ${PORT}`); checkModels(); });
