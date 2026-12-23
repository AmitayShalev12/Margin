/**
 * A conversation with the AI about the paper she has open.
 *
 * She asked for it while checking: the AI had drafted only a few notes on a
 * paper, and she wanted to ask it "is that all you have to say? what is
 * missing here?" — and to go on asking. This answers her about the one
 * paper: its text, the notes already on it, and the stage it was handed in
 * for. Nothing about the student is sent: no name, address, ID or email.
 *
 * Its own function, like `criterion-reply`, because it is a short answer and
 * not a marking pass. Her own key pays for it when she has set one.
 *
 * What she says that holds for other papers too comes back as `lesson`, and
 * the browser keeps it as one of her rules. Nothing is stored here.
 *
 * POST /paper-chat → { reply, lesson, lesson_kind }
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

export interface ChatRequest {
  /** The conversation so far, oldest first, ending with her. */
  messages: { role: 'teacher' | 'model'; text: string }[];
  /** The notes already on the paper, so the answer does not repeat them. */
  notes: { kind: string; quote: string; body: string }[];
  /** The paper, as blocks. Trimmed by the client. */
  blocks: { type: string; text: string }[];
  course_name: string;
  assignment_title: string;
  /** What the stage is made of, as she listed it on her map. */
  assignment_brief: string | null;
  /** Her rules for the course, so the answer follows them and no lesson repeats one. */
  rules?: string[];
}

const LESSON_KINDS = ['structure', 'sources', 'language', 'formatting', 'content', 'other'];

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    /** Addressed to her, in Hebrew. */
    reply: { type: 'string' },
    /** Something she just said that holds for later papers; null most of the time. */
    lesson: { type: 'string', nullable: true },
    lesson_kind: { type: 'string', enum: LESSON_KINDS },
  },
  required: ['reply', 'lesson', 'lesson_kind'],
};

const INSTRUCTIONS = [
  'You are helping an experienced teacher check a student\'s seminar paper, in Hebrew.',
  'She has the paper open, with the notes already drafted on it, and is asking you about it.',
  '',
  'Answer in Hebrew, addressed to her, plainly and briefly. No preamble, no headings.',
  '',
  'When she asks what is missing, or whether that is all, read the paper again and',
  'name concrete things the notes do not yet cover. For each, quote the sentence',
  'or point to the part, and say what is wrong or missing. Do not repeat a note',
  'that is already there. If the paper really is in good shape, say so and why.',
  '',
  'Judge the paper for the stage it was handed in for: do not ask for chapters',
  'that belong to a later stage. The seminar is handed in piece by piece, and the',
  'stage\'s name often does not say which piece; then the paper\'s own headings do.',
  'If she tells you which part this is, that settles it. Never call a chapter that',
  'was not handed in missing.',
  '',
  'This is a continuing conversation. Reply to her last message, and do not',
  'restate what you already said.',
  '',
  'Her rules for the course are listed. Follow them in what you answer.',
  '',
  'Separately, `lesson`: when her LAST message tells you how she wants papers',
  'checked from now on (what to look for, what to leave alone, what matters to',
  'her, how to word notes), write it as one short rule in Hebrew, close to her',
  'own words. Name the stage if she limited it to one. Otherwise null. A question,',
  'thanks, or a remark about this paper alone is not a lesson, and neither is',
  'anything you suggested that she did not confirm, or a rule already listed.',
  'A lesson is sent along with other students\' papers: never put in it a',
  'student\'s name or any sentence from this paper.',
  '`lesson_kind` is the kind of rule it is; "other" when there is no lesson.',
].join('\n');

export function prompt(body: ChatRequest): string {
  return [
    `# The course and the stage`,
    `${body.course_name} — ${body.assignment_title}`,
    body.assignment_brief ? `What this stage is made of: ${body.assignment_brief.split('\n').join(', ')}` : '',
    ``,
    `# Her rules for the course`,
    body.rules?.length ? body.rules.map((r) => `- ${r}`).join('\n') : '(none)',
    ``,
    `# The notes already on the paper`,
    body.notes.length
      ? body.notes.map((n) => `- [${n.kind}] "${n.quote}": ${n.body}`).join('\n')
      : '(none yet)',
    ``,
    `# The conversation so far`,
    body.messages.map((m) => `${m.role === 'teacher' ? 'She' : 'You'}: ${m.text}`).join('\n'),
    ``,
    `Answer her last message.`,
    ``,
    `# The paper`,
    body.blocks.map((b) => b.text).join('\n'),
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
    console.error('paper-chat: could not read the teacher credentials, using the shared key', error);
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

  let body: ChatRequest;
  try {
    body = (await request.json()) as ChatRequest;
  } catch {
    return json({ error: 'bad_request', key_source: keySource }, 400, headers);
  }

  if (body.messages?.at(-1)?.role !== 'teacher' || !body.messages.at(-1)?.text.trim()) {
    return json({ error: 'no_question', key_source: keySource }, 400, headers);
  }
  if (!body.blocks?.length) {
    return json({ error: 'no_document', key_source: keySource }, 400, headers);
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
      console.error('paper-chat: network failure', error);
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

      let parsed: { reply?: unknown; lesson?: unknown; lesson_kind?: unknown };
      try {
        parsed = JSON.parse(outcome.text) as typeof parsed;
      } catch {
        return json({ error: 'bad_response', key_source: keySource }, 502, headers);
      }

      const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
      if (!reply) return json({ error: 'bad_response', key_source: keySource }, 502, headers);

      const lesson = typeof parsed.lesson === 'string' ? parsed.lesson.trim() : '';
      const kind = LESSON_KINDS.includes(String(parsed.lesson_kind)) ? parsed.lesson_kind : 'other';

      return json(
        { reply, lesson: lesson || null, lesson_kind: lesson ? kind : null, key_source: keySource },
        200,
        { ...headers, 'Cache-Control': 'no-store' },
      );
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
