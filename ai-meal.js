// api/ai-meal.js
// Describes a meal in plain English → accurate nutrition.
// Pipeline:
//   1. AI extracts food items + quantities from the description
//   2. Each item is looked up in USDA FoodData Central for real fat/nutrient data
//   3. Any item not found in USDA falls back to AI estimation
//   4. Results are scaled to the quantities described and returned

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
  const s = clean.indexOf('['), e = clean.lastIndexOf(']');
  if (s !== -1 && e > s) { try { return JSON.parse(clean.slice(s, e + 1)); } catch {} }
  return null;
}

// ── Step 1: Ask AI to parse the description into named items ─────────────────
async function parseDescription(description, apiKey) {
  const prompt = `You are a food identification assistant. Parse this meal description into individual food items.

Description: "${description}"

Return ONLY a JSON array. Each element:
{
  "name": "specific searchable food name (e.g. 'pepperoni pizza', 'whole milk', 'grilled chicken breast', 'cheddar cheese')",
  "qty": number,
  "unit": "g|oz|cup|tbsp|tsp|piece|slice|whole|medium|large|scoop|serving",
  "serving_desc": "human-readable serving description, e.g. '3 slices' or '1 cup (240ml)'"
}

Rules:
- Use the most specific, searchable food name possible — include brand if mentioned
- If user states explicit amounts (e.g. "18g sat fat"), include that in the name as a note: "pepperoni (18g sat fat specified)"
- Split multi-component meals into individual ingredients
- Return ONLY the JSON array, no markdown, no explanation.`;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 800, messages: [{ role: 'user', content: prompt }] })
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  return extractJSON(data?.content?.[0]?.text || '');
}

