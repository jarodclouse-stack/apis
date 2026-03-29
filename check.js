// api/check.js — diagnostic endpoint, visit /api/check in browser to confirm setup
module.exports = async function handler(req, res) {
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();

  if (!apiKey) {
    return res.status(200).json({ status: 'error', message: 'ANTHROPIC_API_KEY not set in environment variables' });
  }

  try {
    const modelsRes = await fetch('https://api.anthropic.com/v1/models', {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    });
    const data = await modelsRes.json();
    const models = (data.data || []).map(m => m.id);

    return res.status(200).json({
      status: modelsRes.ok ? 'ok' : 'error',
      httpStatus: modelsRes.status,
      keyPrefix: apiKey.substring(0, 20) + '...',
      availableModels: models,
      raw: modelsRes.ok ? undefined : data
    });
  } catch (err) {
    return res.status(200).json({ status: 'fetch_error', message: err.message });
  }
};
