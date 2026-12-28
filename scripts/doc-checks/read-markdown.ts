import { readFileSync } from 'node:fs';

/**
 * Compare and parse repository text independently of Git's checkout line endings: a Markdown page, and a file the page
 * quotes, such as a shipped driver definition.
 */
export function readMarkdown(file: string): string {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}
