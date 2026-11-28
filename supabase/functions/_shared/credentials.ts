/**
 * Her own key and model when she has set them, nulls otherwise.
 *
 * Shared by the functions that write for her after the notes are drafted: the
 * mail to the student and the assessment form. Both used to run on the shared
 * key whatever she had saved, which meant her approved notes, with the
 * student's sentences in them, went out on the free tier while she was paying
 * for her own. It also failed with nothing to say why.
 *
 * The key is read here and used by the caller: never returned to the browser
 * and never logged.
 */
export async function teacherCredentials(
  request: Request,
  caller: string,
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
    console.error(`${caller}: could not read the teacher credentials, using the shared key`, error);
    return none;
  }
}

/** The provider's status and message for a refused call: about the request, never its content. */
export function describeModelError(status: number, body: string): string {
  const code = /"status"\s*:\s*"([A-Z_]{1,40})"/.exec(body)?.[1];
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.){1,200})/.exec(body)?.[1];
  return [`model HTTP ${status}`, code, message].filter(Boolean).join(' · ');
}
