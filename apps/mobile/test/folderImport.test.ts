import { describe, expect, it } from 'vitest';

import { collectFolderAudio, fileNameFromUri } from '../src/lib/folderImport';

describe('collectFolderAudio', () => {
  it('walks nested folders in sorted order and keeps supported audio only', async () => {
    const tree: Record<string, string[]> = {
      'content://tree/root': [
        'content://tree/root/b.mp3',
        'content://tree/root/notes.txt',
        'content://tree/root/Sub',
        'content://tree/root/a.flac',
      ],
      'content://tree/root/Sub': [
        'content://tree/root/Sub/z.m4a',
        'content://tree/root/Sub/Deep',
        'content://tree/root/Sub/c.WAV',
      ],
      'content://tree/root/Sub/Deep': ['content://tree/root/Sub/Deep/d.ogg'],
      'content://tree/root/notes.txt': [],
    };
    const calls: string[] = [];
    const entries = await collectFolderAudio('content://tree/root', {
      readDirectory: async (uri) => {
        calls.push(uri);
        if (uri in tree) return tree[uri]!;
        const error = new Error('not a directory');
        error.name = 'NotADirectory';
        throw error;
      },
      isSupportedFile: (name) => /\.(mp3|m4a|flac|wav|ogg)$/i.test(name),
    });
    expect(entries.map((entry) => entry.name)).toEqual([
      'a.flac',
      'b.mp3',
      'c.WAV',
      'd.ogg',
      'z.m4a',
    ]);
    expect(entries.map((entry) => entry.uri)).toEqual([
      'content://tree/root/a.flac',
      'content://tree/root/b.mp3',
      'content://tree/root/Sub/c.WAV',
      'content://tree/root/Sub/Deep/d.ogg',
      'content://tree/root/Sub/z.m4a',
    ]);
    expect(calls[0]).toBe('content://tree/root');
  });

  it('surfaces the root listing error but skips unreadable children', async () => {
    await expect(
      collectFolderAudio('content://tree/missing', {
        readDirectory: async () => {
          throw new Error('permission denied');
        },
        isSupportedFile: () => true,
      }),
    ).rejects.toThrow('permission denied');

    const entries = await collectFolderAudio('content://tree/root', {
      readDirectory: async (uri) => {
        if (uri === 'content://tree/root') {
          return ['content://tree/root/ok.mp3', 'content://tree/root/broken'];
        }
        throw new Error('unreadable');
      },
      isSupportedFile: (name) => name.endsWith('.mp3'),
    });
    expect(entries.map((entry) => entry.name)).toEqual(['ok.mp3']);
  });

  it('respects entry and depth limits and avoids cycles', async () => {
    const entries = await collectFolderAudio('content://tree/root', {
      maxDepth: 1,
      maxEntries: 2,
      readDirectory: async (uri) =>
        uri === 'content://tree/root'
          ? [
              'content://tree/root/one.mp3',
              'content://tree/root/two.mp3',
              'content://tree/root/three.mp3',
            ]
          : [],
      isSupportedFile: (name) => name.endsWith('.mp3'),
    });
    expect(entries.map((entry) => entry.name)).toEqual(['one.mp3', 'three.mp3']);
  });

  it('counts non-audio files and directories toward the entry budget', async () => {
    const listed: string[] = [];
    const entries = await collectFolderAudio('content://tree/root', {
      maxEntries: 3,
      readDirectory: async (uri) => {
        listed.push(uri);
        if (uri !== 'content://tree/root') throw new Error('not a directory');
        return [
          'content://tree/root/a.txt',
          'content://tree/root/b.txt',
          'content://tree/root/c.mp3',
          'content://tree/root/d.mp3',
          'content://tree/root/sub',
        ];
      },
      isSupportedFile: (name) => name.endsWith('.mp3'),
    });
    expect(entries.map((entry) => entry.name)).toEqual(['c.mp3']);
    expect(listed).toEqual([
      'content://tree/root',
      'content://tree/root/a.txt',
      'content://tree/root/b.txt',
    ]);
  });

  it('extracts names from document ids and encoded uris', () => {
    expect(fileNameFromUri('content://tree/root/document/primary%3AMusic%2FSong%20One.mp3')).toBe(
      'Song One.mp3',
    );
    expect(fileNameFromUri('file:///tmp/plain.flac')).toBe('plain.flac');
  });
});
