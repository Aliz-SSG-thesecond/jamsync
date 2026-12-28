/**
 * Folder walker for Android Storage Access Framework URIs (and tests).
 * Pure: the directory reader and audio-name predicate are injected.
 */

export interface FolderAudioEntry {
  uri: string;
  name: string;
}

export interface FolderWalkerDeps {
  readDirectory(uri: string): Promise<string[]>;
  isSupportedFile(name: string): boolean;
  maxDepth?: number;
  maxEntries?: number;
}

export function fileNameFromUri(uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  const last = clean.split('/').pop() ?? 'Untitled';
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // Keep the raw segment when it is not valid percent-encoding.
  }
  const tail = decoded.split(/[\\/]/).pop() ?? decoded;
  const colon = tail.lastIndexOf(':');
  return (colon >= 0 ? tail.slice(colon + 1) : tail) || 'Untitled';
}

/**
 * Depth-first folder traversal. Directories are discovered by attempting to
 * list an entry that is not a supported audio file; errors listing a child are
 * treated as "not a readable folder" and skipped. Traversal order is
 * deterministic (sorted by name) and bounded by depth/entry limits.
 */
export async function collectFolderAudio(
  rootUri: string,
  deps: FolderWalkerDeps,
): Promise<FolderAudioEntry[]> {
  const maxDepth = deps.maxDepth ?? 8;
  const maxEntries = deps.maxEntries ?? 2000;
  const results: FolderAudioEntry[] = [];
  const visited = new Set<string>();
  let scanned = 0;
  let stopped = false;

  const visit = async (dirUri: string, depth: number): Promise<void> => {
    if (stopped || depth > maxDepth || visited.has(dirUri)) return;
    visited.add(dirUri);
    let children: string[];
    try {
      children = await deps.readDirectory(dirUri);
    } catch (error) {
      if (depth === 0) throw error;
      return;
    }
    const sorted = [...children].sort((a, b) => fileNameFromUri(a).localeCompare(fileNameFromUri(b)));
    for (const childUri of sorted) {
      const name = fileNameFromUri(childUri);
      if (scanned >= maxEntries) {
        stopped = true;
        return;
      }
      scanned += 1;
      if (deps.isSupportedFile(name)) {
        results.push({ uri: childUri, name });
        continue;
      }
      if (depth < maxDepth) {
        await visit(childUri, depth + 1);
        if (stopped) return;
      }
    }
  };

  await visit(rootUri, 0);
  return results;
}
