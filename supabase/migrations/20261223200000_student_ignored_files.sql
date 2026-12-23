-- ===========================================================================
-- Drive files she removed from a student's papers.
--
-- A wrong file (an article, somebody's dissertation) stays in the student's
-- Drive folder after she removes it here, and the next sync would bring it
-- back. The list says which files not to take: [{ "id": ..., "name": ... }].
-- ===========================================================================

alter table public.students
  add column if not exists ignored_files jsonb;

comment on column public.students.ignored_files is
  'Drive files the teacher removed from this student''s papers, as [{id, name}]. The sync skips them until she takes one back.';
