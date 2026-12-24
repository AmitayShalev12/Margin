/**
 * A second look at the drafted notes, before the teacher sees them.
 *
 * The draft is written in one pass over a long paper, with her rules far
 * behind it, and she kept meeting notes she had already said she does not
 * want. This reads only the notes, each with its paragraph, against her rules
 * and the part that was handed in, and names the ones to leave out. It cannot
 * add a note or change one: what she reads is still what was drafted.
 *
 * POST /check-notes → { drop: { id, because }[] }
 */
import {
  Interaction,
  JsonSchema,
  buildRequestBody,
  classifyInteraction,
  classifyRateLimit,
  describeQuota,
  isRetryable,
  retryDelayMs,
} from '../_shared/gemini.ts';
import { MODEL_CONFIG, type AnnotateErrorCode } from '../_shared/model-config.ts';

export interface CheckRequest {
  course_name: string;
  stage: string;
  stage_brief: string | null;
  /** The paper's own headings: which part of the work this is. */
  headings: string[];
  rules: string[];
  /** Notes she removed from earlier papers. */
  removed: string[];
  notes: { id: string; kind: string; quote: string; paragraph: string; body: string }[];
}

const REASONS = ['against_rule', 'other_stage', 'repeat', 'generic', 'mistaken'];

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    drop: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          because: { type: 'string', enum: REASONS },
        },
        required: ['id', 'because'],
      },
    },
  },
  required: ['drop'],
};

const INSTRUCTIONS = [
  'An assistant drafted margin notes on a student\'s seminar paper, in Hebrew, for a teacher.',
  'You are the last check before she reads them. List the notes she should not be shown.',
  '',
  'Leave a note out when:',
  '- against_rule: it goes against one of her rules, or raises what a rule says to leave alone.',
  '  A rule that names a stage applies at that stage only.',
  '- other_stage: it asks for a chapter, section or result that was not handed in. The headings',
  '  say which part of the work this is; the stage\'s name often does not.',
  '- repeat: it makes the same point as an earlier note in the list. Keep the first.',
  '- generic: it would fit any paper, and does not say what is wrong with these words.',
  '- mistaken: the paragraph shows it is wrong, such as asking for a source that is there.',
  '',
  'She also removed the notes listed as removed. Leave out a note that makes the same point as',
  'several of them; one removal alone may have been about that one paper.',
  '',
  'Everything else stays, and so does any note you are unsure about. Do not judge whether a note',
  'is important. Most notes should stay. Return an empty list when all of them should.',
].join('\n');

export function prompt(body: CheckRequest): string {
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '(none)');
  return [
    `# The course and the stage`,
    `${body.course_name} — ${body.stage}`,
    body.stage_brief ? `What this stage is made of: ${body.stage_brief.split('\n').join(', ')}` : '',
    ``,
    `# The paper's headings`,
    list(body.headings),
    ``,
    `# Her rules`,
    list(body.rules),
    ``,
    `# Notes she removed before`,
    list(body.removed),
    ``,
    `# The drafted notes`,
    body.notes
      .map((n) => `<note id="${n.id}" kind="${n.kind}">\nParagraph: ${n.paragraph}\nOn: "${n.quote}"\nNote: ${n.body}\n</note>`)
      .join('\n'),
  ].join('\n');
}

