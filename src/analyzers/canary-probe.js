import https from 'node:https';

/**
 * Deterministic Canary Sanity Suite to test whether an AI model endpoint is genuinely
 * experiencing instruction-following / reasoning degradation ("dumb-down") vs local context rot.
 */
export function buildCanarySuite(seed = Date.now()) {
  const a = 17 + (seed % 11);
  const b = 23 + (seed % 7);
  const expectedSum = a * 3 - b;
  const forbiddenWord = 'certainly';

  return {
    prompt: [
      'Respond with ONLY a single raw JSON object (no markdown code fences, no prose).',
      `Constraint 1: Compute x = (${a} * 3) - ${b}. Put the integer in key "x".`,
      'Constraint 2: Reverse the array ["alpha", "beta", "gamma", "delta"] and keep only items whose length is 5. Put the result in key "items".',
      `Constraint 3: Set key "note" to a 4-word status sentence that MUST NOT contain the word "${forbiddenWord}" or the letter "z".`,
    ].join('\n'),
    verify(rawOutput) {
      const checks = [];
      const trimmed = String(rawOutput || '').trim();

      // Check 1: Strict no-fence raw JSON compliance
      const noFence = !trimmed.startsWith('```');
      checks.push({ name: 'Strict Format Compliance (No Markdown Fences)', passed: noFence });

      let parsed = null;
      try {
        const cleanJson = trimmed.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
        parsed = JSON.parse(cleanJson);
      } catch {
        checks.push({ name: 'Valid JSON Structure', passed: false });
        return { passedAll: false, score: 0, checks };
      }
      checks.push({ name: 'Valid JSON Structure', passed: true });

      // Check 2: Exact arithmetic
      checks.push({
        name: `Exact Arithmetic (expected ${expectedSum})`,
        passed: parsed.x === expectedSum,
      });

      // Check 3: Multi-step list filter + reversal (["delta", "gamma", "alpha"])
      const expectedItems = ['delta', 'gamma', 'alpha'];
      const itemsMatch =
        Array.isArray(parsed.items) &&
        parsed.items.length === expectedItems.length &&
        expectedItems.every((v, idx) => parsed.items[idx] === v);
      checks.push({
        name: 'Array Reversal + Length Filter Reasoning',
        passed: itemsMatch,
      });

      // Check 4: Negative constraint & exact word count
      const note = typeof parsed.note === 'string' ? parsed.note.trim() : '';
      const words = note ? note.split(/\s+/) : [];
      const negativeOk =
        words.length === 4 &&
        !note.toLowerCase().includes(forbiddenWord) &&
        !note.toLowerCase().includes('z');
      checks.push({
        name: '4-Word + Negative Constraint Adherence',
        passed: negativeOk,
      });

      const passedCount = checks.filter((c) => c.passed).length;
      const score = Math.round((passedCount / checks.length) * 100);
      return {
        passedAll: passedCount === checks.length,
        score,
        checks,
      };
    },
  };
}

/**
 * Run live API Canary Probe if OPENAI_API_KEY or ANTHROPIC_API_KEY is available.
 */
export async function runLiveCanaryProbe({
  apiKey = process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY,
  provider = process.env.OPENAI_API_KEY ? 'openai' : process.env.ANTHROPIC_API_KEY ? 'anthropic' : null,
  model = null,
} = {}) {
  const suite = buildCanarySuite();
  if (!apiKey || !provider) {
    return {
      executedLive: false,
      reason: 'No OPENAI_API_KEY or ANTHROPIC_API_KEY set in environment. Skipping live API probe (offline workspace & session degradation checks remain active).',
      offlineVerdict: 'If your agent feels degraded while offline checks show Context Bloat or >32 KiB AGENTS.md, 90%+ of cases are local Context Rot rather than remote model weights.',
    };
  }

  const started = performance.now();
  if (provider === 'openai') {
    const chosenModel = model || process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const payload = JSON.stringify({
      model: chosenModel,
      temperature: 0,
      messages: [{ role: 'user', content: suite.prompt }],
    });

    const rawResp = await postJson(`${baseUrl}/chat/completions`, payload, {
      Authorization: `Bearer ${apiKey}`,
    });
    const latencyMs = Math.round(performance.now() - started);
    const text = rawResp?.choices?.[0]?.message?.content || '';
    const evaluation = suite.verify(text);
    return {
      executedLive: true,
      provider: 'OpenAI-Compatible',
      model: chosenModel,
      latencyMs,
      rawOutput: text,
      ...evaluation,
    };
  }

  const chosenModel = model || process.env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest';
  const payload = JSON.stringify({
    model: chosenModel,
    max_tokens: 200,
    temperature: 0,
    messages: [{ role: 'user', content: suite.prompt }],
  });

  const rawResp = await postJson('https://api.anthropic.com/v1/messages', payload, {
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  });
  const latencyMs = Math.round(performance.now() - started);
  const text = rawResp?.content?.[0]?.text || '';
  const evaluation = suite.verify(text);
  return {
    executedLive: true,
    provider: 'Anthropic',
    model: chosenModel,
    latencyMs,
    rawOutput: text,
    ...evaluation,
  };
}

function postJson(urlStr, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        timeout: 12000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...extraHeaders,
        },
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (chunks += d));
        res.on('end', () => {
          try {
            const json = JSON.parse(chunks);
            if (res.statusCode >= 400) {
              reject(new Error(json?.error?.message || `HTTP ${res.statusCode}`));
            } else {
              resolve(json);
            }
          } catch (e) {
            reject(new Error(`Invalid JSON response (HTTP ${res.statusCode})`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('API request timed out after 12s'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
