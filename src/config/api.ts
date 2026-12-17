import Constants from 'expo-constants';

/**
 * 👉 Replace this with your laptop's Wi-Fi IPv4 address to test on a physical phone in Expo Go.
 *    Find it by running `ipconfig` on Windows and reading "IPv4 Address" under
 *    "Wireless LAN adapter Wi-Fi", e.g. '192.168.1.42'.
 *
 * If you leave the placeholder, the app falls back to the address Expo Go loaded the JS
 * bundle from (normally the same laptop), and finally to localhost (web / iOS simulator).
 */
const LAPTOP_LOCAL_IP: string = 'YOUR_LAPTOP_LOCAL_IP';

/** Must match PORT in backend/.env. */
const API_PORT = 5000;

function resolveHost(): string {
  if (LAPTOP_LOCAL_IP !== 'YOUR_LAPTOP_LOCAL_IP' && LAPTOP_LOCAL_IP.trim()) {
    return LAPTOP_LOCAL_IP.trim();
  }
  return Constants.expoConfig?.hostUri?.split(':')[0] ?? 'localhost';
}

export const API_BASE_URL = `http://${resolveHost()}:${API_PORT}`;
