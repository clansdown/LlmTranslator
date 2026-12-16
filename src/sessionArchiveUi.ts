/**
 * Archived-conversations dialog and header controls.
 */
import { Modal } from 'bootstrap';
import { getCurrentSessionId, loadSessionsList, saveCurrentSession, setCurrentSession, setSessionArchived } from './translation';
import { partitionSessions } from './sessionListUi';
import type { TranslationSession } from './types/session';

/** Active archived-conversations dialog state, if open. */
let archiveDialog: { modal: Modal; modalEl: HTMLElement; listEl: HTMLElement; emptyEl: HTMLElement } | null = null;

/**
 * Formats a session's metadata for the archived list.
 * @param {TranslationSession} session - Session to describe
 * @returns {string} Short metadata label
 */
function formatArchivedSessionMeta(session: TranslationSession): string {
    const created = new Date(session.createdAt);
    const createdText = Number.isNaN(created.getTime()) ? '' : created.toLocaleDateString();
    const parts: string[] = [];
    if (createdText) parts.push('Created ' + createdText);
    if (session.model) parts.push(session.model);
    return parts.join(' · ');
}

/**
 * Renders archived sessions into the open dialog.
 * @returns {Promise<void>}
 */
async function renderArchivedSessionsList(): Promise<void> {
    if (!archiveDialog) return;
    const sessions = await loadSessionsList();
    const dialog = archiveDialog;
    if (!dialog) return;
    const archived = partitionSessions(sessions).archived;
    dialog.listEl.innerHTML = '';

    if (archived.length === 0) {
        dialog.emptyEl.style.display = '';
        return;
    }
    dialog.emptyEl.style.display = 'none';

    const template = document.getElementById('archived-session-item-template') as HTMLTemplateElement | null;
    if (!template) return;

    for (const session of archived) {
        const clone = template.content.cloneNode(true) as DocumentFragment;
        const item = clone.firstElementChild as HTMLElement;
        const nameEl = item.querySelector('.archived-session-name') as HTMLElement | null;
        const metaEl = item.querySelector('.archived-session-meta') as HTMLElement | null;
        const openBtn = item.querySelector('.archived-session-open-btn') as HTMLButtonElement | null;
        const restoreBtn = item.querySelector('.archived-session-restore-btn') as HTMLButtonElement | null;

        if (nameEl) nameEl.textContent = session.name;
        if (metaEl) metaEl.textContent = formatArchivedSessionMeta(session);

        if (openBtn) {
            openBtn.addEventListener('click', function(): void {
                openArchivedSession(session.id).catch(function(error: unknown): void {
                    console.error('[archivedSessions] Failed to open session:', error);
                });
            });
        }
        if (restoreBtn) {
            restoreBtn.addEventListener('click', function(): void {
                restoreArchivedSession(session.id).catch(function(error: unknown): void {
                    console.error('[archivedSessions] Failed to restore session:', error);
                });
            });
        }

        dialog.listEl.appendChild(clone);
    }
}

/**
 * Opens an archived session for viewing without clearing its archived flag.
 * @param {string} sessionId - Session id to open
 * @returns {Promise<void>}
 */
async function openArchivedSession(sessionId: string): Promise<void> {
    await saveCurrentSession();
    await setCurrentSession(sessionId);
    if (archiveDialog) {
        archiveDialog.modal.hide();
    }
}

/**
 * Restores an archived session and refreshes the open dialog.
 * @param {string} sessionId - Session id to restore
 * @returns {Promise<void>}
 */
async function restoreArchivedSession(sessionId: string): Promise<void> {
    await setSessionArchived(sessionId, false);
    await renderArchivedSessionsList();
}

/**
 * Shows the archived-conversations dialog.
 * @returns {Promise<void>}
 */
export async function showArchivedSessionsDialog(): Promise<void> {
    if (archiveDialog) return;
    const template = document.getElementById('archived-sessions-modal-template') as HTMLTemplateElement | null;
    if (!template) return;

    const clone = template.content.cloneNode(true) as DocumentFragment;
    const modalEl = clone.firstElementChild as HTMLElement;
    const listEl = modalEl.querySelector('.archived-sessions-list') as HTMLElement | null;
    const emptyEl = modalEl.querySelector('.archived-sessions-empty') as HTMLElement | null;
    if (!listEl || !emptyEl) return;

    document.body.appendChild(clone);
    const modal = new Modal(modalEl);
    archiveDialog = { modal, modalEl, listEl, emptyEl };
    modalEl.addEventListener('hidden.bs.modal', function(): void {
        if (archiveDialog?.modalEl === modalEl) {
            archiveDialog = null;
        }
        if (modalEl.isConnected) {
            modalEl.remove();
        }
    });

    await renderArchivedSessionsList();
    modal.show();
}

/**
 * Refreshes the archived dialog list when it is open.
 * @returns {Promise<void>}
 */
export async function refreshArchivedSessionsDialog(): Promise<void> {
    if (!archiveDialog) return;
    await renderArchivedSessionsList();
}

/**
 * Handles archiving the currently open conversation.
 * @returns {Promise<void>}
 */
async function handleArchiveCurrentSession(): Promise<void> {
    const currentId = getCurrentSessionId();
    if (!currentId || currentId === 'default') return;
    const sessions = await loadSessionsList();
    const current = sessions.find(function(session: TranslationSession): boolean { return session.id === currentId; });
    if (!current || current.archived) return;
    await setSessionArchived(currentId, true);
}

/**
 * Handles restoring the currently open archived conversation.
 * @returns {Promise<void>}
 */
async function handleRestoreCurrentSession(): Promise<void> {
    const currentId = getCurrentSessionId();
    if (!currentId || currentId === 'default') return;
    await setSessionArchived(currentId, false);
}

/**
 * Wires header archive/restore/browse controls. Safe to call once at startup.
 * @returns {void}
 */
export function initSessionArchiveUi(): void {
    const archiveButton = document.getElementById('archive-session-btn') as HTMLButtonElement | null;
    const archivedButton = document.getElementById('archived-sessions-btn') as HTMLButtonElement | null;
    const restoreButton = document.getElementById('restore-session-btn') as HTMLButtonElement | null;

    if (archiveButton) {
        archiveButton.addEventListener('click', function(): void {
            handleArchiveCurrentSession().catch(function(error: unknown): void {
                console.error('[sessionArchive] Failed to archive session:', error);
            });
        });
    }
    if (archivedButton) {
        archivedButton.addEventListener('click', function(): void {
            showArchivedSessionsDialog().catch(function(error: unknown): void {
                console.error('[sessionArchive] Failed to open archived dialog:', error);
            });
        });
    }
    if (restoreButton) {
        restoreButton.addEventListener('click', function(): void {
            handleRestoreCurrentSession().catch(function(error: unknown): void {
                console.error('[sessionArchive] Failed to restore session:', error);
            });
        });
    }
}
