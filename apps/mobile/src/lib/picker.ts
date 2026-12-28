import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';

import { isSupportedAudioName } from './files';
import { collectFolderAudio, fileNameFromUri } from './folderImport';
import type { ImportSource } from './importQueue';

export interface PickedAudioSources {
  sources: ImportSource[];
  skippedUnsupported: number;
}

/** Multi-select audio picker (works on both iOS and Android). */
export async function pickAudioFiles(): Promise<PickedAudioSources | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: 'audio/*',
    multiple: true,
    copyToCacheDirectory: true,
  });
  if (result.canceled || result.assets.length === 0) return null;
  const seen = new Set<string>();
  const sources: ImportSource[] = [];
  let skippedUnsupported = 0;
  for (const asset of result.assets) {
    if (seen.has(asset.uri)) continue;
    seen.add(asset.uri);
    const name = asset.name || fileNameFromUri(asset.uri);
    if (!isSupportedAudioName(name) && !(asset.mimeType ?? '').startsWith('audio/')) {
      skippedUnsupported += 1;
      continue;
    }
    sources.push({ id: asset.uri, uri: asset.uri, name });
  }
  return { sources, skippedUnsupported };
}

/**
 * Folder picker. Android uses the Storage Access Framework directory picker
 * and walks nested folders. iOS has no folder picker in expo-document-picker,
 * so callers fall back to multi-file selection.
 */
export async function pickAudioFolder(): Promise<PickedAudioSources | null> {
  if (Platform.OS !== 'android') return null;
  const permission = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!permission.granted || !permission.directoryUri) return null;
  const entries = await collectFolderAudio(permission.directoryUri, {
    readDirectory: (uri) => FileSystem.StorageAccessFramework.readDirectoryAsync(uri),
    isSupportedFile: isSupportedAudioName,
  });
  const seen = new Set<string>();
  const sources: ImportSource[] = [];
  for (const entry of entries) {
    if (seen.has(entry.uri)) continue;
    seen.add(entry.uri);
    sources.push({ id: entry.uri, uri: entry.uri, name: entry.name });
  }
  return { sources, skippedUnsupported: 0 };
}

export function supportsFolderImport(): boolean {
  return Platform.OS === 'android';
}
