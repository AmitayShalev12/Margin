import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { DataStore } from '../../core/data/data-store';
import { Tabs } from '../../core/tabs';
import { DocxError, readDocxText } from '../../core/import/docx-comments';
import { CourseMaterialKind, CourseRuleOrigin, RuleGroup } from '../../core/models';

import { CountPipe, count } from '../../core/presentation/count';
import { dualDateText } from '../../core/dates/hebrew-date';
import { CarryOver } from '../../shared/ui/add-course/carry-over';
import { LEARNED_GROUP_TITLE } from '../../core/learning/past-papers';
import { PastPapersPanel } from './past-papers/past-papers-panel';
interface KbItem {
  /**
   * Which table the row came from, so a row knows how to edit and delete
   * itself. Without it the screen would have to infer it from the section,
   * which is the sort of mapping that silently deletes the wrong thing the
   * first time a section is added.
   */
  of: 'rule' | 'material';
  id: string;
  /** True when it applies to every course, not only the one on screen. */
  global: boolean;
  text: string;
  tag: string;
  note: string | null;
  muted: boolean;
}

/**
 * What a section's button actually adds.
 *
 * Carried on the section rather than switched on its id, because the button
 * used to have no handler at all and the next person to add a section should
 * have to say what pressing it does.
 */
type KbAdd =
  { of: 'rule'; origin: CourseRuleOrigin; group?: RuleGroup } | { of: 'material'; kind: CourseMaterialKind };

interface KbSection {
  id: string;
  title: string;
  meta: string;
  addLabel: string;
  /** Set on a group of rules: its key, so it can be renamed or removed. */
  groupKey?: string;
  /** Category class, so each section carries a consistent hue. */
  hue: string;
  add: KbAdd;
  items: KbItem[];
}

/**
 * The course knowledge base: everything the AI reads before it writes a
 * single comment. Reference-material management, deliberately not an admin
 * panel — one collapsed row per kind of material, opened when she wants it.
 */
@Component({
  selector: 'app-course-rules',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CountPipe, CarryOver, PastPapersPanel, RouterLink],
  templateUrl: './course-rules.html',
  styleUrl: './course-rules.scss',
})
export class CourseRules {
  private readonly data = inject(DataStore);
  private readonly tabs = inject(Tabs);
  private readonly router = inject(Router);

  /**
   * The one part on screen, from the address. Absent on the list of parts.
   *
   * The list used to be the whole screen: every group, the syllabus and the
   * examples, folded and unfolded in one long page. Each part now opens in a
   * tab of its own under the course, so two can be open at once and the list
   * itself stays short.
   */
  readonly section = input<string>();

  protected readonly course = this.data.course;
  protected readonly assignment = this.data.assignment;
  /**
   * A rule as it reads on the row. Text pasted from Word or a PDF arrives with a
   * line break wherever the page happened to wrap, which showed as ragged, broken
   * lines. Those are joined; a blank line or a list item still starts a new line.
   * Only how it is shown: the saved rule is untouched.
   */
  protected flow(text: string): string {
    return flowText(text);
  }

  /** To the rules learned from last year's papers, in their own tab. */
  protected openLearned(courseId: string) {
    const group = this.data.ruleGroups().find((g) => g.title === LEARNED_GROUP_TITLE);
    if (group) void this.router.navigate(['/courses', courseId, 'rules', `rules-${group.key}`]);
  }

  /** "Take rules from another course": open only when she asks. */
  protected readonly takingRules = signal(false);


