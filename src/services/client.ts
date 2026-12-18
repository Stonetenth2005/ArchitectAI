import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const CLIENT_ID_KEY = 'architectai_client_id';

let cached: string | null = null;
let pending: Promise<string> | null = null;

// expo-secure-store has no web implementation, so the browser build falls back to AsyncStorage.
const store =
  Platform.OS === 'web'
    ? { get: (key: string) => AsyncStorage.getItem(key), set: (key: string, value: string) => AsyncStorage.setItem(key, value) }
    : { get: (key: string) => SecureStore.getItemAsync(key), set: (key: string, value: string) => SecureStore.setItemAsync(key, value) };

/**
 * The anonymous ID that owns this device's plans on the backend (sent as `x-client-id`).
 * Created once, kept in the device's secure storage, and cached in memory afterwards.
 */
export function getOrCreateClientId(): Promise<string> {
  if (cached) return Promise.resolve(cached);

  // Share one lookup between concurrent callers so two IDs are never generated at once.
  pending ??= (async () => {
    let id: string | null = null;
    try {
      id = await store.get(CLIENT_ID_KEY);
    } catch {
      // Unreadable storage: fall through and create a fresh ID.
    }
    if (!id) {
      id = Crypto.randomUUID();
      try {
        await store.set(CLIENT_ID_KEY, id);
      } catch {
        // Could not persist; the ID still works until the app restarts.
      }
    }
    cached = id;
    return id;
  })();

  return pending;
}
