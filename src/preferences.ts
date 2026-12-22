export type UiThemePreference = 'dark' | 'system' | 'high-contrast';

export interface UiPreferences {
  theme: UiThemePreference;
  compactMode: boolean;
  reduceMotion: boolean;
  notifyOnComplete: boolean;
  autoExpandTechnicalDetails: boolean;
}

export const UI_PREFERENCES_STORAGE_KEY = 'picoctf_ui_preferences';

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  theme: 'dark',
  compactMode: false,
  reduceMotion: false,
  notifyOnComplete: true,
  autoExpandTechnicalDetails: false,
};

/**
 * Reads strictly non-secret UI display preferences from localStorage.
 * Credentials, API keys, and passwords are never stored here.
 */
export function loadUiPreferences(): UiPreferences {
  if (typeof window === 'undefined') {
    return DEFAULT_UI_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(UI_PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_UI_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UiPreferences>;
    const theme: UiThemePreference =
      parsed.theme === 'dark' || parsed.theme === 'system' || parsed.theme === 'high-contrast'
        ? parsed.theme
        : DEFAULT_UI_PREFERENCES.theme;
    return {
      theme,
      compactMode: typeof parsed.compactMode === 'boolean' ? parsed.compactMode : false,
      reduceMotion: typeof parsed.reduceMotion === 'boolean' ? parsed.reduceMotion : false,
      notifyOnComplete:
        typeof parsed.notifyOnComplete === 'boolean' ? parsed.notifyOnComplete : true,
      autoExpandTechnicalDetails:
        typeof parsed.autoExpandTechnicalDetails === 'boolean'
          ? parsed.autoExpandTechnicalDetails
          : false,
    };
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

export function saveUiPreferences(prefs: UiPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        theme: prefs.theme,
        compactMode: prefs.compactMode,
        reduceMotion: prefs.reduceMotion,
        notifyOnComplete: prefs.notifyOnComplete,
        autoExpandTechnicalDetails: prefs.autoExpandTechnicalDetails,
      })
    );
  } catch {
    // Ignore storage quota / privacy-mode errors
  }
}
