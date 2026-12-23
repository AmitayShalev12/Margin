/**
 * What she comments on, learned from her comments on last year's papers.
 *
 * She uploads graded papers with her comments in them. This reads the
 * comments for one stage of the seminar and writes them down as rules: what
 * she looks for at that stage, what she leaves alone, and how she words a
 * note. The rules are kept as hers, on the course's rules page, where she can
 * change or delete them, and every later check is sent them.
 *
 * Only her comments and the words each is on are sent, never a whole paper,
 * and the rules are asked to carry no student's name or sentence.
 *
 * POST /learn-comments → { rules: { kind, body }[] }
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

export interface LearnRequest {
  course_name: string;
  /** The stage the papers were handed in for; null when she did not say. */
  stage: string | null;
  /** What the stage is made of, as she listed it on her map. */
  stage_brief: string | null;
  /** Her comments, each with the words of the paper it was on. */
  comments: { quote: string | null; body: string }[];
  /** How many papers they come from. */
  papers: number;
  /** Rules she already has, so none is written twice. */
  existing: string[];
}

const KINDS = ['structure', 'sources', 'language', 'formatting', 'content', 'other'];
/** Enough to say what matters to her at a stage, few enough to read through. */
const MAX_RULES = 12;

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS },
          body: { type: 'string' },
        },
        required: ['kind', 'body'],
      },
    },
  },
  required: ['rules'],
};

const INSTRUCTIONS = [
  'You are reading the comments an experienced teacher wrote on her students\' seminar papers',
  'last year, in Hebrew, all from one stage of the seminar. Your task is to write down, as',
  'rules, how she checks papers at this stage, so that an assistant drafting notes next year',
  'comments the way she does.',
  '',
  'Write rules in Hebrew, each one short, concrete and in the imperative, as an instruction',
  'to whoever checks the next paper. Cover:',
  '- what she looks for at this stage and comments on again and again;',
  '- what she does NOT comment on at this stage (only when her comments make that clear);',
  '- how she words a note: length, a question or a statement, whether she suggests a fix,',
  '  how direct she is. Describe the pattern; do not quote a whole comment.',
  '',
  'Only write a rule that several comments support. One comment is not a habit.',
  `At most ${MAX_RULES} rules, the most important first. Do not repeat a rule she already has.`,
  '',
  'Never put in a rule a student\'s name, or a sentence or phrase taken from a paper:',
  'these rules are sent along with other students\' papers. Describe the problem in general',
  'terms instead ("a claim with no source", not the claim itself).',
  '',
  '`kind`: structure, sources, language, formatting, content, or other.',
].join('\n');

export function prompt(body: LearnRequest): string {
  return [
    `# The course`,
    body.course_name,
    ``,
    `# The stage`,
    body.stage ?? '(not given: the papers are from several stages)',
    body.stage_brief ? `What this stage is made of: ${body.stage_brief.split('\n').join(', ')}` : '',
    ``,
    `# Rules she already has`,
    body.existing.length ? body.existing.map((r) => `- ${r}`).join('\n') : '(none)',
    ``,
    `# Her comments (${body.comments.length}, from ${body.papers} papers)`,
    body.comments
      .map((c) => (c.quote ? `- On "${c.quote}": ${c.body}` : `- ${c.body}`))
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
    console.error('learn-comments: could not read the teacher credentials, using the shared key', error);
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

  let body: LearnRequest;
  try {
    body = (await request.json()) as LearnRequest;
  } catch {
    return json({ error: 'bad_request', key_source: keySource }, 400, headers);
  }

  if (!body.comments?.length) {
    return json({ error: 'no_comments', key_source: keySource }, 400, headers);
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
      console.error('learn-comments: network failure', error);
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

      let parsed: { rules?: unknown };
      try {
        parsed = JSON.parse(outcome.text) as typeof parsed;
      } catch {
        return json({ error: 'bad_response', key_source: keySource }, 502, headers);
      }

      const rules = (Array.isArray(parsed.rules) ? parsed.rules : [])
        .map((r) => r as { kind?: unknown; body?: unknown })
        .filter((r) => typeof r.body === 'string' && r.body.trim())
        .slice(0, MAX_RULES)
        .map((r) => ({
          kind: KINDS.includes(String(r.kind)) ? String(r.kind) : 'other',
          body: String(r.body).trim(),
        }));

      return json({ rules, key_source: keySource }, 200, { ...headers, 'Cache-Control': 'no-store' });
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
