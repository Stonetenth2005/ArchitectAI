import { File } from 'expo-file-system';
import { Platform } from 'react-native';

/** The whole recording as Base64, for the endpoints that take the audio inline. */
export async function readAudioAsBase64(uri: string): Promise<string> {
  if (Platform.OS !== 'web') {
    return new File(uri).base64();
  }
  // On web the recording is a blob: URL, which expo-file-system cannot open.
  const blob = await (await fetch(uri)).blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onloadend = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(blob);
  });
}

/**
 * PUTs the recording to `url` as the raw request body and resolves to the HTTP status.
 * On a phone the file is streamed from disk by native code, so it is never held in JS memory.
 * Rejects only if the request could not be made at all (no connection, or `signal` aborted).
 */
export async function uploadAudioFile(uri: string, url: string, mimeType: string, signal?: AbortSignal): Promise<number> {
  const headers = { 'Content-Type': mimeType };
  if (Platform.OS !== 'web') {
    // Binary content (the file as the body) is the default upload type.
    const result = await new File(uri).upload(url, { httpMethod: 'PUT', headers, signal });
    return result.status;
  }
  const blob = await (await fetch(uri)).blob();
  return (await fetch(url, { method: 'PUT', headers, body: blob, signal })).status;
}
