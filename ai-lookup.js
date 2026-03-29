// api/ai-lookup.js
const PROMPT = (query) =>
  `Search for foods matching: "${query}".

If this is a restaurant name, return its most popular menu items.
If this is a food or ingredient, return common variations and preparations.

Return a JSON array of up to 10 items. Each item must have ONLY these keys:
name, serving, sUnit, sQty, cal, p, c, f, fb, sat, trans, chol, mono, poly,
"Vitamin C", "Vitamin B1", "Vitamin B2", "Vitamin B3", "Vitamin B5", "Vitamin B6",
"Vitamin B7", "Vitamin B9", "Vitamin B12",
"Vitamin A", "Vitamin D", "Vitamin E", "Vitamin K",
Calcium, Phosphorus, Magnesium, Sodium, Potassium, Chloride,
Iron, Zinc, Copper, Manganese, Selenium, Iodine, Chromium, Molybdenum, Fluoride.

Rules:
- sUnit must be one of: g oz cup tbsp tsp piece slice whole medium large small scoop serving
- sQty must be a positive number
- All nutrient values must be numbers (use 0 if unknown)
- Units: vitamins B7/B9/B12/A/D/K in mcg, all others in mg, macros in g, cal in kcal
- sat = saturated fat (g), trans = trans fat (g), chol = cholesterol (mg), mono = monounsaturated fat (g), poly = polyunsaturated fat (g)
- Return ONLY the raw JSON array. No markdown. No code blocks. No explanation. Nothing before or after the [.`;

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function extractJSON(text) {
  if (!text) return null;
  let clean = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  try { return JSON.parse(clean); } catch {}
  const start = clean.indexOf('[');
  const end   = clean.lastIndexOf(']');
  if (start !== -1 && end !== -1 && end > start) {
    try { return JSON.parse(clean.slice(start, end + 1)); } catch {}
  }
  const oStart = clean.indexOf('{');
  const oEnd   = clean.lastIndexOf('}');
  if (oStart !== -1 && oEnd !== -1 && oEnd > oStart) {
    try { return [JSON.parse(clean.slice(oStart, oEnd + 1))]; } catch {}
  }
  return null;
}

// Current Claude models in order of preference (newest first)
const MODELS = [
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4-6',
  'claude-3-5-haiku-20241022',
  'claude-3-5-sonnet-20241022',
];

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = await readBody(req);
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'Missing query' });

  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set on Vercel' });

  let lastError = '';

  for (const model of MODELS) {
    let anthropicRes, rawBody;
    try {
      anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          max_tokens: 4000,
          messages: [{ role: 'user', content: PROMPT(query) }]
        })
      });
      rawBody = await anthropicRes.text();
    } catch (err) {
      lastError = 'Network error: ' + err.message;
      continue;
    }

    // 404 = model not available on this account, try next
    if (anthropicRes.status === 404) {
      lastError = 'Model not available: ' + model;
      continue;
    }

    // 401 = bad API key
    if (anthropicRes.status === 401) {
      return res.status(401).json({ error: 'Invalid API key. Check ANTHROPIC_API_KEY in Vercel environment variables.' });
    }

    // Any other non-200
    if (!anthropicRes.ok) {
      lastError = 'Anthropic error ' + anthropicRes.status + ': ' + rawBody.slice(0, 200);
      continue;
    }

    let data;
    try { data = JSON.parse(rawBody); } catch {
      lastError = 'Non-JSON response from Anthropic';
      continue;
    }

    const rawText = (data?.content?.[0]?.text || '');
    const foods = extractJSON(rawText);

    if (!foods || !foods.length) {
      lastError = 'AI returned unparseable response: ' + rawText.slice(0, 200);
      continue;
    }

    return res.status(200).json({ foods: Array.isArray(foods) ? foods : [foods], model });
  }

  return res.status(503).json({
    error: 'All models failed. Last error: ' + lastError,
    tried: MODELS
  });
};
