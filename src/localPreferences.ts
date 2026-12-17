/**
 * Device-Local UI Preferences
 *
 * Stores display preferences that may differ between devices. Data lives under
 * /translate-local/, outside the cloud-synced /translate/ root, so these values
 * are never uploaded, restored, or included in sessions or Config.
 */

import { readLocalAppPreference, writeLocalAppPreference } from './opfs';

const DISPLAY_PREFERENCE_KEY: string = 'display.json';

/**
 * Named reading text size steps. CSS maps these ids to numeric scale factors.
 */
export type ReadingTextSize = 'x-small' | 'small' | 'default' | 'large' | 'x-large' | '2x-large' | '3x-large';

/**
 * Persisted device-local display preferences.
 */
export interface LocalDisplayPreferences {
    readingTextSize: ReadingTextSize;
}

/**
 * Default display preferences used before the file is read or when it is invalid.
 */
const DEFAULT_LOCAL_DISPLAY_PREFERENCES: LocalDisplayPreferences = {
    readingTextSize: 'default'
};

/**
 * Current in-memory display preferences.
 */
let currentDisplayPreferences: LocalDisplayPreferences = {
    readingTextSize: DEFAULT_LOCAL_DISPLAY_PREFERENCES.readingTextSize
};

/**
 * Checks whether an unknown value is a valid reading text size step id.
 * @param {unknown} value - Value to validate
 * @returns {boolean} True when the value is a supported step id
 */
export function isReadingTextSize(value: unknown): value is ReadingTextSize {
    return value === 'x-small'
        || value === 'small'
        || value === 'default'
        || value === 'large'
        || value === 'x-large'
        || value === '2x-large'
        || value === '3x-large';
}

/**
 * Parses serialized display preferences, falling back per field to defaults.
 * @param {string | null} raw - Serialized JSON or null when no file exists
 * @returns {LocalDisplayPreferences} Validated display preferences
 */
function parseLocalDisplayPreferences(raw: string | null): LocalDisplayPreferences {
    if (!raw) {
        return { readingTextSize: DEFAULT_LOCAL_DISPLAY_PREFERENCES.readingTextSize };
    }

    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) {
            return { readingTextSize: DEFAULT_LOCAL_DISPLAY_PREFERENCES.readingTextSize };
        }
        const candidate = (parsed as { readingTextSize?: unknown }).readingTextSize;
        if (isReadingTextSize(candidate)) {
            return { readingTextSize: candidate };
        }
    } catch {
        // Malformed JSON falls through to the default.
    }

    return { readingTextSize: DEFAULT_LOCAL_DISPLAY_PREFERENCES.readingTextSize };
}

/**
 * Applies a validated reading text size to the document root for CSS.
 * @param {ReadingTextSize} value - Size step id to apply
 * @returns {void}
 */
function applyReadingTextSize(value: ReadingTextSize): void {
    document.documentElement.dataset.readingTextSize = value;
}

/**
 * Loads device-local preferences and applies them to the document.
 * Missing, invalid, or unreadable preferences resolve to defaults without stopping startup.
 * @returns {Promise<void>}
 */
export async function initLocalPreferences(): Promise<void> {
    let raw: string | null = null;
    try {
        raw = await readLocalAppPreference(DISPLAY_PREFERENCE_KEY);
    } catch (error) {
        console.warn('[localPreferences] Failed to read local preferences; using defaults', error);
    }
    currentDisplayPreferences = parseLocalDisplayPreferences(raw);
    applyReadingTextSize(currentDisplayPreferences.readingTextSize);
}

/**
 * Gets the current reading text size step id.
 * @returns {ReadingTextSize} Current step id
 */
export function getReadingTextSize(): ReadingTextSize {
    return currentDisplayPreferences.readingTextSize;
}

/**
 * Persists a new reading text size and applies it after the write succeeds.
 * @param {ReadingTextSize} value - Size step id to store and apply
 * @returns {Promise<void>}
 * @throws {Error} If the value is invalid or the local preference cannot be written
 */
export async function setReadingTextSize(value: ReadingTextSize): Promise<void> {
    if (!isReadingTextSize(value)) {
        throw new Error('Invalid reading text size');
    }

    const nextPreferences: LocalDisplayPreferences = {
        readingTextSize: value
    };
    await writeLocalAppPreference(DISPLAY_PREFERENCE_KEY, JSON.stringify(nextPreferences, null, 2));
    currentDisplayPreferences = nextPreferences;
    applyReadingTextSize(value);
}
