// v0.8.5: a message is one row, everywhere: IM, a session, a bot's page, a side chat. It is drawn by
// chat-ui's MessageRow and laid out by its sheet; nobody writes the grid a second time.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const files = (dir: string, ending: RegExp) => readdirSync(dir, { recursive: true, encoding: 'utf8' })
  .filter(name => ending.test(name)).map(name => `${dir}/${name}`);
const code = (path: string) => readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('one message row', () => {
  it('only its own component writes the parts of the grid', () => {
    const writes = [...files('src', /\.tsx?$/), ...files('../chat-ui/src', /\.tsx?$/)]
      .filter(path => /["'`\s](cv-gut|cv-gut-time|cv-hd|cv-day|cv-daybox|cv-threadlink|cv-tl-say)["'`\s]/.test(code(path)));
    expect(writes).toEqual(['../chat-ui/src/message-row.tsx']);
  });

  it('only its own sheet lays them out; a skin may only colour them', () => {
    const PART = /\.(cv-gut|cv-gut-time|cv-hd|cv-day|cv-daybox|cv-threadlink|cv-tl-say)\b(?!\s*\+)/;
    const LAYOUT = /(^|[;\s])(display|position|width|height|margin|padding|gap|flex|grid|top|font-size|line-height)[\w-]*\s*:/;
    const lays = [...files('src', /\.css$/), ...files('../chat-ui/styles', /\.css$/)]
      .filter(path => [...code(path).matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, selector, body]) => PART.test(selector!) && LAYOUT.test(body!)));
    expect(lays).toEqual(['../chat-ui/styles/message-row.css']);
  });
});