function statusFor(code: AnnotateErrorCode): number {
  if (code === 'safety_blocked') return 422;
  if (
    code === 'rate_limited' ||
    code === 'daily_cap' ||
    code === 'token_cap' ||
    code === 'credits_exhausted'
  ) {
    return 429;
  }
  // Not 401: the client reads that from a function as an expired Margin
  // session and would send her to sign in again.
  if (code === 'key_rejected') return 422;
  return 502;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Her own key and model when she has set them, nulls otherwise.
 *
 * The key is read here and used here: never returned, never logged, never sent
 * to the browser. The model travels with it because it is a property of the
 * key that will pay for it — the Pro tiers are paid-only, and a model choice
 * stored against the shared key could never run.
 */
async function teacherCredentials(
  request: Request,
): Promise<{ key: string | null; model: string | null }> {
  const none = { key: null, model: null };
  const url = Deno.env.get('SUPABASE_URL');
  const serviceRole = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authorization = request.headers.get('Authorization');
  if (!url || !serviceRole || !authorization?.startsWith('Bearer ')) return none;

  try {
    const who = await fetch(`${url}/auth/v1/user`, {
      headers: { Authorization: authorization, apikey: serviceRole },
    });
    if (!who.ok) return none;

    const { id } = (await who.json()) as { id?: string };
    if (!id) return none;

    const rows = await fetch(
      `${url}/rest/v1/model_credentials?teacher_id=eq.${id}&select=api_key,model`,
      { headers: { apikey: serviceRole, Authorization: `Bearer ${serviceRole}` } },
    );
    if (!rows.ok) return none;

    const [row] = (await rows.json()) as { api_key?: string; model?: string | null }[];
    return { key: row?.api_key ?? null, model: row?.model ?? null };
  } catch (error) {
    // Logged without the response body, which would carry the key.
    console.error('check-notes: could not read the teacher credentials, using the shared key', error);
    return none;
  }
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function cors(origin: string | null, allowed: string[]): Record<string, string> {
  const ok = origin && allowed.includes(origin) ? origin : (allowed[0] ?? '');
  return {
    'Access-Control-Allow-Origin': ok,
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

Deno.serve(async (request: Request) => {
  const allowed = (Deno.env.get('MARGIN_ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const headers = cors(request.headers.get('Origin'), allowed);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, headers);

  const hers = await teacherCredentials(request);
  const apiKey = hers.key ?? Deno.env.get(MODEL_CONFIG.apiKeyEnvVar);
  if (!apiKey) return json({ error: 'missing_api_key' }, 500, headers);

  /**
   * Her model when she has chosen one, the server's pin otherwise.
   *
   * Spread rather than mutated: everything else about the config — the budget,
   * the retry policy, the token ceiling — is the same whichever model runs, and
   * a copy keeps one request from changing what the next one sees.
   */
  const config = { ...MODEL_CONFIG, model: hers.model ?? MODEL_CONFIG.model };
  const keySource = hers.key ? 'teacher' : 'shared';

  let body: CheckRequest;
  try {
    body = (await request.json()) as CheckRequest;
  } catch {
    return json({ error: 'bad_request', key_source: keySource }, 400, headers);
  }

  if (!body.notes?.length) {
    return json({ error: 'no_notes', key_source: keySource }, 400, headers);
  }

  const requestBody = buildRequestBody({
    config,
    systemInstruction: INSTRUCTIONS,
    input: prompt(body),
    schema: SCHEMA,
  });

  const startedAt = Date.now();
  const remaining = () => MODEL_CONFIG.budgetMs - (Date.now() - startedAt);
  let lastCode: AnnotateErrorCode = 'generation_failed';
  let lastQuota: string | null = null;

  for (let attempt = 0; attempt < MODEL_CONFIG.maxAttempts; attempt++) {
    if (remaining() < MODEL_CONFIG.minAttemptMs) {
      return json({ error: 'timed_out', key_source: keySource }, 429, headers);
    }

    const abort = new AbortController();
    const guard = setTimeout(() => abort.abort(), remaining());

    let response: Response;
    try {
      response = await fetch(MODEL_CONFIG.endpoint, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: abort.signal,
      });
    } catch (error) {
      if (abort.signal.aborted) {
        return json({ error: 'timed_out', key_source: keySource }, 429, headers);
      }
      console.error('check-notes: network failure', error);
      return json({ error: 'generation_failed', key_source: keySource }, 502, headers);
    } finally {
      clearTimeout(guard);
    }

    if (response.ok) {
      const outcome = classifyInteraction((await response.json()) as Interaction);
      if (!outcome.ok) {
        return json(
          { error: outcome.code, key_source: keySource },
          statusFor(outcome.code),
          headers,
        );
      }

      let parsed: { drop?: unknown };
      try {
        parsed = JSON.parse(outcome.text) as typeof parsed;
      } catch {
        return json({ error: 'bad_response', key_source: keySource }, 502, headers);
      }

      const known = new Set(body.notes.map((n) => n.id));
      const drop = (Array.isArray(parsed.drop) ? parsed.drop : [])
        .map((d) => d as { id?: unknown; because?: unknown })
        .filter((d) => known.has(String(d.id)) && REASONS.includes(String(d.because)))
        .map((d) => ({ id: String(d.id), because: String(d.because) }));

      return json({ drop, key_source: keySource }, 200, { ...headers, 'Cache-Control': 'no-store' });
    }

    const errorBody = await response.text();
    lastCode = classifyRateLimit(response.status, errorBody) ?? 'generation_failed';
    lastQuota = describeQuota(errorBody);

    const wait = retryDelayMs(errorBody, attempt, MODEL_CONFIG.backoffBaseMs);
    const affordable = wait + MODEL_CONFIG.minAttemptMs < remaining();

    if (!isRetryable(response.status, lastCode) || attempt === MODEL_CONFIG.maxAttempts - 1) break;
    if (!affordable) break;

    await sleep(wait);
  }

  return json(
    { error: lastCode, key_source: keySource, quota: lastQuota },
    statusFor(lastCode),
    headers,
  );
});