  protected readonly sections = computed<KbSection[]>(() => {
    const rules = this.data.courseRules();
    const materials = this.data.courseMaterials();

    const myRules = rules.filter((r) => r.origin === 'teacher');
    const groups = this.data.ruleGroups();
    // A rule whose group is not on this course (a rule for every course, made
    // under a group of another course) is shown with her own rules.
    const fallback = groups.some((g) => g.key === 'own') ? 'own' : groups[0].key;
    const groupOf = (key: string | null | undefined) =>
      groups.some((g) => g.key === key) ? (key as string) : fallback;
    const webRules = rules.filter((r) => r.origin === 'web');
    const syllabus = materials.filter((m) => m.kind === 'syllabus');
    const models = materials.filter((m) => m.kind === 'model_assignment');
    const corrections = materials.filter((m) => m.kind === 'example_correction');

    return [
      ...groups.map(({ key, title }) => {
        const inGroup = myRules.filter((r) => groupOf(r.rule_group) === key);
        return {
          id: `rules-${key}`,
          groupKey: key,
          add: { of: 'rule' as const, origin: 'teacher' as const, group: key },
          title,
          meta: count(inGroup.filter((r) => r.active).length, {
            one: 'כלל פעיל אחד',
            two: 'שני כללים פעילים',
            many: '# כללים פעילים',
          }),
          addLabel: 'הוספת כלל',
          hue: 'kind-language',
          items: inGroup.map((r) => ({
            of: 'rule' as const,
            id: r.id,
            global: r.course_id === null,
            text: r.body,
            tag: 'שלי',
            note: null,
            muted: !r.active,
          })),
        };
      }),
      {
        id: 'syllabus',
        add: { of: 'material', kind: 'syllabus' },
        title: 'הסילבוס',
        meta: syllabus[0] ? `עודכן: ${monthName(syllabus[0].updated_at)}` : 'טרם הועלה',
        addLabel: 'החלפת הסילבוס',
        hue: 'kind-structure',
        items: syllabus.map((m) => ({
          of: 'material' as const,
          id: m.id,
          global: m.course_id === null,
          text: m.title,
          tag: 'מסמך',
          note: m.notes,
          muted: false,
        })),
      },
      {
        id: 'models',
        add: { of: 'material', kind: 'model_assignment' },
        title: 'עבודות לדוגמה',
        meta: count(models.length, { one: 'עבודה אחת', two: 'שתי עבודות', many: '# עבודות' }),
        addLabel: 'הוספת עבודה',
        hue: 'kind-praise',
        items: models.map((m) => ({
          of: 'material' as const,
          id: m.id,
          global: m.course_id === null,
          text: m.title,
          tag: 'עבודה',
          note: m.notes,
          muted: false,
        })),
      },
      {
        id: 'corrections',
        add: { of: 'material', kind: 'example_correction' },
        title: 'דוגמאות לתיקונים שלי',
        meta: count(corrections.length, {
          one: 'דוגמה אחת',
          two: 'שתי דוגמאות',
          many: '# דוגמאות',
        }),
        addLabel: 'הוספת דוגמה',
        hue: 'kind-content',
        items: corrections.map((m) => ({
          of: 'material' as const,
          id: m.id,
          global: m.course_id === null,
          text: m.title,
          tag: m.notes ?? 'דוגמה',
          note: null,
          muted: false,
        })),
      },
      {
        id: 'web',
        add: { of: 'rule', origin: 'web' },
        title: 'כללים כלליים מהאינטרנט',
        meta: `${count(webRules.length, { one: 'כלל אחד', two: 'שני כללים', many: '# כללים' })} · אפשר לכבות`,
        addLabel: 'עיון בכללים',
        hue: 'kind-sources',
        items: webRules.map((r) => ({
          of: 'rule' as const,
          id: r.id,
          global: r.course_id === null,
          text: r.body,
          tag: r.active ? 'פעיל' : 'כבוי',
          note: null,
          muted: !r.active,
        })),
      },
    ];
  });

  /** What the screen lists: every part, or the one that is open in this tab. */
  protected readonly shown = computed(() => {
    const only = this.section();
    return only ? this.sections().filter((s) => s.id === only) : this.sections();
  });

  // -- adding to the knowledge base -----------------------------------------
  //
  // Every one of these buttons used to do nothing at all: the markup had no
  // click handler, so the whole knowledge base was a display of records that
  // could only arrive from somewhere else.

  // -- her own groups of rules -----------------------------------------------

  protected readonly renamingGroup = signal<string | null>(null);
  protected readonly groupDraft = signal('');
  protected readonly newGroupOpen = signal(false);
  protected readonly groupError = signal<string | null>(null);

  protected startRenameGroup(key: string, title: string) {
    this.renamingGroup.set(key);
    this.groupDraft.set(title);
    this.groupError.set(null);
  }

  protected saveGroupName(key: string) {
    if (!this.data.renameRuleGroup(key, this.groupDraft())) {
      this.groupError.set('צריך שם שאינו ריק ושאין לקבוצה אחרת.');
      return;
    }
    this.renamingGroup.set(null);
    this.groupError.set(null);
  }

  protected openNewGroup() {
    this.newGroupOpen.set(true);
    this.groupDraft.set('');
    this.groupError.set(null);
  }

