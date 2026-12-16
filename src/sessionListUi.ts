/**
 * Shared DOM helpers for session selectors and archived-session header controls.
 */
import type { TranslationSession } from './types/session';

/**
 * Splits sessions into active and archived lists.
 * @param {TranslationSession[]} sessions - All sessions
 * @returns {{ active: TranslationSession[]; archived: TranslationSession[] }} Partitioned sessions
 */
export function partitionSessions(sessions: TranslationSession[]): { active: TranslationSession[]; archived: TranslationSession[] } {
    const active: TranslationSession[] = [];
    const archived: TranslationSession[] = [];
    for (const session of sessions) {
        if (session.id !== 'default' && session.archived) {
            archived.push(session);
        } else {
            active.push(session);
        }
    }
    return { active, archived };
}

/**
 * Populates a session selector with active sessions only.
 * When the current session is archived, a non-session placeholder is selected instead.
 * @param {HTMLSelectElement} selector - Selector element to populate
 * @param {TranslationSession[]} sessions - All sessions
 * @param {string} currentSessionId - Current session id
 * @returns {boolean} True when the current session is archived
 */
export function populateActiveSessionSelector(selector: HTMLSelectElement, sessions: TranslationSession[], currentSessionId: string): boolean {
    const { active } = partitionSessions(sessions);
    const currentSession = sessions.find(function(session: TranslationSession): boolean {
        return session.id === currentSessionId;
    });
    const currentArchived = Boolean(currentSession && currentSession.id !== 'default' && currentSession.archived);

    selector.innerHTML = '';
    if (currentArchived) {
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Switch conversation...';
        selector.appendChild(placeholder);
    }

    for (const session of active) {
        const option = document.createElement('option');
        option.value = session.id;
        option.textContent = session.name;
        selector.appendChild(option);
    }

    selector.value = currentArchived ? '' : currentSessionId;
    return currentArchived;
}

/**
 * Updates the archived-session banner and archive/restore header button state.
 * @param {TranslationSession | null} currentSession - Current session metadata, or null if missing
 * @returns {void}
 */
export function updateSessionArchiveHeader(currentSession: TranslationSession | null): void {
    const banner = document.getElementById('session-archived-banner') as HTMLElement | null;
    const bannerName = document.getElementById('archived-session-name') as HTMLElement | null;
    const archiveButton = document.getElementById('archive-session-btn') as HTMLButtonElement | null;
    const archivedButton = document.getElementById('archived-sessions-btn') as HTMLButtonElement | null;

    const isArchived = Boolean(currentSession && currentSession.id !== 'default' && currentSession.archived);
    if (banner) {
        banner.style.display = isArchived ? '' : 'none';
    }
    if (bannerName) {
        bannerName.textContent = currentSession?.name ?? '';
    }
    if (archiveButton) {
        const canArchive = Boolean(currentSession) && currentSession?.id !== 'default' && !isArchived;
        archiveButton.disabled = !canArchive;
        archiveButton.title = isArchived ? 'Conversation is already archived' : (currentSession?.id === 'default' ? 'Cannot archive default conversation' : 'Archive conversation');
    }
    if (archivedButton) {
        archivedButton.title = 'View archived conversations';
    }
}
