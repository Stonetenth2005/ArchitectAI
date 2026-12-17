import {
  AudioModule,
  RecordingPresets,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { File } from 'expo-file-system';
import { useCallback, useState } from 'react';
import { Platform } from 'react-native';

import { extractRequirementsFromAudio, type ExtractedRequirements } from '@/services/planApi';

// HIGH_QUALITY records AAC in an .m4a container on iOS/Android and WebM in browsers.
const MIME_TYPE = Platform.OS === 'web' ? 'audio/webm' : 'audio/m4a';

async function readAsBase64(uri: string): Promise<string> {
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

const messageOf = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

export function useVoiceRecorder() {
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const { isRecording, durationMillis } = useAudioRecorderState(recorder);
  const [isExtracting, setIsExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Asks for the microphone (if needed) and starts recording. */
  const startRecording = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) {
        setError(
          permission.canAskAgain
            ? 'Microphone permission is needed to record.'
            : 'Microphone access is blocked. Enable it for Expo Go in your device settings.'
        );
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
    } catch (err) {
      setError(messageOf(err, 'Could not start recording.'));
    }
  }, [recorder]);

  /**
   * Stops recording, converts the file to Base64, and sends it to the backend.
   * Resolves to the extracted requirements, or null (with `error` set) on failure.
   */
  const stopAndExtract = useCallback(async (): Promise<ExtractedRequirements | null> => {
    setError(null);
    setIsExtracting(true);
    try {
      await recorder.stop();
      const uri = recorder.uri;
      if (!uri) throw new Error('No recording was captured.');

      const audioBase64 = await readAsBase64(uri);
      if (!audioBase64) throw new Error('The recording was empty.');

      return await extractRequirementsFromAudio(audioBase64, MIME_TYPE);
    } catch (err) {
      setError(messageOf(err, 'Something went wrong.'));
      return null;
    } finally {
      setIsExtracting(false);
      // Hand the audio session back so other audio plays through the main speaker again.
      await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    }
  }, [recorder]);

  return { isRecording, isExtracting, durationMillis, startRecording, stopAndExtract, error };
}