  protected createGroup() {
    const group = this.data.addRuleGroup(this.groupDraft());
    if (!group) {
      this.groupError.set('צריך שם שאינו ריק ושאין לקבוצה אחרת.');
      return;
    }
    this.newGroupOpen.set(false);
    this.groupError.set(null);
  }

  /** Only an empty group, and never the last one. */
  protected canRemoveGroup(section: KbSection): boolean {
    return !!section.groupKey && !section.items.length && this.data.ruleGroups().length > 1;
  }

  protected removeGroup(key: string) {
    const course = this.course();
    this.data.removeRuleGroup(key);
    // Its tab goes with it, back to whatever is open beside it.
    if (course && this.section()) this.tabs.close(`rules:${course.id}:rules-${key}`);
  }

  /** Which section's form is open. One at a time; they are all short. */
  protected readonly adding = signal<string | null>(null);
  protected readonly draftBody = signal('');
  protected readonly draftTitle = signal('');
  protected readonly addError = signal<string | null>(null);
  protected readonly readingFile = signal(false);

  // -- editing what is already here -----------------------------------------
  //
  // "add an option to delete/edit example works files rules or everything
  // else". Until now every one of these lists was write-once: a rule with a
  // typo could be switched off but never corrected, and a paper uploaded twice
  // stayed twice. Her rules reach the model verbatim, so a wrong one is not
  // cosmetic — it is an instruction being followed.

  /** Which item is open for editing, and the text as it stands. */
  /**
   * Whether what she is adding belongs to this course or to all of them.
   *
   * APA is APA everywhere she teaches. Shared rather than copied: one record,
   * so correcting it later corrects every course instead of leaving stale
   * duplicates in the ones she was not looking at.
   */
  protected readonly addForAll = signal(false);

  protected readonly editingItem = signal<string | null>(null);
  protected readonly editDraft = signal('');
  /** Named before deleting, because a list of similar lines is easy to misclick. */
  protected readonly confirmingDelete = signal<string | null>(null);

  protected startEditItem(id: string, text: string) {
    this.confirmingDelete.set(null);
    this.editDraft.set(text);
    this.editingItem.set(id);
  }

  protected cancelEditItem() {
    this.editingItem.set(null);
    this.editDraft.set('');
  }

  protected saveEditItem(of: 'rule' | 'material', id: string) {
    const text = this.editDraft().trim();
    if (!text) return;

    if (of === 'rule') this.data.editCourseRule(id, text);
    // For a material the line on screen is its title; the text the model reads
    // is edited from the same box only when there is no separate content.
    else this.data.editCourseMaterial(id, { title: text });

    this.cancelEditItem();
  }

  protected askDelete(id: string) {
    this.editingItem.set(null);
    this.confirmingDelete.set(id);
  }

  protected cancelDelete() {
    this.confirmingDelete.set(null);
  }

  protected confirmDelete(of: 'rule' | 'material', id: string) {
    if (of === 'rule') this.data.deleteCourseRule(id);
    else this.data.deleteCourseMaterial(id);

    this.confirmingDelete.set(null);
  }

  protected isAdding(id: string): boolean {
    return this.adding() === id;
  }

  protected startAdding(id: string) {
    this.adding.set(id);
    this.draftFromFile.set(false);
    this.draftBody.set('');
    this.draftTitle.set('');
    this.addError.set(null);
  }

  protected cancelAdding() {
    this.adding.set(null);
    this.addError.set(null);
  }

  /**
   * Fills the text from a Word file rather than asking her to paste it.
   *
   * A model paper is a `.docx` sitting on her desktop; retyping it is not a
   * thing anyone does. Only the text is kept — the file is read in the browser
   * and dropped, because the text is all the model ever reads.
   */
  protected async readFile(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.readingFile.set(true);
    this.addError.set(null);

    try {
      const text = await this.textOf(file);
      this.draftFromFile.set(true);
      // Appended rather than replacing: she may have typed a rule already, and
      // silently discarding it because she then reached for a file is the kind
      // of small loss nobody reports and everybody resents.
      this.draftBody.update((current) => (current.trim() ? `${current.trim()}\n${text}` : text));

      if (!this.draftTitle().trim()) {
        this.draftTitle.set(file.name.replace(/\.(docx|txt|md)$/i, ''));
      }
    } catch (error) {
      this.addError.set(error instanceof DocxError ? error.hebrew : 'לא הצלחתי לקרוא את הקובץ.');
    } finally {
      this.readingFile.set(false);
    }
  }

