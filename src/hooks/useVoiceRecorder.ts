import {
  AudioModule,
  RecordingPresets,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { useCallback, useState } from 'react';
import { Platform } from 'react-native';

import type { AudioInput, AudioMimeType } from '@/services/api';
import { readAudioAsBase64 } from '@/services/audioFile';

// HIGH_QUALITY records AAC in an .m4a container on iOS/Android and WebM in browsers.
const MIME_TYPE: AudioMimeType = Platform.OS === 'web' ? 'audio/webm' : 'audio/m4a';

/** A finished recording, still on disk (a file: URI on a phone, a blob: URL in a browser). */
export type Recording = {
  uri: string;
  mimeType: AudioMimeType;
};

/** Reads a recording into memory, for the endpoints that take the audio inline. */
export async function recordingToAudioInput(recording: Recording): Promise<AudioInput> {
  const audioBase64 = await readAudioAsBase64(recording.uri);
  if (!audioBase64) throw new Error('The recording was empty.');
  return { audioBase64, mimeType: recording.mimeType };
}

const messageOf = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

/**
 * Microphone recording for the whole screen. Use ONE instance and share it between the
 * buttons that record: only one recording can be in progress at a time.
 */
export function useVoiceRecorder() {
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const { isRecording, durationMillis } = useAudioRecorderState(recorder);
  const [error, setError] = useState<string | null>(null);

  /** Asks for the microphone (if needed) and starts recording. Resolves to whether it started. */
  const startRecording = useCallback(async (): Promise<boolean> => {
    setError(null);
    try {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) {
        setError(
          permission.canAskAgain
            ? 'Microphone permission is needed to record.'
            : 'Microphone access is blocked. Enable it for Expo Go in your device settings.'
        );
        return false;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      return true;
    } catch (err) {
      setError(messageOf(err, 'Could not start recording.'));
      return false;
    }
  }, [recorder]);

  /** Stops recording and returns where the audio is, or null (with `error` set) on failure. */
  const stopRecording = useCallback(async (): Promise<Recording | null> => {
    setError(null);
    try {
      await recorder.stop();
      const uri = recorder.uri;
      if (!uri) throw new Error('No recording was captured.');

      return { uri, mimeType: MIME_TYPE };
    } catch (err) {
      setError(messageOf(err, 'Could not save the recording.'));
      return null;
    } finally {
      // Hand the audio session back so other audio plays through the main speaker again.
      await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    }
  }, [recorder]);

  /** Abandons a recording in progress, if any. */
  const cancelRecording = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      if (recorder.isRecording) await recorder.stop();
      await setAudioModeAsync({ allowsRecording: false });
    } catch {
      // Nothing to clean up.
    }
  }, [recorder]);

  const clearError = useCallback(() => setError(null), []);

  return { isRecording, durationMillis, error, startRecording, stopRecording, cancelRecording, clearError };
}

export type VoiceRecorder = ReturnType<typeof useVoiceRecorder>;
