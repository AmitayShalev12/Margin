import { Injectable, inject } from '@angular/core';

import { DOCX_MIME, DriveError } from './drive-api';
import { DriveFile } from './drive-types';
import { GoogleDriveAuth } from './google-auth';

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

/** On every copy Margin makes: which paper it is of, and which round's notes are in it. */
export const NOTES_FOR = 'marginNotesFor';
export const NOTES_ROUND = 'marginNotesRound';
/** The checksum of what Margin wrote. While Drive's own agrees, nobody has worked in the copy. */
const NOTES_HASH = 'marginNotesHash';

/** Text and file bytes, one after the other, as an upload carries them. */
function joined(parts: (string | Uint8Array)[]): ArrayBuffer {
  const bytes = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
  const all = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of bytes) {
    all.set(b, at);
    at += b.length;
  }
  return all.buffer;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The only two writes this class may make: a new file that carries the mark,
 * and new contents for a file that was just read and carries it too.
 *
 * `DriveApi` refuses anything but comments, because the app holds the full
 * `drive` scope over students' papers. This sits beside it with a rule as
 * strict: a file without Margin's own mark cannot be written, so no student's
 * paper can be, whatever is passed in.
 */
export function mayWriteCopy(target: DriveFile | null, properties: Record<string, string>): boolean {
  if (!properties[NOTES_FOR]) return false;
  return !target || target.appProperties?.[NOTES_FOR] === properties[NOTES_FOR];
}

/** The copies of papers, with her notes in them, that Margin keeps in students' folders. */
@Injectable({ providedIn: 'root' })
export class NotesCopyDrive {
  private readonly auth = inject(GoogleDriveAuth);

  /** The name on her Google account, to sign the notes with. */
  async accountName(): Promise<string> {
    const about = await this.json<{ user?: { displayName?: string } }>(
      'https://www.googleapis.com/drive/v3/about?fields=user(displayName)',
    );
    return about.user?.displayName ?? '';
  }

  /** The folder a paper sits in, when her account can see it. */
  async folderOf(fileId: string): Promise<string | null> {
    const file = await this.json<{ parents?: string[] }>(
      `${FILES}/${encodeURIComponent(fileId)}?fields=parents&supportsAllDrives=true`,
    );
    return file.parents?.[0] ?? null;
  }

  /** A Google Doc as a Word file. */
  async exportDocx(fileId: string): Promise<ArrayBuffer> {
    const params = new URLSearchParams({ mimeType: DOCX_MIME });
    return (await this.send(`${FILES}/${encodeURIComponent(fileId)}/export?${params}`)).arrayBuffer();
  }

  /**
   * This round's copy, if there is one nobody has worked in.
   *
   * A copy somebody has edited holds the student's corrections, or something
   * the teacher added by hand. It is never written over: the notes then go
   * into another copy beside it.
   */
  async untouchedCopy(paperId: string, round: number): Promise<DriveFile | null> {
    const params = new URLSearchParams({
      q: `appProperties has { key='${NOTES_FOR}' and value='${paperId}' } and trashed = false`,
      fields: 'files(id,name,webViewLink,appProperties,sha256Checksum)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const { files } = await this.json<{ files?: DriveFile[] }>(`${FILES}?${params}`);
    return (
      files?.find(
        (f) =>
          f.appProperties?.[NOTES_ROUND] === String(round) &&
          !!f.sha256Checksum &&
          f.appProperties[NOTES_HASH] === f.sha256Checksum,
      ) ?? null
    );
  }

  /** Writes the copy: over `target` when given, else as a new file in the folder. */
  async save(copy: {
    paperId: string;
    round: number;
    name: string;
    folder: string;
    bytes: Uint8Array;
    target: DriveFile | null;
  }): Promise<DriveFile> {
    const appProperties = {
      [NOTES_FOR]: copy.paperId,
      [NOTES_ROUND]: String(copy.round),
      [NOTES_HASH]: await sha256(copy.bytes),
    };
    if (!mayWriteCopy(copy.target, appProperties)) throw new Error('Refusing to write an unmarked file');

    const metadata = copy.target
      ? { name: copy.name, appProperties }
      : { name: copy.name, mimeType: DOCX_MIME, parents: [copy.folder], appProperties };
    const boundary = `margin-${crypto.randomUUID()}`;
    const body = joined([
      `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      `--${boundary}\r\ncontent-type: ${DOCX_MIME}\r\n\r\n`,
      copy.bytes,
      `\r\n--${boundary}--`,
    ]);
    const id = copy.target ? `/${encodeURIComponent(copy.target.id)}` : '';
    const response = await this.send(
      `${UPLOAD}${id}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink`,
      {
        method: copy.target ? 'PATCH' : 'POST',
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      },
    );
    return (await response.json()) as DriveFile;
  }

  private async json<T>(url: string): Promise<T> {
    return (await (await this.send(url)).json()) as T;
  }

  private async send(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.auth.accessToken();
    if (!token) throw new DriveError('unauthorized', 'No Drive access token');
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      });
    } catch (cause) {
      throw new DriveError('network', String(cause));
    }
    if (response.ok) return response;
    if (response.status === 401) this.auth.invalidate();
    const body = await response.text().catch(() => '');
    throw new DriveError(
      response.status === 401
        ? 'unauthorized'
        : response.status === 403
          ? /scope/i.test(body)
            ? 'insufficient_scope'
            : 'forbidden'
          : response.status === 404
            ? 'not_found'
            : 'unknown',
      `Drive request failed (${response.status}) ${body.slice(0, 300)}`,
      response.status,
    );
  }
}