  /**
   * The text of whatever she picked, or a refusal that says what to do.
   *
   * `.docx` was the only thing accepted, and the file picker hid everything
   * else — so a `.doc`, a PDF or anything exported from Drive appeared greyed
   * out and unselectable, which reads as the upload being broken rather than
   * as a format she needs to convert.
   *
   * Plain text now works too, since reading it takes one line and refusing it
   * was arbitrary. Everything else is named rather than silently ignored, with
   * the specific fix said out loud: a PDF and an old `.doc` are both one
   * "save as" away from something this can read, and that is a far better
   * thing to be told than "לא הצלחתי לקרוא את הקובץ".
   */
  private async textOf(file: File): Promise<string> {
    const name = file.name.toLowerCase();

    if (name.endsWith('.docx')) return readDocxText(await file.arrayBuffer());
    if (name.endsWith('.txt') || name.endsWith('.md')) return (await file.text()).trim();

    if (name.endsWith('.doc')) {
      throw new DocxError(
        'זה קובץ Word מהפורמט הישן (.doc). אפשר לפתוח אותו ב־Word, "שמירה בשם" ולבחור .docx.',
        'legacy .doc',
      );
    }
    if (name.endsWith('.pdf')) {
      throw new DocxError(
        'אני יודעת לקרוא קובצי Word (.docx) וטקסט, לא PDF. אפשר לפתוח את ה־PDF ב־Word ולשמור כ־.docx, או להעתיק את הטקסט לכאן.',
        'pdf',
      );
    }

    throw new DocxError(
      'אני יודעת לקרוא קובצי Word (.docx) וקובצי טקסט. אפשר גם פשוט להעתיק את הטקסט לתיבה למעלה.',
      `unsupported: ${name}`,
    );
  }

  /**
   * How many rules a loaded file would become.
   *
   * Shown before she saves, because "one rule" and "forty rules" look
   * identical in a textarea and are very different things to have added.
   */
  /**
   * What she types or pastes is one rule, however many lines it runs to. A
   * file is a list she already keeps, so each of its lines is a rule.
   */
  private readonly draftFromFile = signal(false);
  protected readonly loadedList = this.draftFromFile.asReadonly();

  protected readonly draftRuleCount = computed(
    () =>
      this.draftBody()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean).length,
  );

  protected save(section: KbSection) {
    const scope = this.addForAll() ? 'all' : 'course';
    const written =
      section.add.of === 'rule'
        ? this.draftFromFile()
          ? this.data.addCourseRules(
              sectionRuleKind(section.id),
              this.draftBody(),
              section.add.origin,
              scope,
              section.add.group,
            )
          : this.data.addCourseRule(
              sectionRuleKind(section.id),
              this.draftBody(),
              section.add.origin,
              scope,
              section.add.group,
            )
        : this.data.addCourseMaterial(
            section.add.kind,
            this.draftTitle(),
            this.draftBody(),
            undefined,
            scope,
          );

    if (!written) {
      this.addError.set(
        section.add.of === 'rule'
          ? 'צריך לכתוב את הכלל, וצריך קורס פתוח.'
          : 'צריך שם וגם תוכן — בלי טקסט אין מה לקרוא.',
      );
      return;
    }

    this.adding.set(null);
    this.draftBody.set('');
    this.draftTitle.set('');
    this.addForAll.set(false);
    this.addError.set(null);
  }
}

/**
 * Which kind a rule written in a given section is.
 *
 * `other` for the general ones: they are conventions rather than rules about a
 * particular thing, and filing them under a specific kind would put them in
 * the prompt under a heading she never chose.
 */
function sectionRuleKind(sectionId: string): 'language' | 'other' {
  return sectionId.startsWith('rules') ? 'language' : 'other';
}

function monthName(iso: string): string {
  return dualDateText(iso) ?? '';
}

const LIST_ITEM = /^(?:[-–—•*·]|\d{1,2}[.)]|[א-ת][.)])\s/;

export function flowText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const last = out[out.length - 1];
    if (!line) {
      if (last !== undefined && last !== '') out.push('');
    } else if (last === undefined || last === '' || LIST_ITEM.test(line)) {
      out.push(line);
    } else {
      out[out.length - 1] = `${last} ${line}`;
    }
  }
  while (out[out.length - 1] === '') out.pop();
  return out.join('\n');
}
