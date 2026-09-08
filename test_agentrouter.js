'use strict';
const OpenAI = require('openai');

const client = new OpenAI({
  baseURL: 'https://agentrouter.org/v1',
  apiKey: 'sk-QBWaxxCVll05aHRmbiz9KEmFXXo5qx4rgBdBkm0QbftBAnor'
});

async function test() {
  console.log('Testing AgentRouter WITHOUT response_format...');
  try {
    const c = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: 'Reply with JSON only.' }, { role: 'user', content: 'Return: {"verdict":"ok","score":7}' }],
      max_tokens: 50
    });
    console.log('choices exists:', !!c?.choices);
    console.log('choices length:', c?.choices?.length);
    console.log('reply:', c?.choices?.[0]?.message?.content);
    console.log('FULL RESPONSE:', JSON.stringify(c, null, 2));
  } catch(e) {
    console.log('ERROR:', e.message);
    console.log('status:', e.status);
    try { console.log('error body:', JSON.stringify(e.error || e.response || {})); } catch(_) {}
  }
}

test();