// ── Step 2: Look up one food in USDA ─────────────────────────────────────────
async function lookupUSDA(foodName, usdaKey) {
  if (!usdaKey) return null;
  try {
    // Search
    const searchResp = await fetch(
      `https://api.nal.usda.gov/fdc/v1/foods/search?query=${encodeURIComponent(foodName)}&pageSize=5&api_key=${usdaKey}`
    );
    const searchData = await searchResp.json();
    const items = (searchData.foods || []);
    if (!items.length) return null;

    // Batch-fetch full nutrients for the top result to get sat/trans/chol/mono/poly
    const fdcId = items[0].fdcId;
    const detailResp = await fetch(
      `https://api.nal.usda.gov/fdc/v1/foods?api_key=${usdaKey}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fdcIds: [fdcId], format: 'full' }) }
    );
    const detailData = await detailResp.json();
    const detail = (Array.isArray(detailData) ? detailData : (detailData.foods || []))[0];
    if (!detail) return null;

    const fn = detail.foodNutrients || [];
    const ln = detail.labelNutrients || {};
    function gd(id) {
      const f = fn.find(x => (x.nutrient && x.nutrient.id === id) || x.nutrientId === id);
      return f ? (f.amount || f.value || 0) : 0;
    }
    function ln_val(key) { return (ln[key] && ln[key].value) || 0; }

    const srvQty  = detail.servingSize || items[0].servingSize || 100;
    const srvUnit = (detail.servingSizeUnit || items[0].servingSizeUnit || 'g').toLowerCase();

    return {
      name:     detail.description || items[0].description,
      serving:  srvQty + srvUnit,
      sQty:     srvQty,
      sUnit:    srvUnit,
      cal:      Math.round(gd(1008) || gd(2047) || ln_val('calories')),
      p:        Math.round((gd(1003)) * 10) / 10,
      c:        Math.round((gd(1005)) * 10) / 10,
      f:        Math.round((gd(1004)) * 10) / 10,
      fb:       Math.round((gd(1079)) * 10) / 10,
      sat:      Math.round((gd(1258)  || ln_val('saturatedFat'))  * 10) / 10,
      trans:    Math.round((gd(1257)  || ln_val('transFat'))      * 10) / 10,
      chol:     Math.round( gd(1253)  || ln_val('cholesterol')),
      mono:     Math.round((gd(1292)) * 10) / 10,
      poly:     Math.round((gd(1293)) * 10) / 10,
      sugars:   Math.round((gd(2000) || gd(1063) || ln_val('totalSugars')) * 10) / 10,
      Sodium:   Math.round(gd(1093)  || ln_val('sodium')),
      Potassium:Math.round(gd(1092)),
      Calcium:  Math.round(gd(1087)),
      Iron:     Math.round(gd(1089) * 10) / 10,
      'Vitamin C': Math.round(gd(1162) * 10) / 10,
      'Vitamin A': Math.round(gd(1106)),
      'Vitamin D': Math.round(gd(1114) * 10) / 10,
      _src: 'usda'
    };
  } catch (e) { return null; }
}

// ── Step 3: AI fallback estimation for items not in USDA ─────────────────────
async function aiEstimate(parsedItems, description, apiKey) {
  const itemList = parsedItems.map(i => `- ${i.serving_desc} of ${i.name}`).join('\n');
  const prompt = `You are a precise nutrition expert. Estimate nutrition for these specific food items.

IMPORTANT: If any item includes a note about a specific stated amount (e.g. "18g sat fat specified"), use that exact value.

Items:
${itemList}

Full meal description for context: "${description}"

Return ONLY a JSON array with one object per item above (in the same order). Shape:
{
  "name": "concise food name",
  "serving": "e.g. '3 slices (120g)'",
  "sQty": number, "sUnit": "g|oz|cup|tbsp|tsp|piece|slice|whole|medium|scoop|serving",
  "cal": number, "p": number, "c": number, "f": number, "fb": number,
  "sat": number, "trans": number, "mono": number, "poly": number, "chol": number, "sugars": number,
  "Sodium": number, "Potassium": number, "Calcium": number, "Iron": number,
  "Vitamin C": number, "Vitamin A": number, "Vitamin D": number
}

Rules:
- sat = saturated fat g, trans = trans fat g, mono = monounsaturated g, poly = polyunsaturated g. f = sat+trans+mono+poly.
- If "X g of unsaturated fat" is stated, set mono+poly = X (60% mono, 40% poly). Set f = sat+trans+mono+poly.
- All numbers, use 0 for unknowns. Return ONLY the JSON array.`;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2000, messages: [{ role: 'user', content: prompt }] })
  });
  if (!resp.ok) throw new Error('AI estimation failed');
  const data = await resp.json();
  return extractJSON(data?.content?.[0]?.text || '') || [];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Convert a described unit + qty to a ratio relative to the food's serving size (in grams)
function estimateServingRatio(parsedItem, usdaFood) {
  const unit = (parsedItem.unit || 'serving').toLowerCase();
  const qty  = parsedItem.qty || 1;

  // If USDA serving is in grams, try to compute a gram-based ratio
  const srvGrams = usdaFood.sUnit === 'g' ? usdaFood.sQty : null;

  const gramsPerUnit = { g: 1, oz: 28.35, cup: 240, tbsp: 15, tsp: 5, lb: 453.6 };

  if (gramsPerUnit[unit] && srvGrams) {
    return (qty * gramsPerUnit[unit]) / srvGrams;
  }

  // For piece/slice/whole/medium — 1 described unit = 1 USDA serving (best we can do without a database)
  return qty;
}

function scaleFood(food, ratio, label) {
  function r(v) { return Math.round((v || 0) * ratio * 10) / 10; }
  return {
    name:      food.name,
    serving:   label || food.serving,
    sQty:      food.sQty,
    sUnit:     food.sUnit,
    cal:       Math.round((food.cal || 0) * ratio),
    p:         r(food.p),  c: r(food.c),  f: r(food.f),  fb: r(food.fb),
    sat:       r(food.sat),   trans:  r(food.trans),
    mono:      r(food.mono),  poly:   r(food.poly),
    chol:      Math.round((food.chol || 0) * ratio),
    sugars:    r(food.sugars),
    Sodium:    Math.round((food.Sodium    || 0) * ratio),
    Potassium: Math.round((food.Potassium || 0) * ratio),
    Calcium:   Math.round((food.Calcium   || 0) * ratio),
    Iron:      r(food.Iron),
    'Vitamin C': r(food['Vitamin C']),
    'Vitamin A': Math.round((food['Vitamin A'] || 0) * ratio),
    'Vitamin D': r(food['Vitamin D']),
    _src: food._src || 'usda'
  };
}

function normalizeResult(f) {
  const sat   = Math.round((Number(f.sat)   || 0) * 10) / 10;
  const trans = Math.round((Number(f.trans) || 0) * 10) / 10;
  const mono  = Math.round((Number(f.mono)  || 0) * 10) / 10;
  const poly  = Math.round((Number(f.poly)  || 0) * 10) / 10;
  const fatParts = sat + trans + mono + poly;
  const fatRaw = Math.round((Number(f.f) || 0) * 10) / 10;
  return {
    name:      String(f.name || 'Unknown food'),
    serving:   String(f.serving || '1 serving'),
    sQty:      Number(f.sQty)  || 1,
    sUnit:     String(f.sUnit || 'serving'),
    cal:       Math.round(Number(f.cal)  || 0),
    p:         Math.round((Number(f.p)   || 0) * 10) / 10,
    c:         Math.round((Number(f.c)   || 0) * 10) / 10,
    f:         Math.max(fatRaw, fatParts),
    fb:        Math.round((Number(f.fb)  || 0) * 10) / 10,
    sat, trans, mono, poly,
    chol:      Math.round(Number(f.chol)   || 0),
    sugars:    Math.round((Number(f.sugars) || 0) * 10) / 10,
    Sodium:    Math.round(Number(f.Sodium)    || 0),
    Potassium: Math.round(Number(f.Potassium) || 0),
    Calcium:   Math.round(Number(f.Calcium)   || 0),
    Iron:      Math.round((Number(f.Iron) || 0) * 10) / 10,
    'Vitamin C': Math.round((Number(f['Vitamin C']) || 0) * 10) / 10,
    'Vitamin A': Math.round(Number(f['Vitamin A'])  || 0),
    'Vitamin D': Math.round((Number(f['Vitamin D']) || 0) * 10) / 10,
    _src:      f._src || 'ai'
  };
}

// ── Main handler ──────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = await readBody(req);
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const meal        = typeof body.meal === 'string' ? body.meal : 'Snacks';
  if (!description) return res.status(400).json({ error: 'Missing description' });

  const apiKey  = (process.env.ANTHROPIC_API_KEY || '').trim();
  const usdaKey = (process.env.USDA_API_KEY || '').trim();
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  try {
    // ── Step 1: Parse description into food items ───────────────────────────
    const parsedItems = await parseDescription(description, apiKey);

    // If parsing fails entirely, fall back to single-step AI estimation
    if (!parsedItems || !parsedItems.length) {
      const fallback = await aiEstimate([{ name: description, serving_desc: '1 serving', qty: 1, unit: 'serving' }], description, apiKey);
      return res.status(200).json({ foods: (fallback || []).map(normalizeResult), meal });
    }

    // ── Step 2: USDA lookup for all items in parallel ───────────────────────
    const lookupResults = await Promise.allSettled(
      parsedItems.map(item => usdaKey ? lookupUSDA(item.name, usdaKey) : Promise.resolve(null))
    );

    // ── Step 3: Build final foods list ──────────────────────────────────────
    const foundFoods  = [];   // items that got USDA data
    const missedItems = [];   // items that need AI fallback

    parsedItems.forEach((item, i) => {
      const usdaFood = lookupResults[i].status === 'fulfilled' ? lookupResults[i].value : null;

      if (usdaFood && (usdaFood.cal > 0 || usdaFood.f > 0)) {
        const ratio = estimateServingRatio(item, usdaFood);
        const scaled = scaleFood(usdaFood, ratio, item.serving_desc);
        // Override name with the user's description for clarity
        scaled.name = item.name.replace(/\s*\(.*?specified\)/, '').trim();
        foundFoods.push({ idx: i, food: scaled });
      } else {
        missedItems.push({ idx: i, item });
      }
    });

    // ── Step 4: AI fallback for any items USDA didn't find ──────────────────
    let aiFoods = [];
    if (missedItems.length) {
      const aiEstimates = await aiEstimate(missedItems.map(m => m.item), description, apiKey);
      missedItems.forEach((m, j) => {
        aiFoods.push({ idx: m.idx, food: normalizeResult(aiEstimates[j] || { name: m.item.name, serving: m.item.serving_desc }) });
      });
    }

    // ── Merge and sort by original order ────────────────────────────────────
    const allResults = [...foundFoods, ...aiFoods].sort((a, b) => a.idx - b.idx).map(x => x.food);
    const finalFoods = allResults.map(f => {
      const n = normalizeResult(f);
      // Label source for transparency
      n._src = f._src || 'ai';
      return n;
    });

    if (!finalFoods.length) return res.status(502).json({ error: 'No results returned' });

    return res.status(200).json({ foods: finalFoods, meal });

  } catch (e) {
    return res.status(500).json({ error: e.message || 'Internal error' });
  }
};
