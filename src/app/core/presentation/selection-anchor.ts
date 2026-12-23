import { DocumentBlock, TextAnchor } from '../models';

/**
 * Turns a sentence she selected in the paper into an anchor.
 *
 * The offsets are found by searching the block's own text for what she
 * selected, rather than by reading them off the DOM. That is deliberate: the
 * rendered paragraph is a row of spans with template whitespace between them,
 * and counting characters through it puts every anchor a few positions out —
 * invisibly, and only for some paragraphs.
 *
 * It is also the rule the drafted comments already use (`anchor-resolver.ts`
 * locates a model's quote the same way), so a comment she wrote and a comment
 * the model wrote are anchored by the same thing and behave alike when the
 * student edits the paper underneath them.
 */

export type SelectionRefusal =
  /** Nothing selected, or only whitespace. */
  | 'empty'
  /** The selection is not inside a block of the document. */
  | 'no_block'
  /** Selected across two paragraphs; there is no single span to anchor to. */
  | 'not_found'
  /** The same words appear twice in the paragraph, so the span is ambiguous. */
  | 'ambiguous';

export type SelectionAnchor =
  { ok: true; anchor: TextAnchor } | { ok: false; reason: SelectionRefusal };

/**
 * The text without its whitespace, plus a map back.
 *
 * `map[i]` is the offset in the original text of the character that ended up
 * at `i`. A selection arrives with line breaks and spaces the paragraph may
 * not have, so the two are compared by their letters alone.
 */
function letters(text: string): { flat: string; map: number[] } {
  const map: number[] = [];
  let flat = '';
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    flat += text[i];
    map.push(i);
  }
  return { flat, map };
}

const WORD = /[\p{L}\p{N}]/u;

/**
 * @param before The paragraph's text up to where the selection starts, when
 *   known. It says which one she meant when the same words appear twice.
 */
export function anchorFromSelection(
  blocks: readonly DocumentBlock[],
  blockId: string | null,
  selected: string,
  before?: string,
): SelectionAnchor {
  const wanted = letters(selected).flat;
  if (!wanted) return { ok: false, reason: 'empty' };

  const index = blocks.findIndex((b) => b.id === blockId);
  if (index === -1) return { ok: false, reason: 'no_block' };

  const block = blocks[index];
  const { flat, map } = letters(block.text);

  const places: number[] = [];
  for (let i = flat.indexOf(wanted); i !== -1; i = flat.indexOf(wanted, i + 1)) places.push(i);
  if (!places.length) return { ok: false, reason: 'not_found' };

  /**
   * Two identical spans in one paragraph, and nothing to say which she meant.
   * Refused rather than guessed: an anchor on the wrong occurrence puts her
   * comment beside a sentence she was not reading.
   */
  if (places.length > 1 && before === undefined) return { ok: false, reason: 'ambiguous' };
  const from = before === undefined ? places[0] : letters(before).flat.length;
  const at = places.reduce((best, p) => (Math.abs(p - from) < Math.abs(best - from) ? p : best));

  let start = map[at];
  // `end` is exclusive, so it is one past the last character's real offset.
  let end = map[at + wanted.length - 1] + 1;
  // A drag rarely starts and stops exactly between words: half a word becomes the whole of it.
  while (start > 0 && WORD.test(block.text[start]) && WORD.test(block.text[start - 1])) start--;
  while (end < block.text.length && WORD.test(block.text[end - 1]) && WORD.test(block.text[end])) end++;

  return {
    ok: true,
    anchor: {
      block_id: block.id,
      block_index: index,
      start,
      end,
      // The paper's own words, not the selection's — the selection may carry
      // whitespace the document does not, and the quote is what re-locates
      // the comment after the student edits around it.
      quote: block.text.slice(start, end),
    },
  };
}

/** Why nothing was anchored, in her words. */
export const SELECTION_REFUSAL: Record<SelectionRefusal, string> = {
  empty: 'לא נבחר טקסט.',
  no_block: 'אפשר לסמן רק בתוך העבודה עצמה.',
  not_found: 'לא הצלחתי לזהות את הקטע שסימנת. אפשר לסמן שוב, בתוך פסקה אחת.',
  ambiguous: 'הקטע הזה מופיע פעמיים בפסקה. אפשר לסמן קצת יותר כדי שיהיה ברור לאיזה מהם התכוונת.',
};
