import { useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { create } from 'zustand';

const STORAGE_KEY = 'solid-connect:biometric-lock-enabled';

/** Device-local preference, same pattern as recently-viewed providers -
 * never synced, since it's meaningless on any device but this one. */
async function readEnabled(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(STORAGE_KEY)) === 'true';
  } catch {
    return false;
  }
}

async function writeEnabled(value: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, value ? 'true' : 'false');
  } catch {
    // best-effort
  }
}

/** Shared by the lock screen and the settings toggle, so a change applies at once. */
const useLockStore = create<{ enabled: boolean; available: boolean; loaded: boolean }>(() => ({
  enabled: false,
  available: false,
  loaded: false,
}));

let loading: Promise<void> | null = null;

async function load(): Promise<void> {
  try {
    const [hasHardware, isEnrolled, storedEnabled] = await Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      readEnabled(),
    ]);
    const available = hasHardware && isEnrolled;
    useLockStore.setState({ available, enabled: available && storedEnabled, loaded: true });
  } catch {
    useLockStore.setState({ loaded: true });
  }
}

/**
 * Hardware capability plus the person's own on/off choice for locking the
 * app behind Face ID / Touch ID / fingerprint. `available` reflects the
 * device (has a sensor and has something enrolled) - the toggle in
 * Account Security is hidden entirely when this is false. `enabled` is only
 * ever true when the person turned it on and authenticated once to confirm
 * it (see AccountSecurityScreen), so a stale AsyncStorage flag can never
 * lock someone out of an app with no working biometrics.
 */
export function useBiometricLockPreference() {
  const { enabled, available, loaded } = useLockStore();

  useEffect(() => {
    loading ??= load();
  }, []);

  async function setEnabled(value: boolean) {
    useLockStore.setState({ enabled: value });
    await writeEnabled(value);
  }

  return { enabled, available, loaded, setEnabled };
}

/** One authentication prompt, boiled down to a boolean - used both by the
 * settings toggle (confirm before turning on) and the app lock screen. */
export async function authenticateWithBiometrics(promptMessage: string): Promise<boolean> {
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage,
      cancelLabel: 'Cancel',
      disableDeviceFallback: false,
    });
    return result.success;
  } catch {
    return false;
  }
}
