// The AI Assistant's server half: POST { prompt } with the admin's Supabase session token,
// get back { text }. The Gemini key lives only here, in the site's environment variables;
// the browser never receives it.

const MAX_PROMPT = 200_000; // characters; one student's record is a few thousand
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';

const json = (status, body) => Response.json(body, { status });

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'POST only.' });
  const { SUPABASE_URL: url, SUPABASE_KEY: anon, GEMINI_KEY: gemini } = process.env;
  if (!url || !anon || !gemini) return json(500, { error: 'AI is not configured on the server.' });

  // The same check the login page makes: a signed-in user with a row in admins. Any failure refuses.
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer \S+$/.test(auth)) return json(401, { error: 'Sign in again.' });
  const headers = { apikey: anon, Authorization: auth };
  const ask = (path) => fetch(url + path, { headers, signal: AbortSignal.timeout(8000) })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const user = await ask('/auth/v1/user');
  if (!user?.id) return json(401, { error: 'Sign in again.' });
  const admins = await ask(`/rest/v1/admins?id=eq.${encodeURIComponent(user.id)}&select=id`);
  if (!Array.isArray(admins) || admins.length === 0) return json(403, { error: 'Your account does not have admin access.' });

  const prompt = (await req.json().catch(() => null))?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return json(400, { error: 'Nothing to generate from.' });

  let res;
  try {
    res = await fetch(GEMINI_URL, {
      method: 'POST',
      // The key goes in a header, never the URL, so it stays out of logs and error text.
      // 8 s + 8 s for the two checks above + 40 s here stays under the 60 s function limit.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': gemini },
      signal: AbortSignal.timeout(40_000),
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    });
  } catch {
    return json(502, { error: 'The AI service did not answer.' });
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) return json(502, { error: String(out.error?.message || `AI service error ${res.status}`).replaceAll(gemini, '[key]') });
  return json(200, { text: out.candidates?.[0]?.content?.parts?.map((p) => p.text).join('\n') || '' });
};
