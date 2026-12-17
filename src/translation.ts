/**
 * Translation Module
 * Handles translation functionality for input and output panes
 */

import { translateStructured, sendChatMessage, streamSendChatMessage, streamTranslateStructured, parseTag } from './openrouter';
import { getPreference, savePreference, listSessions, saveSession, loadSession, deleteSession as storageDeleteSession, getOrCreateDefaultSession, saveSessionTranslation, listSessionTranslationTimestamps, loadSessionTranslationsByTimestamp, deleteSessionTranslation, loadSessionTranslation } from './storage';
import { DEBUG_TRANSLATIONS, DEBUG_SESSIONS } from './debug';
import * as ui from './ui';
import { LANGUAGES } from './languages';
import {
    INPUT_SYSTEM_PROMPT,
    OUTPUT_SYSTEM_PROMPT,
    INPUT_INSTRUCTIONS,
    OUTPUT_INSTRUCTIONS,
    LITERAL_RETRANSLATION_PROMPT,
    OUTPUT_LITERAL_RETRANSLATION_PROMPT,
    QUESTION_SYSTEM_PROMPT,
    WORD_DEFINITIONS_PROMPT,
    INTERPRETATION_PROMPT,
    INTERPRETATION_FOLLOWUP_PROMPT,
    QUICK_QUESTION_DRAFT_PROMPT,
    QUICK_QUESTION_MESSAGE_PROMPT,
    QUICK_QUESTION_TRANSLATION_PROMPT,
    QUICK_QUESTION_NOTE_PROMPT,
    TIMESTAMP_NOTE
} from './prompts';
import { renderMarkdown, normalizeForMarkdown } from './markdown';
import { readLocalFile, writeLocalFile, deleteLocalFile, getDeviceId } from './opfs';
import type { Translation, TranslationEntry, InterpretationAlternative, QuickQuestionHistoryEntry, TranslationWordItem, WordItem, PunctItem, NewlineItem, ReplyReference } from './types/translation';
import type { StreamingAbortHandle, StreamCallbacks, StreamUsage, VisionModel } from './types/api';
import type { Config } from './types/config';
import type { TranslationTag } from './types/translationTag';
import type { TranslationSession, ReasoningLevel } from './types/session';
import {
    formatTimestamp,
    formatTimestampWithOffset,
    extractStructuredResult,
    stripTranslationTags,
    parseWordDefinitions,
    ensureEntries,
    stripIfNeeded,
    createMessageReplyReference,
    createTextReplyReference,
    getReplyReferenceDisplay,
    buildReplyingToBlock,
    createEntryId,
    createInterpretationId,
    createPendingTranslationAlternative,
    createPendingInterpretationAlternative,
    getPrimaryAlternative,
    getAlternativeById,
    getInterpretationById,
    getSourceSectionsEntry,
    syncTopLevelFromPrimary
} from './core/translation';
import { populateModelSelect, formatModelOptionLabel } from './modelOptions';
import { populateActiveSessionSelector, updateSessionArchiveHeader } from './sessionListUi';
import { getDayStart, groupTimestampsByDay, selectTimestampsInDays } from './historyWindow';
import { scheduleStreamRender, cancelStreamRender } from './streamRender';
import { Modal } from 'bootstrap';

/**
 * Generates a UUID for translation IDs
 * @returns {string} UUID v4 string
 */
function generateUuid(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

/**
 * Application configuration (injected from main.ts)
 */
let config: Config | null = null;

/**
 * Current session ID
 * @type {string}
 */
let currentSessionId: string = 'default';

/**
 * Current session's literal model ID
 * @type {string | null}
 */
let currentLiteralModel: string | null = null;
/**
 * Current session's word-definition model ID
 * @type {string | null}
 */
let currentWordDefModel: string | null = null;
/**
 * Currently active interpretation model from the active session
 * @type {string | null}
 */
let currentInterpretationModel: string | null = null;

/** Debounce delay for auto-saving drafts (ms) */
const DRAFT_SAVE_DEBOUNCE_MS = 2000;

/** Prevents multiple quick question modals from stacking */
let quickQuestionModalOpen = false;

/** Prevents multiple context-note modals from stacking */
let contextNoteModalOpen = false;

/** Caches the first draft quick question text across modal dismissals */
let cachedDraftQuickQuestion: string | null = null;

/** Caches the first question asked about a translation across modal dismissals */
let cachedTranslationQuickQuestion: string | null = null;

/** Reply target selected in the composer, pending attachment to the next message */
let pendingReplyTo: ReplyReference | null = null;

/** Prevents multiple reply pickers from stacking */
let replyPickerOpen = false;

/** Maximum number of reply picker rows rendered at once */
const REPLY_PICKER_MAX_ROWS: number = 200;

/** Timeout handle for draft auto-save debounce */
let draftSaveTimeout: ReturnType<typeof setTimeout> | null = null;

/**
 * In-memory translation array - source of truth for translations
 * @type {Translation[]}
 */
let allTranslations: Translation[] = [];

/**
 * Number of active days loaded into the UI at a time.
 * Must be at least as large as the largest context window (HISTORY_CONTEXT_DAYS)
 * so that the context builders always see their whole window in allTranslations.
 * Note that context-only days count towards the page but not towards the context
 * window, so a page can contain fewer than HISTORY_CONTEXT_DAYS content days.
 * Accepted because note-only days are rare in practice.
 */
const HISTORY_DAYS_PER_PAGE = 20;

/** Extra viewport margin (px) that triggers loading the next page of history */
const HISTORY_SCROLL_MARGIN = 200;

/** All translation timestamps in the current session, newest first */
let sessionTranslationTimestamps: number[] = [];

/** Distinct active days (local midnight) in the current session, newest first */
let sessionActiveDays: number[] = [];

/** Day starts whose translations are currently loaded and rendered */
let loadedHistoryDays = new Set<number>();

/** Guards against overlapping "load older history" calls */
let isLoadingOlderHistory = false;

/** Observer that loads older history when the sentinel scrolls into view */
let historyScrollObserver: IntersectionObserver | null = null;

/**
 * Maps of model IDs to names for display
 * @type {Map<string, string>}
 */
let modelNameMap: Map<string, string> = new Map();

/**
 * Temporary translation-only model override (not persisted)
 * @type {string | null}
 */
let modelOverride: string | null = null;

/**
 * Temporary translation-only reasoning override (not persisted)
 * @type {ReasoningLevel | null}
 */
let reasoningOverride: ReasoningLevel | null = null;

/**
 * Captured DOM element references for a message-level item.
 * References are queried once during element creation and reused.
 */
interface TranslationDomRefs {
    element: HTMLElement;
    sourceEl: HTMLElement | null;
    targetEl: HTMLElement | null;
    thinkingEl: HTMLElement | null;
    thinkingContentEl: HTMLElement | null;
    spinnerEl: HTMLElement | null;
    errorEl: HTMLElement | null;
    errorMessageEl: HTMLElement | null;
    promptEl: HTMLElement | null;
    charCountEl: HTMLElement | null;
    sectionsArea: HTMLElement | null;
    toggleSectionsBtn: HTMLButtonElement | null;
    toggleAnswerBtn: HTMLButtonElement | null;
    retryBtn: HTMLButtonElement | null;
    regenerateAnswerBtn: HTMLButtonElement | null;
    stopGenerationBtn: HTMLButtonElement | null;
    copySourceBtn: HTMLButtonElement | null;
    copyTargetBtn: HTMLButtonElement | null;
    copyAnswerBtn: HTMLButtonElement | null;
    saveAnswerBtn: HTMLButtonElement | null;
    editArea: HTMLElement | null;
    editSource: HTMLTextAreaElement | null;
    editIntent: HTMLTextAreaElement | null;
    retranslateBtn: HTMLButtonElement | null;
    addContextBtn: HTMLButtonElement | null;
    editToggleBtn: HTMLButtonElement | null;
    quickQuestionBtn: HTMLButtonElement | null;
    includeInContextToggle: HTMLInputElement | null;
    replyQuoteEl: HTMLElement | null;
    replyQuoteRoleEl: HTMLElement | null;
    replyQuoteTimeEl: HTMLElement | null;
    replyQuoteTextEl: HTMLElement | null;
    replyQuoteSecondaryEl: HTMLElement | null;
    replyQuoteEditBtn: HTMLButtonElement | null;
    replyQuoteRemoveBtn: HTMLButtonElement | null;
    replyToBtn: HTMLButtonElement | null;
    alternativesContainer: HTMLElement | null;
    alternativeTabsEl: HTMLElement | null;
    alternativeTabRefs: Map<string, TranslationAlternativeTabRefs>;
    sectionTabs: Map<SectionTab, HTMLButtonElement>;
    sectionContentEl: HTMLElement | null;
    sectionBodies: Map<string, HTMLElement>;
    deleteBtn: HTMLButtonElement | null;
    saveContextBtn: HTMLButtonElement | null;
}

/**
 * Captured DOM references for one translation alternative tab.
 */
interface TranslationAlternativeTabRefs {
    root: HTMLElement;
    button: HTMLButtonElement;
}

/**
 * Captured DOM references for one translation alternative column.
 */
interface TranslationAlternativeRefs {
    entryId: string;
    element: HTMLElement;
    modelEl: HTMLElement | null;
    thinkingEl: HTMLElement | null;
    thinkingContentEl: HTMLElement | null;
    targetEl: HTMLElement | null;
    spinnerEl: HTMLElement | null;
    errorEl: HTMLElement | null;
    errorMessageEl: HTMLElement | null;
    stopBtn: HTMLButtonElement | null;
    copyBtn: HTMLButtonElement | null;
    quickQuestionBtn: HTMLButtonElement | null;
    replyBtn: HTMLButtonElement | null;
    regenerateBtn: HTMLButtonElement | null;
    addTranslationAlternativeBtn: HTMLButtonElement | null;
    removeBtn: HTMLButtonElement | null;
    retryBtn: HTMLButtonElement | null;
}

/**
 * Captured DOM references for one translation's interpretation group.
 */
interface InterpretationGroupRefs {
    entryId: string;
    root: HTMLElement;
    modelEl: HTMLElement | null;
    addBtn: HTMLButtonElement | null;
    container: HTMLElement | null;
}

/**
 * Captured DOM references for one interpretation alternative card.
 */
interface InterpretationAlternativeRefs {
    entryId: string;
    interpretationId: string;
    root: HTMLElement;
    modelEl: HTMLElement | null;
    thinkingEl: HTMLElement | null;
    thinkingContentEl: HTMLElement | null;
    markdownEl: HTMLElement | null;
    rawEl: HTMLElement | null;
    spinnerEl: HTMLElement | null;
    errorEl: HTMLElement | null;
    regenerateBtn: HTMLButtonElement | null;
    removeBtn: HTMLButtonElement | null;
    followupEl: HTMLElement | null;
    historyEl: HTMLElement | null;
    followupThinkingEl: HTMLElement | null;
    followupThinkingContentEl: HTMLElement | null;
    modelSelect: HTMLSelectElement | null;
    inputEl: HTMLTextAreaElement | null;
    askBtn: HTMLButtonElement | null;
}

/**
 * Selectable section tabs for input/output messages.
 */
type SectionTab = 'literal' | 'words' | 'explanation' | 'nuances' | 'interpretation';

/**
 * Map from Translation objects to their captured message-level DOM references.
 */
const domRefsMap: Map<Translation, TranslationDomRefs> = new Map();

/**
 * Map from translation alternative ids to captured column references.
 */
const alternativeRefsMap: Map<string, TranslationAlternativeRefs> = new Map();

/**
 * Map from translation alternative ids to captured interpretation group refs.
 */
const interpretationGroupRefsMap: Map<string, InterpretationGroupRefs> = new Map();

/**
 * Map from interpretation ids to captured interpretation card refs.
 */
const interpretationRefsMap: Map<string, InterpretationAlternativeRefs> = new Map();

/**
 * Ephemeral selected section tab per translation.
 */
const activeSectionByTranslation: Map<string, SectionTab> = new Map();

/**
 * Ephemeral selected translation alternative per translation, keyed by translation id -> entry id.
 */
const activeAlternativeByTranslation: Map<string, string> = new Map();

/**
 * Ephemeral streaming state for an in-progress translation generation.
 */
interface StreamingState {
    abort: () => void;
    entryId: string;
    sessionId: string;
    accumulatedText: string;
    accumulatedReasoning: string;
    lastRenderedBreakIndex: number;
    translationComplete: boolean;
    sectionsComplete: boolean;
    milestoneSaved: number;
    backgroundTasksTriggered: boolean;
}

/**
 * Map from translation alternative ids to their active translation stream state.
 */
const streamingStateMap: Map<string, StreamingState> = new Map();

/**
 * Extracts only the TRANSLATION portion of text for display during streaming.
 * Once </translation> is seen, the translation is complete and non-translation
 * content (explanation, nuances) should not be shown in the target area.
 * @param {string} text - Raw accumulated streaming text
 * @returns {{ displayText: string; isComplete: boolean }}
 */
function extractTranslationForDisplay(text: string): { displayText: string; isComplete: boolean } {
    const openIdx = text.indexOf('<translation>');
    const closeIdx = text.indexOf('</translation>');

    if (openIdx !== -1 && closeIdx !== -1) {
        return {
            displayText: text.substring(openIdx + '<translation>'.length, closeIdx),
            isComplete: true
        };
    } else if (openIdx !== -1) {
        return {
            displayText: text.substring(openIdx + '<translation>'.length),
            isComplete: false
        };
    } else {
        return {
            displayText: text.replace(/<\/?[^>]+>/g, ''),
            isComplete: false
        };
    }
}

/**
 * Ephemeral streaming state for literal retranslation streaming.
 */
interface LiteralStreamingState {
    abort: () => void;
    entryId: string;
    sessionId: string;
    accumulatedText: string;
}

/**
 * Map from translation alternative ids to literal retranslation stream state.
 */
const literalStreamingStateMap: Map<string, LiteralStreamingState> = new Map();

/**
 * Non-streaming word job state used to ignore stale async results.
 */
interface WordJobState {
    entryId: string;
    sessionId: string;
}

/**
 * Map from translation alternative ids to active word definition jobs.
 */
const wordJobs: Map<string, WordJobState> = new Map();

/**
 * Ephemeral streaming state for interpretation streaming.
 */
interface InterpretationStreamingState {
    abort: () => void;
    entryId: string;
    interpretationId: string;
    sessionId: string;
    accumulatedText: string;
    renderedUpTo: number;
    hasPainted: boolean;
}

/**
 * Map from interpretation ids to their active interpretation stream state.
 */
const interpretationStreamingStateMap: Map<string, InterpretationStreamingState> = new Map();

/**
 * Ephemeral follow-up thread state for one interpretation alternative.
 */
interface FollowupThreadState {
    previousQA: QuickQuestionHistoryEntry[];
    selectedModelId: string | null;
}

/**
 * Map from interpretation ids to their follow-up thread state.
 */
const followupThreads: Map<string, FollowupThreadState> = new Map();

/**
 * Active interpretation follow-up jobs keyed by interpretation id.
 */
interface FollowupStreamingState {
    abort: () => void;
    entryId: string;
    interpretationId: string;
    sessionId: string;
}

/**
 * Map from interpretation ids to active follow-up stream states.
 */
const interpretationFollowupJobs: Map<string, FollowupStreamingState> = new Map();

/**
 * Translation alternative ids whose dependent section work has already been started.
 */
const autoSectionsStarted: Set<string> = new Set();

/**
 * Approved models available for per-question and add-alternative selectors.
 */
let approvedModels: VisionModel[] = [];

/**
 * Reference to the currently open quick-question model selector, if any.
 */
let activeQuickQuestionModelSelect: HTMLSelectElement | null = null;

/**
 * Sets the model override dropdown with available models
 * @param {Array<{id: string; name: string; pricing?: {prompt: string; completion: string}; providerName?: string}>} models - Array of model objects
 * @returns {void}
 */
export function setModelOverrideOptions(models: Array<{id: string; name: string; pricing?: {prompt: string; completion: string}; providerName?: string}>): void {
    const overrideSelect = document.getElementById('model-override') as HTMLSelectElement | null;

    if (!overrideSelect) return;
    overrideSelect.innerHTML = '';

    const defaultOption = document.createElement('option');
    defaultOption.value = '';
    defaultOption.textContent = 'Default LLM';
    overrideSelect.appendChild(defaultOption);

    for (const model of models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = formatModelOptionLabel(model);
        overrideSelect.appendChild(option);
    }

    if (modelOverride) {
        const overrideStillAvailable = models.some(function(model): boolean {
            return model.id === modelOverride;
        });
        if (overrideStillAvailable) {
            overrideSelect.value = modelOverride;
        } else {
            modelOverride = null;
            overrideSelect.value = '';
        }
    } else {
        overrideSelect.value = '';
    }
}

/**
 * Stores the approved models and refreshes any open question-model selectors.
 * @param {VisionModel[]} models - Approved models
 * @returns {void}
 */
export function setApprovedModels(models: VisionModel[]): void {
    approvedModels = models;
    refreshQuestionModelSelects();
}

/**
 * Populates a per-question model selector with Default LLM plus approved models.
 * @param {HTMLSelectElement} select - Selector to populate
 * @param {string | null} selectedModelId - Current override selection, or null for Default LLM
 * @returns {void}
 */
function populateQuestionModelSelect(select: HTMLSelectElement, selectedModelId: string | null): void {
    populateModelSelect(select, approvedModels, {
        includeDefault: true,
        defaultLabel: 'Default LLM',
        selectedModelId: selectedModelId
    });
}

/**
 * Refreshes currently rendered per-question model selectors, preserving valid choices.
 * @returns {void}
 */
function refreshQuestionModelSelects(): void {
    if (activeQuickQuestionModelSelect) {
        const selected = activeQuickQuestionModelSelect.value || null;
        populateQuestionModelSelect(activeQuickQuestionModelSelect, selected);
    }
    interpretationRefsMap.forEach(function(refs: InterpretationAlternativeRefs): void {
        if (!refs.modelSelect) return;
        const thread = followupThreads.get(refs.interpretationId);
        populateQuestionModelSelect(refs.modelSelect, thread?.selectedModelId ?? null);
    });
}

/**
 * Resolves the effective quick-question model, honoring a per-question override.
 * @param {TranslationSession | null} session - Current session
 * @param {string | null} overrideModelId - Non-empty per-question model selection, or null
 * @returns {string | null} Effective model id
 */
function resolveQuickQuestionModel(session: TranslationSession | null, overrideModelId: string | null): string | null {
    if (overrideModelId) return overrideModelId;
    return getQuickQuestionModelToUse(session);
}

/**
 * Sets the application config reference
 * @param {Config} appConfig - Application configuration object
 * @returns {void}
 */
export function setConfig(appConfig: Config): void {
    config = appConfig;
}

/**
 * Sets the model name map for display purposes
 * @param {Array<{id: string; name: string}>} models - Array of model objects
 * @returns {void}
 */
export function setModelNameMap(models: Array<{id: string; name: string}>): void {
    modelNameMap = new Map();
    for (const model of models) {
        modelNameMap.set(model.id, model.name);
    }
}

/**
 * Gets the display name for a model ID
 * @param {string} modelId - Model ID
 * @returns {string} Model display name
 */
export function getModelName(modelId: string): string {
    return modelNameMap.get(modelId) ?? modelId;
}

/**
 * Gets the model to use for translation, checking override, session, and config in order
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use
 */
function getTranslationModelToUse(session: TranslationSession | null): string | null {
    if (modelOverride) return modelOverride;
    if (session?.model) return session.model;
    return config?.selectedModel ?? null;
}

/**
 * Gets the translation reasoning level to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {ReasoningLevel} Reasoning level to use
 */
function getTranslationReasoningToUse(session: TranslationSession | null): ReasoningLevel {
    if (reasoningOverride != null) return reasoningOverride;
    if (session?.reasoning) return session.reasoning;
    return config?.defaultReasoning ?? 'none';
}

/**
 * Gets the literal retranslation model to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use, or null if disabled
 */
function getLiteralModelToUse(session: TranslationSession | null): string | null {
    if (session?.literalModel) return session.literalModel;
    return config?.defaultLiteralModel ?? null;
}

/**
 * Gets the interpretation model to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use, or null if disabled
 */
function getInterpretationModelToUse(session: TranslationSession | null): string | null {
    if (session?.interpretationModel) return session.interpretationModel;
    return config?.defaultInterpretationModel ?? null;
}

/**
 * Gets the interpretation reasoning level to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {ReasoningLevel} Reasoning level to use
 */
function getInterpretationReasoningToUse(session: TranslationSession | null): ReasoningLevel {
    if (session?.interpretationReasoning) return session.interpretationReasoning;
    return config?.defaultInterpretationReasoning ?? 'none';
}

/**
 * Gets the quick question model to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use
 */
function getQuickQuestionModelToUse(session: TranslationSession | null): string | null {
    if (session?.quickQuestionModel) return session.quickQuestionModel;
    if (config?.quickQuestionModel) return config.quickQuestionModel;
    if (session?.model) return session.model;
    return config?.selectedModel ?? null;
}

/**
 * Gets the quick question reasoning level to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {ReasoningLevel} Reasoning level to use
 */
function getQuickQuestionReasoningToUse(session: TranslationSession | null): ReasoningLevel {
    if (session?.quickQuestionReasoning) return session.quickQuestionReasoning;
    return config?.defaultQuickQuestionReasoning ?? 'none';
}

/**
 * Gets the model to use for question messages
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use
 */
function getQuestionModelToUse(session: TranslationSession | null): string | null {
    if (session?.questionModel) return session.questionModel;
    if (config?.defaultQuestionModel) return config.defaultQuestionModel;
    if (session?.model) return session.model;
    return config?.selectedModel ?? null;
}

/**
 * Gets the reasoning level to use for question messages
 * @param {TranslationSession | null} session - The current translation session
 * @returns {ReasoningLevel} Reasoning level to use
 */
function getQuestionReasoningToUse(session: TranslationSession | null): ReasoningLevel {
    if (session?.questionReasoning) return session.questionReasoning;
    return config?.defaultQuestionReasoning ?? 'none';
}

/**
 * Gets the word definitions model to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {string | null} The model ID to use
 */
function getWordDefModelToUse(session: TranslationSession | null): string | null {
    if (session?.wordDefModel) return session.wordDefModel;
    if (config?.defaultWordDefModel) return config.defaultWordDefModel;
    if (session?.model) return session.model;
    return config?.selectedModel ?? null;
}

/**
 * Gets the word definitions reasoning level to use
 * @param {TranslationSession | null} session - The current translation session
 * @returns {ReasoningLevel} The reasoning level to use
 */
function getWordDefReasoningToUse(session: TranslationSession | null): ReasoningLevel {
    if (session?.wordDefReasoning) return session.wordDefReasoning;
    return config?.defaultWordDefReasoning ?? 'none';
}

/**
 * Gets the current session ID
 * @returns {string} Current session ID
 */
export function getCurrentSessionId(): string {
    return currentSessionId;
}

/**
 * Reads the current session's explicitly chosen model, if any
 * @returns {Promise<string | null>} Session model id, or null when none is set
 */
export async function getCurrentSessionModel(): Promise<string | null> {
    const session = await loadSession(currentSessionId);
    return session?.model ?? null;
}

/**
 * Loads all sessions from storage
 * @returns {Promise<TranslationSession[]>} Array of sessions
 */
export async function loadSessionsList(): Promise<TranslationSession[]> {
    return await listSessions();
}

/**
 * Switches to a different session
 * @param {string} sessionId - Session ID to switch to
 * @returns {Promise<void>}
 */
export async function setCurrentSession(sessionId: string): Promise<void> {
    if (DEBUG_SESSIONS) {
        console.log(`[setCurrentSession] Switching to session ${sessionId}`);
    }

    const session = await loadSession(sessionId);
    if (!session) {
        if (DEBUG_SESSIONS) {
            console.error(`[setCurrentSession] Session ${sessionId} not found`);
        }
        if (sessionId !== 'default') {
            await setCurrentSession('default');
        }
        return;
    }

    clearRuntimeStateForSessionChange();
    currentSessionId = sessionId;
    cachedDraftQuickQuestion = null;
    cachedTranslationQuickQuestion = null;
    clearPendingReplyTo();
    currentLiteralModel = getLiteralModelToUse(session);
    currentWordDefModel = getWordDefModelToUse(session);
    currentInterpretationModel = getInterpretationModelToUse(session);
    await savePreference('currentSession', sessionId);

    allTranslations = [];
    clearTranslationContainers();
    await resetHistoryWindow(sessionId);

    if (config) {
        if (session.model) {
            config.selectedModel = session.model;
        }
    }

    await updateSessionSelector(sessionId);
    await loadDrafts(sessionId);

    if (DEBUG_SESSIONS) {
        console.log(`[setCurrentSession] Switched to session ${sessionId}: ${session.name}`);
    }
}

/**
 * Resets the history window for a session and loads its first page.
 * Enumerates the session's translation timestamps (a directory listing, no file
 * reads), groups them into active days, then loads the most recent page.
 * @param {string} sessionId - Session ID to load
 * @returns {Promise<void>}
 */
async function resetHistoryWindow(sessionId: string): Promise<void> {
    sessionTranslationTimestamps = await listSessionTranslationTimestamps(sessionId);
    sessionActiveDays = groupTimestampsByDay(sessionTranslationTimestamps);
    loadedHistoryDays = new Set<number>();
    await loadNextHistoryPage();
}

/**
 * Loads and renders the next page of active days, appending older history below
 * the already-rendered items. Does nothing when every day is loaded or when a
 * load is already in flight.
 * @returns {Promise<boolean>} True when a page was loaded, false when there was nothing to do
 */
async function loadNextHistoryPage(): Promise<boolean> {
    if (isLoadingOlderHistory) return false;

    const remainingDays = sessionActiveDays.filter(function(day: number): boolean {
        return !loadedHistoryDays.has(day);
    });
    if (remainingDays.length === 0) return false;

    isLoadingOlderHistory = true;
    try {
        const sessionId = currentSessionId;
        const days = remainingDays.slice(0, HISTORY_DAYS_PER_PAGE);
        const timestamps = selectTimestampsInDays(sessionTranslationTimestamps, days);
        const loaded = await loadSessionTranslationsByTimestamp(sessionId, timestamps);

        // The session may have been switched while the files were loading
        if (sessionId !== currentSessionId) return false;

        for (const translation of loaded) {
            ensureEntries(translation);
        }
        repairInterruptedTranslations(loaded);

        const knownIds = new Set(allTranslations.map(function(t) { return t.id; }));
        const additions = loaded.filter(function(t) { return !knownIds.has(t.id); });
        allTranslations = allTranslations.concat(additions)
            .sort(function(a, b) { return b.timestamp - a.timestamp; });

        const container = document.getElementById('translations-container');
        if (container) {
            // Newer first, appended: the container runs newest at the top
            const newestFirst = [...additions].sort(function(a, b) { return b.timestamp - a.timestamp; });
            for (const translation of newestFirst) {
                renderTranslationItem(container, translation, 'bottom');
            }
        }

        for (const day of days) {
            loadedHistoryDays.add(day);
        }
        return true;
    } finally {
        isLoadingOlderHistory = false;
    }
}

/**
 * Reports whether any active day has yet to be loaded
 * @returns {boolean} True when older history remains to be loaded
 */
function hasRemainingHistoryDays(): boolean {
    return sessionActiveDays.some(function(day: number): boolean {
        return !loadedHistoryDays.has(day);
    });
}

/**
 * Repairs translations left mid-flight by a crash or reload
 * @param {Translation[]} translations - Translations to repair
 * @returns {void}
 */
function repairInterruptedTranslations(translations: Translation[]): void {
    for (const t of translations) {
        ensureEntries(t);
        let needsSave = false;
        for (const entry of t.entries) {
            if (entry.status === 'streaming' || entry.status === 'pending') {
                entry.status = 'error';
                entry.error = 'Generation was interrupted.';
                needsSave = true;
            }
            if (entry.literalPending) {
                entry.literalPending = false;
                needsSave = true;
            }
            if (entry.wordPending) {
                entry.wordPending = false;
                needsSave = true;
            }
            for (const interpretation of entry.interpretations) {
                if (interpretation.status === 'streaming' || interpretation.status === 'pending') {
                    interpretation.status = 'error';
                    interpretation.error = 'Generation was interrupted.';
                    needsSave = true;
                }
            }
        }
        if (needsSave) {
            syncTopLevelFromPrimary(t);
            saveSessionTranslation(currentSessionId, t).catch(function(e: unknown) {
                console.error('[repairInterruptedTranslations] Failed to save fixed translation:', e);
            });
        }
    }
}

/**
 * Loads further history pages while the sentinel remains on screen.
 * An IntersectionObserver only fires when the sentinel crosses into view, so a
 * page too short to push the sentinel off screen must be followed up manually.
 * @returns {Promise<void>}
 */
async function fillHistoryViewport(): Promise<void> {
    const sentinel = document.getElementById('history-load-sentinel');
    if (!sentinel) return;

    while (hasRemainingHistoryDays()) {
        const top = sentinel.getBoundingClientRect().top;
        if (top > window.innerHeight + HISTORY_SCROLL_MARGIN) return;
        const loadedPage = await loadNextHistoryPage();
        if (!loadedPage) return;
    }
}

/**
 * Wires the sentinel that loads older history as the user scrolls down
 * @returns {void}
 */
export function setupHistoryAutoLoad(): void {
    const sentinel = document.getElementById('history-load-sentinel');
    if (!sentinel || historyScrollObserver) return;

    historyScrollObserver = new IntersectionObserver(function(entries: IntersectionObserverEntry[]): void {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            fillHistoryViewport().catch(function(e: unknown) {
                console.error('[setupHistoryAutoLoad] Failed to load older history:', e);
            });
        }
    }, { rootMargin: HISTORY_SCROLL_MARGIN + 'px' });

    historyScrollObserver.observe(sentinel);
}

/**
 * Creates a new session
 * @returns {Promise<string>} New session ID
 */
export async function createSession(name?: string): Promise<string> {
    if (DEBUG_SESSIONS) {
        console.log('[createSession] Creating new session');
    }

    const now = Date.now();

    const deviceId = await getDeviceId();
    const newSession: TranslationSession = {
        id: generateUuid(),
        deviceId: deviceId,
        name: name ?? "New Conversation",
        archived: false,
        model: config?.defaultModel ?? config?.selectedModel ?? null,
        theirLanguage: 'english',
        myLanguage: config?.defaultMyLanguage ?? 'english',
        background: "",
        reasoning: null,
        literalModel: null,
        interpretationModel: null,
        interpretationReasoning: undefined,
        questionModel: null,
        questionReasoning: undefined,
        wordDefModel: null,
        wordDefReasoning: undefined,
        createdAt: now
    };

    await saveSession(newSession);

    if (DEBUG_SESSIONS) {
        console.log(`[createSession] Created session ${newSession.id}: ${newSession.name}`);
    }

    await setCurrentSession(newSession.id);

    return newSession.id;
}

/**
 * Deletes a session
 * @param {string} sessionId - Session ID to delete
 * @returns {Promise<boolean>} True if deleted
 */
export async function deleteSession(sessionId: string): Promise<boolean> {
    if (DEBUG_SESSIONS) {
        console.log(`[deleteSession] Deleting session ${sessionId}`);
    }

    const result = await storageDeleteSession(sessionId);

    if (result && currentSessionId === sessionId) {
        await setCurrentSession('default');
    }

    return result;
}

/**
 * Renames a session
 * @param {string} sessionId - Session ID
 * @param {string} newName - New name
 * @returns {Promise<void>}
 */
export async function renameSession(sessionId: string, newName: string): Promise<void> {
    if (DEBUG_SESSIONS) {
        console.log(`[renameSession] Renaming session ${sessionId} to ${newName}`);
    }

    const session = await loadSession(sessionId);
    if (!session) {
        return;
    }

    session.name = newName;
    await saveSession(session);

    if (DEBUG_SESSIONS) {
        console.log(`[renameSession] Renamed session ${sessionId} to ${newName}`);
    }
}

/**
 * Archives or restores a session. The default session can never be archived.
 * @param {string} sessionId - Session ID to update
 * @param {boolean} archived - Desired archived state
 * @returns {Promise<boolean>} True when the flag was saved
 */
export async function setSessionArchived(sessionId: string, archived: boolean): Promise<boolean> {
    if (sessionId === 'default' && archived) {
        return false;
    }
    const session = await loadSession(sessionId);
    if (!session) {
        return false;
    }
    if (sessionId === 'default') {
        session.archived = false;
    } else {
        session.archived = archived;
    }
    await saveSession(session);
    await updateSessionSelector(currentSessionId);
    return true;
}

/**
 * Saves the current session state
 * @returns {Promise<void>}
 */
export async function saveCurrentSession(): Promise<void> {
    if (DEBUG_SESSIONS) {
        console.log(`[saveCurrentSession] Saving current session state`);
    }

    const session = await loadSession(currentSessionId);
    if (!session) {
        return;
    }

    await saveSession(session);
}

/**
 * Saves the background for the current session
 * @param {string} background - Background text
 * @returns {Promise<void>}
 */
export async function saveBackground(background: string): Promise<void> {
    const session = await loadSession(currentSessionId);
    if (!session) {
        return;
    }

    session.background = background;
    await saveSession(session);
}

/**
 * Gets the background for the current session
 * @returns {Promise<string>} Background text or empty string
 */
export async function getBackground(): Promise<string> {
    const session = await loadSession(currentSessionId);
    let background = '';

    if (session?.selectedContextIds && session.selectedContextIds.length > 0) {
        const defsStr = await getPreference('contextDefinitions');
        if (defsStr) {
            try {
                const defs = JSON.parse(defsStr) as Array<{id: string; name: string; content: string}>;
                for (const ctxId of session.selectedContextIds) {
                    const ctx = defs.find(function(d) { return d.id === ctxId; });
                    if (ctx) {
                        background += ctx.content + '\n\n';
                    }
                }
            } catch {
                // Invalid context definitions — ignore
            }
        }
    }

    background += session?.background ?? '';
    return background;
}

/**
 * Clears the translation container in the DOM
 * @returns {void}
 */
function clearTranslationContainers(): void {
    const container = document.getElementById('translations-container');
    if (container) {
        container.innerHTML = '';
    }
}

/**
 * Updates the session selector dropdown and archived-session header controls.
 * @param {string} sessionId - Current session ID
 * @returns {Promise<void>}
 */
async function updateSessionSelector(sessionId: string): Promise<void> {
    const selector = document.getElementById('session-selector') as HTMLSelectElement | null;
    const sessions = await loadSessionsList();
    if (selector) {
        populateActiveSessionSelector(selector, sessions, sessionId);
    }
    const currentSession = sessions.find(function(session: TranslationSession): boolean {
        return session.id === sessionId;
    }) ?? null;
    updateSessionArchiveHeader(currentSession);
}

/**
 * Initializes the default session on startup
 * @returns {Promise<void>}
 */
export async function initializeDefaultSession(): Promise<void> {
    if (DEBUG_SESSIONS) {
        console.log('[initializeDefaultSession] Initializing default session');
    }

    const defaultSession = await getOrCreateDefaultSession(
        config?.selectedModel ?? null,
        'english'
    );

    currentSessionId = defaultSession.id;

    if (DEBUG_SESSIONS) {
        console.log(`[initializeDefaultSession] Default session: ${defaultSession.id}: ${defaultSession.name}`);
    }
}



/**
 * Controls which conversation history is included in a user message
 */
type HistorySectionOptions = {
    /** Number of most recent days with activity to include */
    activeDayCount: number;
    /** Whether to include question/answer pairs */
    includeQuestions: boolean;
    /**
     * Which rendering of each message to include.
     * 'sourceAndTranslation' includes both sides of every message;
     * 'recipientView' includes only the text the other party actually received.
     */
    contentMode?: 'sourceAndTranslation' | 'recipientView';
    /** Timestamps to leave out of <history> (the item being interpreted) */
    excludeTimestamps?: ReadonlySet<number>;
};

/** Active days of history included in translation, question and quick question messages */
const HISTORY_CONTEXT_DAYS = 7;

/** Active days of history included in interpretation messages (kept in step with translation context) */
const INTERPRETATION_CONTEXT_DAYS = 7;

/**
 * Builds the history section for the user message from the most recent active days.
 * In 'recipientView' mode only the text the other party actually received is included:
 * the foreign source of messages they sent, and the foreign translation of messages
 * the user sent. Question/answer pairs are only included when the item is marked
 * includeInContext. Items whose timestamps are excluded are left out entirely, including
 * their contribution to the active-day window.
 * @param {HistorySectionOptions} options - Which history to include
 * @returns {Promise<string>} History section or empty string
 */
async function buildHistorySection(options: HistorySectionOptions): Promise<string> {
    const includeQuestions = options.includeQuestions;
    const recipientView = options.contentMode === 'recipientView';
    const excludedTimestamps = options.excludeTimestamps;

    const complete = allTranslations.filter(function(t) {
        return t.status === 'complete' && !excludedTimestamps?.has(t.timestamp);
    });

    // Only conversation content starts or extends the window. Context notes must
    // not consume one of the counted days; they are still included when they fall
    // after the window's start, so a back-dated note reaches retroactively.
    const contentItems = complete.filter(function(t) { return t.pill !== 'context'; });
    const contentDays = groupTimestampsByDay(contentItems.map(function(t) { return t.timestamp; }));
    const windowDays = contentDays.slice(0, options.activeDayCount);

    if (windowDays.length === 0) {
        return "";
    }

    const cutoff = windowDays[windowDays.length - 1];
    const translationsWithinDays = complete
        .filter(function(t) { return t.timestamp >= cutoff; })
        .sort(function(a, b) { return a.timestamp - b.timestamp; });

    // Load session tags for stripping from output translations
    let outputTags: TranslationTag[] = [];
    try {
        const session = await loadSession(currentSessionId);
        if (session?.translationTags) outputTags = session.translationTags;
    } catch {}

    let history = "<history>\n";
    for (const t of translationsWithinDays) {
        const entry = getPrimaryAlternative(t);
        if (!entry) continue;
        const ts = formatTimestamp(t.timestamp);
        if (t.pill === 'input' || t.pill === 'output') {
            const replyBlock = buildReplyingToBlock(t.replyTo, allTranslations, recipientView, outputTags);
            if (replyBlock) {
                history += replyBlock + '\n';
            }
        }
        if (t.pill === 'input') {
            history += `<them ts="${ts}">${entry.source}</them>\n`;
            if (!recipientView) {
                history += `<them ts="${ts}">${stripIfNeeded(entry.translation, 'output', outputTags)}</them>\n`;
            }
        } else if (t.pill === 'output') {
            if (recipientView) {
                history += `<me ts="${ts}">${stripIfNeeded(entry.translation, 'output', outputTags)}</me>\n`;
            } else {
                history += `<me ts="${ts}">${entry.source}</me>\n`;
                history += `<me ts="${ts}">${stripIfNeeded(entry.translation, 'output', outputTags)}</me>\n`;
            }
        } else if (t.pill === 'question' && includeQuestions && t.includeInContext === true) {
            history += `<already_answered ts="${ts}">${entry.source}</already_answered>\n`;
            history += `<agentanswer ts="${ts}">${stripIfNeeded(entry.translation, 'question', outputTags)}</agentanswer>\n`;
        } else if (t.pill === 'context') {
            // Context notes are always included; they are background the user
            // supplied deliberately, not something the other party said.
            history += `<note ts="${ts}">${entry.source}</note>\n`;
        }
    }
    history += "</history>";
    return history;
}

/**
 * Gets the short model name without the provider prefix
 * E.g., "Google: Gemini Flash" → "Gemini Flash"
 * @param {string} fullName - Full model name with provider prefix
 * @returns {string} Short model name
 */
function getModelShortName(fullName: string): string {
    const idx = fullName.indexOf(': ');
    return idx >= 0 ? fullName.substring(idx + 2) : fullName;
}

/**
 * Fills the language placeholders in an interpretation-family system prompt.
 * @param {TranslationSession | null} session - Active session, or null if unavailable
 * @param {string} [template] - Prompt template containing [LANGUAGE] and [TARGET_LANGUAGE]
 * @returns {string} Prompt with the language names substituted
 */
function buildInterpretationSystemPrompt(
    session: TranslationSession | null,
    template: string = INTERPRETATION_PROMPT
): string {
    const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
    const myLangName = myLang?.name ?? session?.myLanguage ?? 'the source language';
    const theirLang = LANGUAGES.find(function(l) { return l.id === session?.theirLanguage; });
    const theirLangName = theirLang?.name ?? session?.theirLanguage ?? 'the target language';

    return template
        .replace(/\[LANGUAGE\]/g, myLangName)
        .replace(/\[TARGET_LANGUAGE\]/g, theirLangName);
}

/**
 * Builds the shared context blocks for an interpretation or an interpretation follow-up.
 * The follow-up rebuilds this at ask time so it always reflects the current conversation.
 * @param {Translation} translation - Translation being interpreted
 * @returns {Promise<{ sections: string; myLanguageName: string }>} Context blocks and the user's language name
 */
async function buildInterpretationContext(
    translation: Translation,
    entry: TranslationEntry
): Promise<{ sections: string; myLanguageName: string }> {
    const background = await getBackground();
    const session = await loadSession(currentSessionId);
    const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
    const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';

    let sections = "";

    if (background.trim()) {
        sections += `<background>${background}</background>\n\n`;
    }

    const history = await buildHistorySection({
        activeDayCount: INTERPRETATION_CONTEXT_DAYS,
        includeQuestions: false,
        contentMode: 'recipientView',
        excludeTimestamps: new Set([translation.timestamp])
    });
    if (history) {
        sections += history + "\n\n";
    }

    const translationText = entry.translation;
    sections += `<current_time val="${formatTimestampWithOffset(Date.now())}"/>\n`;
    sections += `(${TIMESTAMP_NOTE})\n\n`;
    const replyBlock = buildReplyingToBlock(
        translation.replyTo,
        allTranslations,
        true,
        session?.translationTags ?? []
    );
    if (replyBlock) {
        sections += replyBlock + "\n\n";
    }
    sections += `<interpret>${translationText}</interpret>\n\n`;

    if (DEBUG_TRANSLATIONS) {
        console.log('[interpretation] context:\n' + sections);
    }

    return { sections, myLanguageName: myLangName };
}

/**
 * Builds the user message for interpretation
 * @param {Translation} translation - Translation to interpret
 * @param {TranslationEntry} entry - Specific translation alternative being interpreted
 * @returns {Promise<string>} Formatted message
 */
async function buildInterpretationMessage(translation: Translation, entry: TranslationEntry): Promise<string> {
    const context = await buildInterpretationContext(translation, entry);
    return context.sections
        + `<instructions>Explain how the listener will understand this message — both text and subtext — given the conversation so far and their linguistic and cultural context. Write your explanation in ${context.myLanguageName}.</instructions>`;
}

/**
 * Builds the user message for a follow-up question about an interpretation.
 * Reuses the interpretation's context, then adds the interpretation itself.
 * @param {Translation} translation - Translation the interpretation was made for
 * @param {TranslationEntry} entry - Translation alternative the interpretation belongs to
 * @param {string} interpretationText - Interpretation the user is asking about
 * @param {Array<{question: string, answer: string}>} previousQA - Earlier Q&A in this follow-up chain
 * @param {string} questionText - The user's current question
 * @returns {Promise<string>} Formatted message
 */
async function buildInterpretationFollowupMessage(
    translation: Translation,
    entry: TranslationEntry,
    interpretationText: string,
    previousQA: Array<{question: string, answer: string}>,
    questionText: string
): Promise<string> {
    const context = await buildInterpretationContext(translation, entry);

    let message = context.sections;
    message += `<interpretation>${interpretationText}</interpretation>\n\n`;

    if (previousQA.length > 0) {
        message += "<previous_qa>\n";
        for (const qa of previousQA) {
            message += `Q: ${qa.question}\nA: ${qa.answer}\n\n`;
        }
        message += "</previous_qa>\n\n";
    }

    message += `<current_question>${questionText}</current_question>\n\n`;
    message += `<instructions>Answer in ${context.myLanguageName}.</instructions>`;

    return message;
}

/**
 * Sets up the translate buttons for both panes
 * @returns {void}
 */
export function setupTranslateButtons(): void {
    const translateBtn = document.getElementById("translate-btn");
    const askBtn = document.getElementById("ask-btn");
    const inputBtn = document.getElementById("input-btn");
    const contextBtn = document.getElementById("context-btn");

    if (translateBtn) {
        translateBtn.addEventListener('click', function() {
            translate('output');
        });
    }

    if (askBtn) {
        askBtn.addEventListener('click', function() {
            askQuestion();
        });
    }

    if (inputBtn) {
        inputBtn.addEventListener('click', function() {
            translate('input');
        });
    }

    if (contextBtn) {
        contextBtn.addEventListener('click', function() {
            void showContextNoteModal();
        });
    }

    const quickQuestionBtn = document.getElementById('quick-question-btn');
    if (quickQuestionBtn) {
        quickQuestionBtn.addEventListener('click', function() {
            if (quickQuestionModalOpen) return;
            showQuickQuestionModal(cachedDraftQuickQuestion
                ? { prefillQuestion: cachedDraftQuickQuestion, replyTo: pendingReplyTo ?? undefined }
                : { replyTo: pendingReplyTo ?? undefined }
            );
        });
    }

    const replyToBtn = document.getElementById('reply-to-btn');
    if (replyToBtn) {
        replyToBtn.addEventListener('click', function() {
            openReplyPickerForCompose();
        });
    }

    const composeReplyRemoveBtn = document.getElementById('compose-reply-remove-btn');
    if (composeReplyRemoveBtn) {
        composeReplyRemoveBtn.addEventListener('click', function() {
            clearPendingReplyTo();
        });
    }

    updateComposeReplyChip();

    const overrideSelect = document.getElementById('model-override') as HTMLSelectElement | null;

    if (overrideSelect) {
        overrideSelect.addEventListener('change', function() {
            modelOverride = overrideSelect.value || null;
        });
    }

    const reasoningOverrideSelect = document.getElementById('reasoning-override') as HTMLSelectElement | null;
    if (reasoningOverrideSelect) {
        reasoningOverrideSelect.addEventListener('change', function() {
            reasoningOverride = (reasoningOverrideSelect.value || null) as ReasoningLevel | null;
        });
    }

    updateButtonStates();
}

/**
 * Saves the current source textarea and intent textarea contents to OPFS drafts
 * under the current session's path.
 * Called by the debounced auto-save handler.
 * @returns {Promise<void>}
 */
async function saveDrafts(): Promise<void> {
    const sourceEl = document.getElementById('source-textarea') as HTMLTextAreaElement | null;
    const intentEl = document.getElementById('intent-textarea') as HTMLTextAreaElement | null;
    const sourceValue = sourceEl?.value ?? '';
    const intentValue = intentEl?.value ?? '';
    try {
        await writeLocalFile('drafts/' + currentSessionId + '/source', sourceValue);
        if (intentEl) {
            await writeLocalFile('drafts/' + currentSessionId + '/intent', intentValue);
        }
    } catch (e) {
        console.error('[saveDrafts] Error saving draft:', e);
    }
}

/**
 * Loads draft text from OPFS for the given session (or current session) and
 * populates the textareas. Clears textareas first to ensure no stale content.
 * @param {string} [sessionId] - Session ID to load drafts for (defaults to current)
 * @returns {Promise<void>}
 */
export async function loadDrafts(sessionId?: string): Promise<void> {
    const targetSessionId = sessionId ?? currentSessionId;
    const sourcePath = 'drafts/' + targetSessionId + '/source';
    const intentPath = 'drafts/' + targetSessionId + '/intent';

    const sourceEl = document.getElementById('source-textarea') as HTMLTextAreaElement | null;
    const intentEl = document.getElementById('intent-textarea') as HTMLTextAreaElement | null;

    // Clear textareas first
    if (sourceEl) sourceEl.value = '';
    if (intentEl) intentEl.value = '';

    try {
        const sourceDraft = await readLocalFile(sourcePath);
        const intentDraft = await readLocalFile(intentPath);
        if (sourceEl && sourceDraft !== null && sourceDraft.length > 0) {
            sourceEl.value = sourceDraft;
        }
        if (intentEl && intentDraft !== null && intentDraft.length > 0) {
            intentEl.value = intentDraft;
        }
    } catch (e) {
        console.error('[loadDrafts] Error loading drafts:', e);
    }
}

/**
 * Deletes draft files for the given session (or current session) from OPFS.
 * Called when a translation is successfully persisted to OPFS.
 * @param {string} [sessionId] - Session ID to clear drafts for (defaults to current)
 * @returns {Promise<void>}
 */
export async function clearDrafts(sessionId?: string): Promise<void> {
    const targetSessionId = sessionId ?? currentSessionId;
    try {
        await deleteLocalFile('drafts/' + targetSessionId + '/source');
        await deleteLocalFile('drafts/' + targetSessionId + '/intent').catch(function() {});
    } catch (e) {
        console.error('[clearDrafts] Error clearing drafts:', e);
    }
}

/**
 * Attaches input event listeners to the source and intent textareas
 * that auto-save their contents to OPFS with a debounce.
 * Should be called once on app startup after the textareas exist.
 * @returns {void}
 */
export function setupDraftAutoSave(): void {
    const sourceEl = document.getElementById('source-textarea') as HTMLTextAreaElement | null;
    const intentEl = document.getElementById('intent-textarea') as HTMLTextAreaElement | null;

    function scheduleSave(): void {
        if (draftSaveTimeout !== null) {
            clearTimeout(draftSaveTimeout);
        }
        draftSaveTimeout = setTimeout(function() {
            draftSaveTimeout = null;
            saveDrafts();
        }, DRAFT_SAVE_DEBOUNCE_MS);
    }

    if (sourceEl) {
        sourceEl.addEventListener('input', scheduleSave);
    }
    if (intentEl) {
        intentEl.addEventListener('input', scheduleSave);
    }
}

/**
 * Sets up keyboard handlers for the source textarea: Alt+Enter asks a question,
 * Enter and Shift+Enter insert a newline (default textarea behavior).
 * @returns {void}
 */
export function setupTextareaKeyHandlers(): void {
    const sourceTextarea = document.getElementById('source-textarea') as HTMLTextAreaElement | null;

    if (sourceTextarea) {
        sourceTextarea.addEventListener('keydown', function(event: KeyboardEvent): void {
            if (event.key === 'Enter' && event.altKey) {
                event.preventDefault();
                askQuestion();
            }
        });

        initTagPopup();

        sourceTextarea.addEventListener('mouseup', async function() {
            const start = sourceTextarea.selectionStart;
            const end = sourceTextarea.selectionEnd;
            const text = sourceTextarea.value.substring(start, end).trim();
            if (!text || !tagPopupElement) {
                hideTagPopup();
                return;
            }

            const session = await loadSession(currentSessionId);
            const tags = session?.translationTags ?? [];
            if (tags.length === 0) {
                hideTagPopup();
                return;
            }

            showTagPopup(sourceTextarea, tags);
        });

        sourceTextarea.addEventListener('blur', function() {
            setTimeout(hideTagPopup, 200);
        });
    }
}

/**
 * Updates button enabled/disabled states based on model selection
 * @returns {void}
 */
export function updateButtonStates(): void {
    const translateBtn = document.getElementById("translate-btn") as HTMLButtonElement | null;
    const askBtn = document.getElementById("ask-btn") as HTMLButtonElement | null;
    const inputBtn = document.getElementById("input-btn") as HTMLButtonElement | null;
    const contextBtn = document.getElementById("context-btn") as HTMLButtonElement | null;

    const hasModel = config !== null && config.selectedModel !== null;

    if (translateBtn) {
        translateBtn.disabled = !hasModel;
    }

    if (askBtn) {
        askBtn.disabled = !hasModel;
    }

    if (inputBtn) {
        inputBtn.disabled = !hasModel;
    }

    // Context notes never reach the LLM, so they need no model
    if (contextBtn) {
        contextBtn.disabled = false;
    }
}

/**
 * Builds the complete user message for structured translation
 * @param {'input' | 'output'} pill - Which pane
 * @param {string} sourceText - Text to translate
 * @param {string} instructions - Instruction text (language or prompt instructions)
 * @param {ReplyReference} [replyTo] - The message this message replies to
 * @param {TranslationTag[]} [outputTags] - Tags to strip from quoted output translations
 * @returns {Promise<string>} Complete user message
 */
async function buildUserMessage(
    pill: 'input' | 'output' | 'question',
    sourceText: string,
    instructions: string,
    replyTo?: ReplyReference,
    outputTags: TranslationTag[] = []
): Promise<string> {
    const background = await getBackground();

    let message = "";

    if (background.trim()) {
        message += `<background>${background}</background>\n\n`;
    }

    const history = await buildHistorySection({
        activeDayCount: HISTORY_CONTEXT_DAYS,
        includeQuestions: pill !== 'input'
    });
    if (history) {
        message += history + "\n\n";
    }

    message += `<current_time val="${formatTimestampWithOffset(Date.now())}"/>\n`;
    message += `(${TIMESTAMP_NOTE})\n\n`;

    const replyBlock = buildReplyingToBlock(replyTo, allTranslations, false, outputTags);
    if (replyBlock) {
        message += replyBlock + "\n\n";
    }

    message += `<translate>${sourceText}</translate>\n\n`;
    message += `<instructions>${instructions}</instructions>`;

    return message;
}

/**
 * Guards against concurrent calls to translate() and askQuestion().
 * Prevents spurious "Please enter text to translate" errors caused by
 * duplicate event firings where the second call finds an empty textarea.
 * @type {boolean}
 */
let isTranslatingOrAsking = false;

/**
 * Performs translation for the specified mode using streaming
 * @param {'input' | 'output'} mode - Which mode to translate
 * @returns {Promise<void>}
 */
export async function translate(mode: 'input' | 'output'): Promise<void> {
    if (isTranslatingOrAsking) return;
    cachedDraftQuickQuestion = null;
    isTranslatingOrAsking = true;
    try {
        if (!config) {
            ui.displayError("Please select a model first");
            return;
        }

        if (!config.openRouterApiKey) {
            ui.displayError("Please enter your API key first");
            return;
        }

        const textarea = document.getElementById('source-textarea') as HTMLTextAreaElement | null;
        if (!textarea) {
            return;
        }

        const sourceText = textarea.value.trim();
        if (!sourceText) {
            ui.displayError("Please enter text to translate");
            return;
        }

        const intentTextarea = document.getElementById('intent-textarea') as HTMLTextAreaElement | null;
        const intent = mode === 'output' ? (intentTextarea?.value.trim() ?? '') : '';

        textarea.value = '';
        if (intentTextarea) {
            intentTextarea.value = '';
        }

        const session = await loadSession(currentSessionId);
        const effectiveModel = getTranslationModelToUse(session);
        if (!effectiveModel) {
            ui.displayError("Please select a model first");
            return;
        }
        const reasoningLevel = getTranslationReasoningToUse(session);
        currentLiteralModel = getLiteralModelToUse(session);
        currentWordDefModel = getWordDefModelToUse(session);
        const theirLang = LANGUAGES.find(function(l) { return l.id === session?.theirLanguage; });
        const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
        const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';

        const promptName = mode === 'input'
            ? (session?.interlocutorName ?? theirLang?.name ?? 'Foreign')
            : 'Me';

        const deviceId = await getDeviceId();

        const translationId = generateUuid();
        const translation: Translation = {
            id: translationId,
            deviceId: deviceId,
            pill: mode,
            entries: [{
                id: createEntryId(translationId, 0),
                source: sourceText,
                intent: intent,
                model: effectiveModel ?? '',
                modelName: getModelName(effectiveModel ?? ''),
                prompt: promptName,
                promptContent: '',
                translation: '',
                explanation: '',
                nuances: '',
                reasoning: '',
                reasoningDetails: '',
                literalRetranslation: undefined,
                literalPending: false,
                wordDefinitions: undefined,
                wordData: undefined,
                wordPending: false,
                status: 'streaming',
                error: null,
                interpretations: []
            }],
            activeEntryIndex: 0,
            timestamp: Date.now(),
            status: 'streaming',
            error: null
        };

        if (pendingReplyTo) {
            translation.replyTo = pendingReplyTo;
        }

        allTranslations.push(translation);
        const container = document.getElementById('translations-container');
        if (container) {
            renderTranslationItem(container, translation);
        }
        clearPendingReplyTo();

        const systemPrompt = mode === 'input' ? INPUT_SYSTEM_PROMPT : OUTPUT_SYSTEM_PROMPT;
        console.log(`[translate] Starting streaming translation with model: ${effectiveModel}, mode: ${mode}`);

        await handleTranslateStreaming(
            translation,
            translation.entries[0].id,
            mode,
            systemPrompt,
            effectiveModel,
            reasoningLevel,
            { clearDraftsOnDone: true }
        );
    } finally {
        isTranslatingOrAsking = false;
    }
}

/**
 * Builds the user message for question answering
 * @param {string} questionText - The user's question
 * @returns {Promise<string>} Complete user message
 */
async function buildQuestionMessage(questionText: string, myLanguage?: string): Promise<string> {
    const background = await getBackground();

    let message = "";

    if (background.trim()) {
        message += `<background>${background}</background>\n\n`;
    }

    const history = await buildHistorySection({
        activeDayCount: HISTORY_CONTEXT_DAYS,
        includeQuestions: true
    });
    if (history) {
        message += history + "\n\n";
    }

    message += `<current_time val="${formatTimestampWithOffset(Date.now())}"/>\n`;
    message += `(${TIMESTAMP_NOTE})\n\n`;
    message += `<question>${questionText}</question>\n\n`;
    const langInstruction = myLanguage ? ` Write your answer in ${myLanguage}.` : '';
    message += `<instructions>Answer the user's question clearly and helpfully.${langInstruction}</instructions>`;

    return message;
}

/**
 * Answers a question about the conversation
 * @returns {Promise<void>}
 */
export async function askQuestion(): Promise<void> {
    if (isTranslatingOrAsking) return;
    isTranslatingOrAsking = true;
    try {
        if (!config) {
            ui.displayError("Please select a model first");
            return;
        }

        if (!config.openRouterApiKey) {
            ui.displayError("Please enter your API key first");
            return;
        }

        const textarea = document.getElementById('source-textarea') as HTMLTextAreaElement | null;
        if (!textarea) {
            return;
        }

        const questionText = textarea.value.trim();
        if (!questionText) {
            ui.displayError("Please enter a question");
            return;
        }

        textarea.value = '';

        const session = await loadSession(currentSessionId);
        const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
        const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';
        const userMessage = await buildQuestionMessage(questionText, myLangName);

        const effectiveModel = getQuestionModelToUse(session);
        if (!effectiveModel) {
            ui.displayError("Please select a model first");
            return;
        }
        const reasoningLevel = getQuestionReasoningToUse(session);
        console.log(`[askQuestion] Asking question with model: ${effectiveModel}, chars: ${questionText.length}`);

        const deviceId = await getDeviceId();
        const translationId = generateUuid();
        const translation: Translation = {
            id: translationId,
            deviceId: deviceId,
            pill: 'question',
            includeInContext: false,
            entries: [{
                id: createEntryId(translationId, 0),
                source: questionText,
                intent: '',
                model: effectiveModel ?? '',
                modelName: getModelName(effectiveModel ?? ''),
                prompt: 'Question',
                promptContent: QUESTION_SYSTEM_PROMPT,
                translation: '',
                explanation: '',
                nuances: '',
                reasoning: '',
                reasoningDetails: '',
                literalRetranslation: undefined,
                literalPending: false,
                wordDefinitions: undefined,
                wordData: undefined,
                wordPending: false,
                status: 'streaming',
                error: null,
                interpretations: []
            }],
            activeEntryIndex: 0,
            timestamp: Date.now(),
            status: 'streaming',
            error: null
        };

        allTranslations.push(translation);
        renderAllTranslations();

        await handleQuestionStreaming(
            translation,
            userMessage,
            effectiveModel,
            reasoningLevel,
            true
        );
    } finally {
        isTranslatingOrAsking = false;
    }
}

/**
 * Formats a timestamp as the value expected by an `<input type="datetime-local">`.
 * @param {number} timestamp - Milliseconds since the epoch
 * @returns {string} Local date and time in YYYY-MM-DDTHH:mm form
 */
function formatDateTimeLocalValue(timestamp: number): string {
    const date = new Date(timestamp);
    const pad = function(value: number): string { return String(value).padStart(2, '0'); };
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
        + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Opens the browser's native picker for a date/time input when it is available.
 * `showPicker` requires user activation, so this must run from a click handler.
 * @param {HTMLInputElement} input - Date/time input to open
 * @returns {void}
 */
function openNativePicker(input: HTMLInputElement): void {
    const pickerInput = input as HTMLInputElement & { showPicker?: () => void };
    if (typeof pickerInput.showPicker === 'function') {
        try {
            pickerInput.showPicker();
            return;
        } catch {
            // Unsupported or blocked — fall back to focusing the field
        }
    }
    input.focus();
}

/**
 * Restricts the context-note time picker to the range that is rendered in order.
 * A note dated before the oldest loaded day could not be placed chronologically
 * without disturbing the pages fetched afterwards. A seeded time may legitimately
 * sit just before that day, so it lowers the bound.
 * @param {HTMLInputElement} input - Date/time input to constrain
 * @param {number} [extraMinimum] - Optional earliest time to allow
 * @returns {void}
 */
function updateContextTimestampBounds(input: HTMLInputElement, extraMinimum?: number): void {
    const oldestLoadedDay = loadedHistoryDays.size > 0
        ? Math.min(...Array.from(loadedHistoryDays))
        : Number.NEGATIVE_INFINITY;
    const minimum = extraMinimum === undefined
        ? oldestLoadedDay
        : Math.min(oldestLoadedDay, extraMinimum);

    if (!Number.isFinite(minimum)) {
        input.removeAttribute('min');
        return;
    }
    input.min = formatDateTimeLocalValue(minimum);
}

/**
 * Returns the first millisecond at or after a requested time that is not already
 * used by another item. The timestamp doubles as the storage file name, so a
 * collision would overwrite an existing message.
 * @param {number} timestamp - Requested timestamp
 * @returns {number} Unused timestamp
 */
function ensureUniqueContextTimestamp(timestamp: number): number {
    let candidate = timestamp;
    while (sessionTranslationTimestamps.includes(candidate)) {
        candidate += 1;
    }
    return candidate;
}

/**
 * Resolves the timestamp a context note should use.
 * @param {string} rawValue - Current value of the datetime-local input
 * @param {string} seededValue - Value the input was seeded with
 * @param {number} untouchedTimestamp - Time to use when the field was left alone
 * @param {number} minimumTimestamp - Earliest time that may be used
 * @returns {number} Validated, unused timestamp
 * @throws {Error} When the value is invalid, in the future, or before the minimum
 */
function resolveContextNoteTimestamp(
    rawValue: string,
    seededValue: string,
    untouchedTimestamp: number,
    minimumTimestamp: number
): number {
    // An untouched field keeps full precision; an explicit edit is truncated to
    // the minute by the input itself.
    const timestamp = rawValue && rawValue !== seededValue
        ? new Date(rawValue).getTime()
        : untouchedTimestamp;

    if (!Number.isFinite(timestamp)) {
        throw new Error('Please choose a valid time');
    }
    if (timestamp > Date.now()) {
        throw new Error('A context note cannot be dated in the future');
    }
    if (timestamp < minimumTimestamp) {
        throw new Error('That time is older than the loaded history. Scroll down to load more first.');
    }

    return ensureUniqueContextTimestamp(timestamp);
}

/**
 * Adds a context note to the current session without invoking an LLM.
 * The note becomes part of the conversation history used by every later request.
 * @param {string} text - Note text
 * @param {number} timestamp - When the note takes effect; must already be validated and unique
 * @returns {Promise<void>}
 * @throws {Error} If the note cannot be persisted
 */
async function addContextNote(text: string, timestamp: number): Promise<void> {
    // Reserve the timestamp before awaiting anything: callers check uniqueness
    // synchronously, so waiting here would let a concurrent add pick the same
    // millisecond and overwrite this note's file.
    if (!sessionTranslationTimestamps.includes(timestamp)) {
        sessionTranslationTimestamps.push(timestamp);
        sessionTranslationTimestamps.sort(function(a, b) { return b - a; });
        sessionActiveDays = groupTimestampsByDay(sessionTranslationTimestamps);
    }
    loadedHistoryDays.add(getDayStart(timestamp));

    const deviceId = await getDeviceId();
    const translationId = generateUuid();

    const translation: Translation = {
        id: translationId,
        deviceId: deviceId,
        pill: 'context',
        entries: [{
            id: createEntryId(translationId, 0),
            source: text,
            intent: '',
            model: '',
            modelName: '',
            prompt: 'Context',
            promptContent: '',
            translation: '',
            explanation: '',
            nuances: '',
            reasoning: '',
            reasoningDetails: '',
            literalRetranslation: undefined,
            literalPending: false,
            wordDefinitions: undefined,
            wordData: undefined,
            wordPending: false,
            status: 'complete',
            error: null,
            interpretations: []
        }],
        activeEntryIndex: 0,
        timestamp: timestamp,
        status: 'complete',
        error: null
    };

    allTranslations = allTranslations.concat([translation])
        .sort(function(a, b) { return b.timestamp - a.timestamp; });

    const container = document.getElementById('translations-container');
    if (container) {
        renderTranslationItem(container, translation, 'chronological');
    }

    await saveSessionTranslation(currentSessionId, translation);
}

/**
 * Opens the modal used to add a context note, optionally back-dated.
 * The modal keeps its own draft and never touches the composition or intent
 * boxes, which belong to normal entry.
 * @param {number} [seedTimestamp] - Time to seed the picker with; defaults to now
 * @returns {Promise<void>}
 */
async function showContextNoteModal(seedTimestamp?: number): Promise<void> {
    if (!currentSessionId) {
        ui.displayError('Please select a conversation first');
        return;
    }
    if (contextNoteModalOpen) return;

    const template = document.getElementById('context-note-modal-template') as HTMLTemplateElement | null;
    if (!template) return;

    contextNoteModalOpen = true;

    const clone = template.content.cloneNode(true) as DocumentFragment;
    const modalEl = clone.firstElementChild as HTMLElement;
    document.body.appendChild(clone);

    const textInput = modalEl.querySelector('#context-note-text') as HTMLTextAreaElement | null;
    const timestampInput = modalEl.querySelector('#context-note-timestamp') as HTMLInputElement | null;
    const pickBtn = modalEl.querySelector('#context-note-pick-btn') as HTMLButtonElement | null;
    const nowBtn = modalEl.querySelector('#context-note-now-btn') as HTMLButtonElement | null;
    const addBtn = modalEl.querySelector('#context-note-add-btn') as HTMLButtonElement | null;

    const draftPath = 'drafts/' + currentSessionId + '/context';

    // Restore this modal's own draft; it is independent of the composition box
    const savedDraft = await readLocalFile(draftPath);
    if (textInput && savedDraft && savedDraft.trim()) {
        textInput.value = savedDraft;
    }

    let draftSaveTimeout: number | null = null;
    let noteSubmitted = false;

    /**
     * Writes the modal textarea to its draft file, removing the file when empty.
     * @returns {void}
     */
    function saveContextDraft(): void {
        const value = textInput?.value ?? '';
        const write = value.trim()
            ? writeLocalFile(draftPath, value)
            : deleteLocalFile(draftPath);
        write.catch(function(error: unknown) {
            console.error('[context] Failed to save context draft:', error);
        });
    }

    /**
     * Debounces the context draft save while the user types.
     * @returns {void}
     */
    function scheduleDraftSave(): void {
        if (draftSaveTimeout !== null) {
            clearTimeout(draftSaveTimeout);
        }
        draftSaveTimeout = window.setTimeout(function() {
            draftSaveTimeout = null;
            saveContextDraft();
        }, DRAFT_SAVE_DEBOUNCE_MS);
    }

    if (textInput) {
        textInput.addEventListener('input', scheduleDraftSave);
    }

    const seededTimestamp = seedTimestamp ?? Date.now();
    const seededTimestampValue = formatDateTimeLocalValue(seededTimestamp);
    if (timestampInput) {
        timestampInput.value = seededTimestampValue;
        updateContextTimestampBounds(timestampInput, seedTimestamp);
    }

    const modal = new Modal(modalEl);

    modalEl.addEventListener('shown.bs.modal', function() {
        textInput?.focus();
    });

    if (pickBtn && timestampInput) {
        pickBtn.addEventListener('click', function() {
            openNativePicker(timestampInput);
        });
    }

    if (nowBtn && timestampInput) {
        nowBtn.addEventListener('click', function() {
            timestampInput.value = formatDateTimeLocalValue(Date.now());
        });
    }

    if (addBtn) {
        addBtn.addEventListener('click', function() {
            const text = textInput?.value.trim() ?? '';
            if (!text) {
                ui.displayError('Please enter the context text');
                return;
            }

            // A seeded time was chosen deliberately (just before a message editing
            // session), so an untouched field must not fall back to now.
            const oldestLoadedDay = loadedHistoryDays.size > 0
                ? Math.min(...Array.from(loadedHistoryDays))
                : Number.NEGATIVE_INFINITY;
            const minimumTimestamp = seedTimestamp === undefined
                ? oldestLoadedDay
                : Math.min(oldestLoadedDay, seedTimestamp);

            let timestamp: number;
            try {
                timestamp = resolveContextNoteTimestamp(
                    timestampInput?.value ?? '',
                    seededTimestampValue,
                    seedTimestamp ?? Date.now(),
                    minimumTimestamp
                );
            } catch (error) {
                ui.displayError((error as Error).message);
                return;
            }

            // The note consumes the draft: stop the pending save so the close
            // handler cannot recreate the file we are about to delete.
            if (draftSaveTimeout !== null) {
                clearTimeout(draftSaveTimeout);
                draftSaveTimeout = null;
            }
            noteSubmitted = true;
            addBtn.disabled = true;

            modal.hide();

            addContextNote(text, timestamp).then(function() {
                deleteLocalFile(draftPath).catch(function(error: unknown) {
                    console.error('[context] Failed to clear context draft:', error);
                });
            }).catch(function(error: unknown) {
                console.error('[context] Failed to add note:', error);
                ui.displayError('Failed to save the context note');
                // Keep the text as a draft so the user does not lose it
                noteSubmitted = false;
                writeLocalFile(draftPath, text).catch(function() {});
            });
        });
    }

    modalEl.addEventListener('hidden.bs.modal', function() {
        if (draftSaveTimeout !== null) {
            clearTimeout(draftSaveTimeout);
            draftSaveTimeout = null;
        }
        // Cancelling keeps the draft; flush anything typed in the last debounce window
        if (!noteSubmitted) {
            saveContextDraft();
        }
        contextNoteModalOpen = false;
        modalEl.remove();
    });

    modal.show();
}

/**
 * Saves an edit to a context note in place.
 * The timestamp is deliberately unchanged: editing a note must not move it in the
 * conversation, unlike editing a message (which implies it was re-sent).
 * @param {string} translationId - ID of the context note to update
 * @returns {void}
 */
function saveContextEdit(translationId: string): void {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || translation.pill !== 'context') return;

    const refs = domRefsMap.get(translation);
    if (!refs) return;

    const newText = refs.editSource?.value.trim() ?? '';
    if (!newText) {
        ui.displayError('Context text cannot be empty');
        return;
    }

    const entry = getPrimaryAlternative(translation);
    if (!entry) return;

    entry.source = newText;
    if (refs.editArea) refs.editArea.style.display = 'none';
    updateTranslationItem(translation);
    saveSessionTranslation(currentSessionId, translation);
}

/**
 * Refreshes the account balance display
 * @returns {Promise<void>}
 */
async function refreshBalance(): Promise<void> {
    if (!config || !config!.openRouterApiKey!) {
        return;
    }

    try {
        const { fetchBalance } = await import('./openrouter');
        const balanceInfo = await fetchBalance(config!.openRouterApiKey!);
        ui.updateBalanceDisplay("$" + (balanceInfo.totalCredits - balanceInfo.totalUsage).toFixed(2));
    } catch (error) {
        console.error("Failed to refresh balance:", error);
    }
}

/**
 * Sets up toggle visibility for explanation/nuances sections using captured DOM refs
 * @param {TranslationDomRefs} refs - Captured DOM references for the translation item
 * @param {Translation} translation - The translation object
 * @returns {void}
 */
function setupToggleHandler(refs: TranslationDomRefs, translation: Translation): void {
    if (refs.toggleSectionsBtn && refs.sectionsArea) {
        refs.toggleSectionsBtn.addEventListener('click', function() {
            const isCollapsed = refs.sectionsArea!.classList.contains('translation-sections-collapsed');
            if (isCollapsed) {
                refs.sectionsArea!.classList.remove('translation-sections-collapsed');
                refs.toggleSectionsBtn!.textContent = '▲';
                translation.sectionsCollapsed = false;
            } else {
                refs.sectionsArea!.classList.add('translation-sections-collapsed');
                refs.toggleSectionsBtn!.textContent = '▼';
                translation.sectionsCollapsed = true;
            }
            saveSessionTranslation(currentSessionId, translation);
        });
    }

    if (refs.toggleAnswerBtn && refs.targetEl) {
        refs.toggleAnswerBtn.addEventListener('click', function() {
            const isCollapsed = refs.targetEl!.classList.contains('answer-collapsed');
            if (isCollapsed) {
                refs.targetEl!.classList.remove('answer-collapsed');
                refs.toggleAnswerBtn!.textContent = '▲';
                translation.answerCollapsed = false;
                // Show side-toolbar buttons when expanding, if translation is complete with content
                const entryTranslation2 = getPrimaryAlternative(translation)?.translation ?? '';
                if (translation.status === 'complete' && /\S/.test(entryTranslation2)) {
                    if (refs.regenerateAnswerBtn) refs.regenerateAnswerBtn.style.display = 'inline-block';
                    if (refs.copyAnswerBtn) refs.copyAnswerBtn.style.display = 'inline-block';
                    if (refs.saveAnswerBtn) refs.saveAnswerBtn.style.display = 'inline-block';
                }
            } else {
                refs.targetEl!.classList.add('answer-collapsed');
                refs.toggleAnswerBtn!.textContent = '▼';
                translation.answerCollapsed = true;
                // Hide side-toolbar buttons when collapsing
                if (refs.regenerateAnswerBtn) refs.regenerateAnswerBtn.style.display = 'none';
                if (refs.copyAnswerBtn) refs.copyAnswerBtn.style.display = 'none';
                if (refs.saveAnswerBtn) refs.saveAnswerBtn.style.display = 'none';
            }
            saveSessionTranslation(currentSessionId, translation);
        });
    }
}

/**
 * Maps a pill type to the ID of the template that renders it.
 * @param {Translation['pill']} pill - Pill type of the item
 * @returns {string} Template element ID
 */
function getItemTemplateId(pill: Translation['pill']): string {
    if (pill === 'question') return 'question-item-template';
    if (pill === 'input') return 'input-item-template';
    if (pill === 'context') return 'context-item-template';
    return 'translation-item-template';
}

/**
 * Inserts an item at its chronological slot in the rendered list.
 * The container runs newest at the top, so the item goes before the first older
 * item, or is appended when it is the oldest rendered item.
 * @param {HTMLElement} container - Container holding the rendered items
 * @param {HTMLElement} element - Item element being inserted
 * @param {Translation} translation - Translation the element renders
 * @returns {void}
 */
function insertItemChronologically(container: HTMLElement, element: HTMLElement, translation: Translation): void {
    const index = allTranslations.findIndex(function(t) { return t.id === translation.id; });
    const nextOlder = index >= 0 ? allTranslations[index + 1] : undefined;
    const anchor = nextOlder ? document.getElementById('translation-' + nextOlder.id) : null;
    if (anchor) {
        container.insertBefore(element, anchor);
    } else {
        container.appendChild(element);
    }
}

/**
 * Shows the currently pending composer reply target in the chip.
 * @returns {void}
 */
function updateComposeReplyChip(): void {
    const chipEl = document.getElementById('compose-reply-chip');
    if (!chipEl) return;

    if (!pendingReplyTo) {
        chipEl.style.display = 'none';
        return;
    }

    const display = getReplyReferenceDisplay(pendingReplyTo, allTranslations);
    const roleEl = document.getElementById('compose-reply-role');
    const timeEl = document.getElementById('compose-reply-time');
    const textEl = document.getElementById('compose-reply-text');

    if (roleEl) {
        roleEl.textContent = display.roleLabel;
    }
    if (timeEl) {
        timeEl.textContent = display.timestamp !== null ? formatTimestamp(display.timestamp) : '';
        timeEl.style.display = display.timestamp !== null ? '' : 'none';
    }
    if (textEl) {
        textEl.textContent = display.primaryText;
        textEl.title = display.primaryText;
    }

    chipEl.style.display = 'flex';
}

/**
 * Clears the composer's pending reply target.
 * @returns {void}
 */
function clearPendingReplyTo(): void {
    pendingReplyTo = null;
    updateComposeReplyChip();
}

/**
 * Saves or removes a message's reply reference and repaints its item.
 * @param {string} translationId - Message id
 * @param {ReplyReference | null} reference - Reference to save, or null to remove
 * @returns {Promise<void>}
 */
async function saveReplyReference(
    translationId: string,
    reference: ReplyReference | null
): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;

    if (reference) {
        translation.replyTo = reference;
    } else {
        delete translation.replyTo;
    }

    await saveSessionTranslation(currentSessionId, translation);

    const refs = domRefsMap.get(translation);
    if (refs) {
        updateTranslationItemContent(translation, refs);
    }
}

/**
 * Paints the reply quote block on a message item.
 * @param {Translation} translation - Message to paint
 * @param {TranslationDomRefs} refs - Captured DOM references
 * @returns {void}
 */
function paintReplyQuote(translation: Translation, refs: TranslationDomRefs): void {
    if (!refs.replyQuoteEl) return;

    if (!translation.replyTo) {
        refs.replyQuoteEl.style.display = 'none';
        return;
    }

    const display = getReplyReferenceDisplay(translation.replyTo, allTranslations);

    if (refs.replyQuoteRoleEl) {
        refs.replyQuoteRoleEl.textContent = display.roleLabel;
    }
    if (refs.replyQuoteTimeEl) {
        refs.replyQuoteTimeEl.textContent = display.timestamp !== null ? formatTimestamp(display.timestamp) : '';
        refs.replyQuoteTimeEl.style.display = display.timestamp !== null ? '' : 'none';
    }
    if (refs.replyQuoteTextEl) {
        refs.replyQuoteTextEl.textContent = display.primaryText;
        refs.replyQuoteTextEl.title = display.primaryText;
    }
    if (refs.replyQuoteSecondaryEl) {
        refs.replyQuoteSecondaryEl.textContent = display.secondaryText;
        refs.replyQuoteSecondaryEl.style.display = display.secondaryText ? '' : 'none';
    }

    refs.replyQuoteEl.style.display = '';
    const editable = translation.status !== 'streaming' && translation.status !== 'pending';
    if (refs.replyQuoteEditBtn) {
        refs.replyQuoteEditBtn.style.display = editable ? '' : 'none';
    }
    if (refs.replyQuoteRemoveBtn) {
        refs.replyQuoteRemoveBtn.style.display = editable ? '' : 'none';
    }
}

/**
 * Wires the reply button, quote edit button and quote remove button for an item.
 * @param {Translation} translation - Message the item represents
 * @param {TranslationDomRefs} refs - Captured DOM references
 * @returns {void}
 */
function wireReplyControls(translation: Translation, refs: TranslationDomRefs): void {
    const translationId = translation.id;

    /**
     * Opens the reply picker for the current version of this message.
     * @returns {void}
     */
    function openPicker(): void {
        const current = allTranslations.find(function(t) { return t.id === translationId; });
        if (current) {
            openReplyPickerForEdit(current);
        }
    }

    if (refs.replyToBtn) {
        refs.replyToBtn.addEventListener('click', openPicker);
    }
    if (refs.replyQuoteEditBtn) {
        refs.replyQuoteEditBtn.addEventListener('click', openPicker);
    }
    if (refs.replyQuoteRemoveBtn) {
        refs.replyQuoteRemoveBtn.addEventListener('click', function() {
            void saveReplyReference(translationId, null);
        });
    }
}

/**
 * Returns the messages eligible as reply targets in the picker.
 * @param {Translation} [subject] - Message being annotated, when editing
 * @returns {Translation[]} Eligible targets, newest first
 */
function getReplyPickerCandidates(subject?: Translation): Translation[] {
    const cutoff = subject ? subject.timestamp : Infinity;
    return allTranslations.filter(function(t) {
        return (t.pill === 'input' || t.pill === 'output')
            && t.status === 'complete'
            && t.id !== subject?.id
            && t.timestamp < cutoff;
    }).sort(function(a, b) {
        return b.timestamp - a.timestamp;
    });
}

/**
 * Opens the reply picker for the composer.
 * @returns {void}
 */
function openReplyPickerForCompose(): void {
    showReplyPicker({
        mode: 'compose',
        current: pendingReplyTo,
        onSave: function(reference: ReplyReference | null): void {
            pendingReplyTo = reference;
            updateComposeReplyChip();
        }
    });
}

/**
 * Opens the reply picker for an existing message.
 * @param {Translation} translation - Message being annotated
 * @returns {void}
 */
function openReplyPickerForEdit(translation: Translation): void {
    const current = allTranslations.find(function(t) { return t.id === translation.id; }) ?? translation;
    if (current.status !== 'complete' && current.status !== 'error') {
        return;
    }

    showReplyPicker({
        mode: 'edit',
        subject: current,
        current: current.replyTo ?? null,
        onSave: function(reference: ReplyReference | null): Promise<void> {
            return saveReplyReference(current.id, reference);
        },
        onSaveAndRetranslate: async function(reference: ReplyReference | null): Promise<void> {
            await saveReplyReference(current.id, reference);
            const latest = allTranslations.find(function(t) { return t.id === current.id; });
            if (!latest) return;
            if (latest.status === 'error') {
                void retryTranslation(latest.id);
            } else {
                const primary = getPrimaryAlternative(latest);
                if (primary) void regenerateTranslationAlternative(latest.id, primary.id);
            }
        }
    });
}

/**
 * Options for the shared reply picker.
 * @property {'compose' | 'edit'} mode - Whether the picker is for a new message or an existing one
 * @property {Translation} [subject] - Message being edited
 * @property {ReplyReference | null} current - Currently selected reference
 * @property {(reference: ReplyReference | null) => void | Promise<void>} onSave - Save handler
 * @property {(reference: ReplyReference | null) => void | Promise<void>} [onSaveAndRetranslate] - Save-and-retranslate handler
 */
interface ReplyPickerOptions {
    mode: 'compose' | 'edit';
    subject?: Translation;
    current: ReplyReference | null;
    onSave: (reference: ReplyReference | null) => void | Promise<void>;
    onSaveAndRetranslate?: (reference: ReplyReference | null) => void | Promise<void>;
}

/**
 * Opens the shared reply picker modal.
 * @param {ReplyPickerOptions} options - Picker configuration and callbacks
 * @returns {void}
 */
function showReplyPicker(options: ReplyPickerOptions): void {
    if (replyPickerOpen) return;

    const template = document.getElementById('reply-picker-modal-template') as HTMLTemplateElement | null;
    if (!template) return;

    const itemTemplate = document.getElementById('reply-picker-item-template') as HTMLTemplateElement | null;
    replyPickerOpen = true;

    const clone = template.content.cloneNode(true) as DocumentFragment;
    const modalEl = clone.firstElementChild as HTMLElement;
    document.body.appendChild(clone);

    const searchEl = modalEl.querySelector('#reply-picker-search') as HTMLInputElement | null;
    const listEl = modalEl.querySelector('#reply-picker-list') as HTMLElement | null;
    const emptyEl = modalEl.querySelector('#reply-picker-empty') as HTMLElement | null;
    const roleEl = modalEl.querySelector('#reply-picker-role') as HTMLSelectElement | null;
    const textEl = modalEl.querySelector('#reply-picker-text') as HTMLTextAreaElement | null;
    const useTextBtn = modalEl.querySelector('#reply-picker-use-text-btn') as HTMLButtonElement | null;
    const draftEl = modalEl.querySelector('#reply-picker-draft') as HTMLElement | null;
    const cancelBtn = modalEl.querySelector('#reply-picker-cancel-btn') as HTMLButtonElement | null;
    const saveBtn = modalEl.querySelector('#reply-picker-save-btn') as HTMLButtonElement | null;
    const saveRetranslateBtn = modalEl.querySelector('#reply-picker-save-retranslate-btn') as HTMLButtonElement | null;
    const removeBtn = modalEl.querySelector('#reply-picker-remove-btn') as HTMLButtonElement | null;

    const modal = new Modal(modalEl);
    const candidates = getReplyPickerCandidates(options.subject);
    let draft: ReplyReference | null = options.current;
    let textModeActive = options.current?.kind === 'text';

    if (saveBtn) {
        saveBtn.textContent = options.mode === 'compose' ? 'Attach' : 'Save';
    }
    if (saveRetranslateBtn) {
        saveRetranslateBtn.style.display = options.mode === 'edit' && options.onSaveAndRetranslate ? '' : 'none';
    }
    if (removeBtn) {
        removeBtn.style.display = options.mode === 'edit' && options.current ? '' : 'none';
    }

    if (roleEl) {
        if (options.current?.kind === 'text') {
            roleEl.value = options.current.pill ?? '';
        } else {
            roleEl.value = '';
        }
    }

    if (textEl && options.current?.kind === 'text') {
        textEl.value = options.current.text;
    }

    /**
     * Updates the free-text button state.
     * @returns {void}
     */
    function updateTextButtonState(): void {
        if (useTextBtn && textEl) {
            useTextBtn.disabled = textEl.value.trim().length === 0;
        }
    }

    /**
     * Returns the selected free-text role, if any.
     * @returns {'input' | 'output' | undefined} Selected role
     */
    function getSelectedTextRole(): 'input' | 'output' | undefined {
        if (roleEl?.value === 'input' || roleEl?.value === 'output') {
            return roleEl.value;
        }
        return undefined;
    }

    /**
     * Keeps an existing free-text draft in step with the textarea and role select.
     * @returns {void}
     */
    function syncTextDraft(): void {
        if (!textEl || !textModeActive) return;
        const text = textEl.value.trim();
        draft = text ? createTextReplyReference(getSelectedTextRole(), text) : null;
        renderDraftPreview();
        updateSaveState();
    }

    /**
     * Renders the draft preview.
     * @returns {void}
     */
    function renderDraftPreview(): void {
        if (!draftEl) return;
        if (!draft) {
            draftEl.textContent = 'No reply target selected.';
            draftEl.title = '';
            return;
        }
        const display = getReplyReferenceDisplay(draft, allTranslations);
        let preview = 'Replying to ' + display.roleLabel;
        if (display.timestamp !== null) {
            preview += ' · ' + formatTimestamp(display.timestamp);
        }
        if (display.primaryText) {
            preview += ' — ' + display.primaryText;
        }
        draftEl.textContent = preview;
        draftEl.title = preview;
    }

    /**
     * Enables or disables the save buttons based on the draft.
     * @returns {void}
     */
    function updateSaveState(): void {
        if (saveBtn) saveBtn.disabled = !draft;
        if (saveRetranslateBtn) saveRetranslateBtn.disabled = !draft;
    }

    /**
     * Renders the candidate list for the current search query.
     * @returns {void}
     */
    function renderCandidateList(): void {
        if (!listEl) return;
        const previousScrollTop = listEl.scrollTop;
        listEl.innerHTML = '';
        if (!itemTemplate) return;

        const query = (searchEl?.value ?? '').trim().toLowerCase();
        const matches = candidates.filter(function(t) {
            const reference = createMessageReplyReference(t);
            if (!reference) return false;
            const display = getReplyReferenceDisplay(reference, allTranslations);
            const haystack = (display.roleLabel + ' ' + display.primaryText + ' ' + display.secondaryText).toLowerCase();
            return haystack.includes(query);
        });
        const shown = matches.slice(0, REPLY_PICKER_MAX_ROWS);

        for (const t of shown) {
            const reference = createMessageReplyReference(t);
            if (!reference) continue;
            const display = getReplyReferenceDisplay(reference, allTranslations);
            const rowClone = itemTemplate.content.cloneNode(true) as DocumentFragment;
            const row = rowClone.firstElementChild as HTMLElement;
            const rowRole = row.querySelector('.reply-picker-item-role') as HTMLElement | null;
            const rowTime = row.querySelector('.reply-picker-item-time') as HTMLElement | null;
            const rowText = row.querySelector('.reply-picker-item-text') as HTMLElement | null;
            const rowSecondary = row.querySelector('.reply-picker-item-secondary') as HTMLElement | null;

            if (rowRole) rowRole.textContent = display.roleLabel;
            if (rowTime) rowTime.textContent = display.timestamp !== null ? formatTimestamp(display.timestamp) : '';
            if (rowText) {
                rowText.textContent = display.primaryText;
                rowText.title = display.primaryText;
            }
            if (rowSecondary) {
                rowSecondary.textContent = display.secondaryText;
                rowSecondary.style.display = display.secondaryText ? '' : 'none';
            }
            if (draft?.kind === 'message' && draft.messageId === t.id) {
                row.classList.add('selected');
            }

            /**
             * Selects this row as the draft.
             * @returns {void}
             */
            function selectRow(): void {
                textModeActive = false;
                draft = createMessageReplyReference(t);
                renderCandidateList();
                renderDraftPreview();
                updateSaveState();
            }
            row.addEventListener('click', selectRow);
            row.addEventListener('keydown', function(event: KeyboardEvent) {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    selectRow();
                }
            });

            listEl.appendChild(rowClone);
        }

        if (emptyEl) {
            emptyEl.style.display = shown.length === 0 ? '' : 'none';
        }
        listEl.scrollTop = previousScrollTop;
    }

    /**
     * Saves the draft and closes the modal.
     * @param {boolean} andRetranslate - Whether to start a retranslation
     * @returns {void}
     */
    function handleSave(andRetranslate: boolean): void {
        if (!draft) return;
        const reference = draft;
        if (andRetranslate && options.onSaveAndRetranslate) {
            void options.onSaveAndRetranslate(reference);
        } else {
            void options.onSave(reference);
        }
        modal.hide();
    }

    if (useTextBtn) {
        useTextBtn.addEventListener('click', function() {
            if (!textEl) return;
            const text = textEl.value.trim();
            if (!text) return;
            textModeActive = true;
            draft = createTextReplyReference(getSelectedTextRole(), text);
            renderCandidateList();
            renderDraftPreview();
            updateSaveState();
        });
    }

    if (textEl) {
        textEl.addEventListener('input', function() {
            updateTextButtonState();
            syncTextDraft();
        });
    }
    if (roleEl) {
        roleEl.addEventListener('change', function() {
            syncTextDraft();
        });
    }
    if (searchEl) {
        searchEl.addEventListener('input', renderCandidateList);
    }
    if (saveBtn) {
        saveBtn.addEventListener('click', function() {
            handleSave(false);
        });
    }
    if (saveRetranslateBtn) {
        saveRetranslateBtn.addEventListener('click', function() {
            handleSave(true);
        });
    }
    if (removeBtn) {
        removeBtn.addEventListener('click', function() {
            void options.onSave(null);
            modal.hide();
        });
    }
    if (cancelBtn) {
        cancelBtn.addEventListener('click', function() {
            modal.hide();
        });
    }

    let cleanedUp = false;
    /**
     * Removes the modal from the DOM when it closes.
     * @returns {void}
     */
    function cleanup(): void {
        if (cleanedUp) return;
        cleanedUp = true;
        modalEl.removeEventListener('hidden.bs.modal', cleanup);
        if (modalEl.isConnected) {
            modalEl.remove();
        }
        replyPickerOpen = false;
    }
    modalEl.addEventListener('hidden.bs.modal', cleanup);

    renderCandidateList();
    renderDraftPreview();
    updateSaveState();
    updateTextButtonState();
    modal.show();
}

/**
 * Gets or creates the ephemeral follow-up thread state for an interpretation.
 * @param {string} interpretationId - Interpretation alternative id
 * @returns {FollowupThreadState} Thread state
 */
function getOrCreateFollowupThread(interpretationId: string): FollowupThreadState {
    let thread = followupThreads.get(interpretationId);
    if (!thread) {
        thread = { previousQA: [], selectedModelId: null };
        followupThreads.set(interpretationId, thread);
    }
    return thread;
}

/**
 * Returns the short display name for a translation/interpretation alternative.
 * @param {string} model - Model id
 * @param {string} modelName - Stored model display name
 * @returns {string} Short label
 */
function getAlternativeModelLabel(model: string, modelName: string): string {
    const fullName = modelName || (model ? getModelName(model) : '');
    if (!fullName) return 'Model not recorded';
    return getModelShortName(fullName);
}

/**
 * Resolves the active translation alternative for a message, falling back to primary/first.
 * @param {Translation} translation - Owning translation
 * @returns {TranslationEntry | null} Active alternative, or null when none exist
 */
function resolveActiveAlternative(translation: Translation): TranslationEntry | null {
    const currentId = activeAlternativeByTranslation.get(translation.id);
    let activeEntry: TranslationEntry | undefined;
    if (currentId) {
        activeEntry = translation.entries.find(function(entry: TranslationEntry): boolean {
            return entry.id === currentId;
        });
    }
    if (!activeEntry) {
        activeEntry = getPrimaryAlternative(translation) ?? translation.entries[0];
    }
    if (!activeEntry) return null;
    activeAlternativeByTranslation.set(translation.id, activeEntry.id);
    return activeEntry;
}

/**
 * Selects the active translation alternative tab for a message and rerenders it.
 * @param {string} translationId - Translation id
 * @param {string} entryId - Alternative entry id to select
 * @returns {void}
 */
function setActiveAlternativeTab(translationId: string, entryId: string): void {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    activeAlternativeByTranslation.set(translationId, entryId);
    updateTranslationItem(translation);
}

/**
 * Gets the tab label for a translation alternative, disambiguating duplicate model labels.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Alternative to label
 * @returns {string} Tab label
 */
function getAlternativeTabLabel(translation: Translation, entry: TranslationEntry): string {
    const baseLabel = getAlternativeModelLabel(entry.model, entry.modelName);
    const duplicateCount = translation.entries.filter(function(candidate: TranslationEntry): boolean {
        return getAlternativeModelLabel(candidate.model, candidate.modelName) === baseLabel;
    }).length;
    if (duplicateCount <= 1) return baseLabel;
    const position = translation.entries.findIndex(function(candidate: TranslationEntry): boolean {
        return candidate.id === entry.id;
    });
    return `${baseLabel} (#${position + 1})`;
}

/**
 * Syncs the translation alternative tab strip for an input/output item.
 * @param {Translation} translation - Owning translation
 * @param {TranslationDomRefs} refs - Message-level refs
 * @returns {void}
 */
function syncTranslationAlternativeTabs(translation: Translation, refs: TranslationDomRefs): void {
    const container = refs.alternativeTabsEl;
    if (!container) return;
    ensureEntries(translation);
    const activeEntry = resolveActiveAlternative(translation);
    const currentIds = new Set(translation.entries.map(function(entry: TranslationEntry): string { return entry.id; }));

    for (const [entryId, tabRefs] of Array.from(refs.alternativeTabRefs.entries())) {
        if (!currentIds.has(entryId)) {
            tabRefs.root.remove();
            refs.alternativeTabRefs.delete(entryId);
        }
    }

    container.hidden = translation.entries.length <= 1;
    const template = document.getElementById('translation-alternative-tab-template') as HTMLTemplateElement | null;
    if (!template) return;
    const translationId = translation.id;

    for (const entry of translation.entries) {
        let tabRefs = refs.alternativeTabRefs.get(entry.id);
        if (!tabRefs) {
            const clone = template.content.cloneNode(true) as DocumentFragment;
            const root = clone.firstElementChild as HTMLElement;
            const button = root.querySelector('.translation-alternative-tab') as HTMLButtonElement | null;
            if (!button) continue;
            root.dataset.entryId = entry.id;
            const entryId = entry.id;
            button.addEventListener('click', function(): void {
                setActiveAlternativeTab(translationId, entryId);
            });
            container.appendChild(clone);
            tabRefs = { root: root, button: button };
            refs.alternativeTabRefs.set(entry.id, tabRefs);
        }
        const label = getAlternativeTabLabel(translation, entry);
        tabRefs.button.textContent = label;
        tabRefs.button.title = label;
        const selected = activeEntry?.id === entry.id;
        tabRefs.button.classList.toggle('active', selected);
        tabRefs.button.setAttribute('aria-selected', selected ? 'true' : 'false');
        tabRefs.button.tabIndex = selected ? 0 : -1;
    }
}

/**
 * Creates the captured DOM refs for one translation alternative column.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Alternative to render
 * @returns {TranslationAlternativeRefs} Captured refs
 */
function createTranslationAlternativeColumn(translation: Translation, entry: TranslationEntry): TranslationAlternativeRefs {
    const template = document.getElementById('translation-alternative-template') as HTMLTemplateElement | null;
    if (!template) {
        throw new Error('translation-alternative-template missing');
    }
    const clone = template.content.cloneNode(true) as DocumentFragment;
    const root = clone.firstElementChild as HTMLElement;
    root.dataset.entryId = entry.id;
    const refs: TranslationAlternativeRefs = {
        entryId: entry.id,
        element: root,
        modelEl: root.querySelector('.translation-alternative-model') as HTMLElement | null,
        thinkingEl: root.querySelector('.translation-thinking') as HTMLElement | null,
        thinkingContentEl: root.querySelector('.thinking-content') as HTMLElement | null,
        targetEl: root.querySelector('.translation-target') as HTMLElement | null,
        spinnerEl: root.querySelector('.translation-spinner') as HTMLElement | null,
        errorEl: root.querySelector('.translation-alternative-error') as HTMLElement | null,
        errorMessageEl: root.querySelector('.alternative-error-message') as HTMLElement | null,
        stopBtn: root.querySelector('.stop-generation-btn') as HTMLButtonElement | null,
        copyBtn: root.querySelector('.copy-target-btn') as HTMLButtonElement | null,
        quickQuestionBtn: root.querySelector('.quick-question-btn') as HTMLButtonElement | null,
        replyBtn: null,
        regenerateBtn: root.querySelector('.regenerate-translation-btn') as HTMLButtonElement | null,
        addTranslationAlternativeBtn: root.querySelector('.add-translation-alternative-btn') as HTMLButtonElement | null,
        removeBtn: root.querySelector('.remove-alternative-btn') as HTMLButtonElement | null,
        retryBtn: root.querySelector('.retry-alternative-btn') as HTMLButtonElement | null
    };
    alternativeRefsMap.set(entry.id, refs);

    const translationId = translation.id;
    const entryId = entry.id;
    if (refs.stopBtn) {
        refs.stopBtn.addEventListener('click', function(): void {
            stopAlternativeGeneration(translationId, entryId);
        });
    }
    if (refs.copyBtn) {
        refs.copyBtn.addEventListener('click', function(): void {
            const current = allTranslations.find(function(t) { return t.id === translationId; });
            const currentEntry = current ? getAlternativeById(current, entryId) : undefined;
            if (!currentEntry) return;
            navigator.clipboard.writeText(currentEntry.translation).catch(function(): void {
                console.log('Failed to copy translation text');
            });
        });
    }
    if (refs.quickQuestionBtn) {
        if (translation.pill !== 'output') {
            refs.quickQuestionBtn.style.display = 'none';
        } else {
            refs.quickQuestionBtn.addEventListener('click', function(): void {
                if (quickQuestionModalOpen) return;
                const current = allTranslations.find(function(t) { return t.id === translationId; });
                const currentEntry = current ? getAlternativeById(current, entryId) : undefined;
                if (!current || !currentEntry) return;
                showQuickQuestionModal({
                    kind: 'translation',
                    sourceText: currentEntry.source,
                    intentText: currentEntry.intent,
                    translationText: currentEntry.translation,
                    systemPrompt: QUICK_QUESTION_TRANSLATION_PROMPT,
                    placeholderQuestion: 'What are the nuances of this message?',
                    prefillQuestion: cachedTranslationQuickQuestion ?? undefined,
                    replyTo: current.replyTo
                });
            });
        }
    }
    if (refs.regenerateBtn) {
        refs.regenerateBtn.addEventListener('click', function(): void {
            void regenerateTranslationAlternative(translationId, entryId);
        });
    }
    if (refs.addTranslationAlternativeBtn && (translation.pill === 'input' || translation.pill === 'output')) {
        refs.addTranslationAlternativeBtn.addEventListener('click', function(): void {
            void addTranslationAlternativeWithPicker(translationId);
        });
    }
    if (refs.removeBtn) {
        refs.removeBtn.addEventListener('click', function(): void {
            void removeTranslationAlternative(translationId, entryId);
        });
    }
    if (refs.retryBtn) {
        refs.retryBtn.addEventListener('click', function(): void {
            void retryTranslation(translationId, entryId);
        });
    }
    return refs;
}

/**
 * Updates one translation alternative column's DOM from its entry state.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Alternative state
 * @param {TranslationAlternativeRefs} refs - Captured column refs
 * @returns {void}
 */
function updateTranslationAlternativeContent(translation: Translation, entry: TranslationEntry, refs: TranslationAlternativeRefs): void {
    if (refs.modelEl) {
        refs.modelEl.textContent = getAlternativeModelLabel(entry.model, entry.modelName);
    }
    const isBusy = entry.status === 'pending' || entry.status === 'streaming';
    if (refs.targetEl) {
        if (entry.translation) {
            refs.targetEl.innerHTML = renderMarkdown(normalizeForMarkdown(entry.translation));
        } else {
            refs.targetEl.innerHTML = '';
        }
    }
    if (refs.spinnerEl) refs.spinnerEl.style.display = isBusy ? 'block' : 'none';
    if (refs.stopBtn) refs.stopBtn.style.display = isBusy ? 'inline-block' : 'none';
    if (refs.regenerateBtn) refs.regenerateBtn.style.display = isBusy ? 'none' : 'inline-block';
    if (refs.removeBtn) refs.removeBtn.style.display = translation.entries.length > 1 ? 'inline-block' : 'none';

    const isEmptyComplete = entry.status === 'complete' && !/\S/.test(entry.translation);
    const showError = entry.status === 'error' || isEmptyComplete;
    if (refs.errorEl) refs.errorEl.style.display = showError ? 'block' : 'none';
    if (refs.errorMessageEl) {
        refs.errorMessageEl.textContent = isEmptyComplete
            ? 'Translation returned empty content. Try again.'
            : (entry.error ?? 'Translation failed');
    }
    if (refs.retryBtn) refs.retryBtn.style.display = entry.status === 'error' ? 'inline-block' : 'none';
    if (refs.quickQuestionBtn && translation.pill === 'output') {
        refs.quickQuestionBtn.style.display = entry.status === 'complete' ? '' : 'none';
    }
    if (refs.thinkingEl && !streamingStateMap.has(entry.id)) {
        refs.thinkingEl.style.display = 'none';
    }
}

/**
 * Syncs the translation alternative columns for an input/output item.
 * @param {Translation} translation - Owning translation
 * @param {TranslationDomRefs} refs - Message-level refs
 * @returns {void}
 */
function syncTranslationAlternativeColumns(translation: Translation, refs: TranslationDomRefs): void {
    const container = refs.alternativesContainer;
    if (!container) return;
    ensureEntries(translation);
    const activeEntry = resolveActiveAlternative(translation);
    const currentIds = new Set(translation.entries.map(function(entry: TranslationEntry): string { return entry.id; }));

    for (const child of Array.from(container.children)) {
        const element = child as HTMLElement;
        const id = element.dataset.entryId;
        if (!id || !currentIds.has(id)) {
            if (id) disposeAlternativeDomState(id);
            element.remove();
        }
    }

    for (const entry of translation.entries) {
        let altRefs = alternativeRefsMap.get(entry.id);
        if (!altRefs) {
            altRefs = createTranslationAlternativeColumn(translation, entry);
            container.appendChild(altRefs.element);
        }
        updateTranslationAlternativeContent(translation, entry, altRefs);
        altRefs.element.hidden = entry.id !== activeEntry?.id;
    }
}

/**
 * Creates the captured DOM refs for an interpretation alternative card.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Translation alternative
 * @param {InterpretationAlternative} interpretation - Interpretation alternative
 * @returns {InterpretationAlternativeRefs} Captured refs
 */
function createInterpretationAlternativeCard(
    translation: Translation,
    entry: TranslationEntry,
    interpretation: InterpretationAlternative
): InterpretationAlternativeRefs {
    const template = document.getElementById('interpretation-alternative-template') as HTMLTemplateElement | null;
    if (!template) {
        throw new Error('interpretation-alternative-template missing');
    }
    const clone = template.content.cloneNode(true) as DocumentFragment;
    const root = clone.firstElementChild as HTMLElement;
    root.dataset.interpretationId = interpretation.id;
    const refs: InterpretationAlternativeRefs = {
        entryId: entry.id,
        interpretationId: interpretation.id,
        root: root,
        modelEl: root.querySelector('.interpretation-alternative-model') as HTMLElement | null,
        thinkingEl: root.querySelector('.translation-thinking') as HTMLElement | null,
        thinkingContentEl: root.querySelector('.thinking-content') as HTMLElement | null,
        markdownEl: root.querySelector('.interpretation-markdown') as HTMLElement | null,
        rawEl: root.querySelector('.interpretation-raw') as HTMLElement | null,
        spinnerEl: root.querySelector('.interpretation-spinner') as HTMLElement | null,
        errorEl: root.querySelector('.interpretation-error') as HTMLElement | null,
        regenerateBtn: root.querySelector('.regenerate-interpretation-btn') as HTMLButtonElement | null,
        removeBtn: root.querySelector('.remove-interpretation-btn') as HTMLButtonElement | null,
        followupEl: root.querySelector('.interpretation-followup') as HTMLElement | null,
        historyEl: root.querySelector('.interpretation-followup-history') as HTMLElement | null,
        followupThinkingEl: root.querySelector('.interpretation-followup-thinking') as HTMLElement | null,
        followupThinkingContentEl: root.querySelector('.interpretation-followup-thinking-content') as HTMLElement | null,
        modelSelect: root.querySelector('.interpretation-followup-model-select') as HTMLSelectElement | null,
        inputEl: root.querySelector('.interpretation-followup-input') as HTMLTextAreaElement | null,
        askBtn: root.querySelector('.interpretation-followup-ask-btn') as HTMLButtonElement | null
    };
    interpretationRefsMap.set(interpretation.id, refs);
    const thread = getOrCreateFollowupThread(interpretation.id);
    if (refs.modelSelect) {
        populateQuestionModelSelect(refs.modelSelect, thread.selectedModelId);
        refs.modelSelect.addEventListener('change', function(): void {
            const currentThread = getOrCreateFollowupThread(interpretation.id);
            currentThread.selectedModelId = refs.modelSelect?.value || null;
        });
    }
    const translationId = translation.id;
    const entryId = entry.id;
    const interpretationId = interpretation.id;
    if (refs.regenerateBtn) {
        refs.regenerateBtn.addEventListener('click', function(): void {
            void regenerateInterpretation(translationId, entryId, interpretationId);
        });
    }
    if (refs.removeBtn) {
        refs.removeBtn.addEventListener('click', function(): void {
            void removeInterpretationAlternative(translationId, entryId, interpretationId);
        });
    }
    if (refs.askBtn && refs.inputEl) {
        refs.askBtn.addEventListener('click', function(): void {
            const questionText = refs.inputEl?.value.trim() || refs.inputEl?.placeholder || 'Tell me more.';
            const selectedModelId = refs.modelSelect?.value || null;
            void askInterpretationFollowup(translationId, entryId, interpretationId, questionText, selectedModelId);
        });
    }
    return refs;
}

/**
 * Renders the stored follow-up history for an interpretation card.
 * @param {InterpretationAlternativeRefs} refs - Card refs
 * @returns {void}
 */
function renderFollowupThread(refs: InterpretationAlternativeRefs): void {
    if (!refs.historyEl) return;
    const thread = getOrCreateFollowupThread(refs.interpretationId);
    refs.historyEl.innerHTML = '';
    for (const qa of thread.previousQA) {
        const historyRefs = appendQuickQuestionHistoryItem(refs.historyEl, qa.question, false, qa.modelName || (qa.model ? getModelName(qa.model) : ''));
        if (historyRefs) {
            historyRefs.answerEl.innerHTML = renderMarkdown(qa.answer);
        }
    }
    if (refs.modelSelect) {
        populateQuestionModelSelect(refs.modelSelect, thread.selectedModelId);
    }
}

/**
 * Updates one interpretation card from its interpretation state.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Translation alternative
 * @param {InterpretationAlternative} interpretation - Interpretation state
 * @param {InterpretationAlternativeRefs} refs - Captured card refs
 * @returns {void}
 */
function updateInterpretationAlternativeContent(
    translation: Translation,
    entry: TranslationEntry,
    interpretation: InterpretationAlternative,
    refs: InterpretationAlternativeRefs
): void {
    const isBusy = interpretation.status === 'pending' || interpretation.status === 'streaming';
    if (refs.modelEl) {
        refs.modelEl.textContent = getAlternativeModelLabel(interpretation.model, interpretation.modelName);
    }
    if (refs.spinnerEl) {
        refs.spinnerEl.style.display = isBusy && !interpretation.text ? 'block' : 'none';
    }
    if (refs.regenerateBtn) refs.regenerateBtn.style.display = isBusy ? 'none' : 'inline-block';
    if (refs.removeBtn) refs.removeBtn.style.display = isBusy ? 'none' : 'inline-block';
    if (refs.errorEl) {
        refs.errorEl.style.display = interpretation.status === 'error' ? 'block' : 'none';
        refs.errorEl.textContent = interpretation.error ?? '';
    }
    if (refs.markdownEl) {
        refs.markdownEl.innerHTML = interpretation.text ? renderMarkdown(interpretation.text) : '';
    }
    if (refs.rawEl) {
        refs.rawEl.textContent = '';
    }

    const isAvailable = interpretation.status === 'complete' && interpretation.text.trim().length > 0;
    if (refs.followupEl) {
        refs.followupEl.style.display = isAvailable ? '' : 'none';
    }
    if (isAvailable) {
        renderFollowupThread(refs);
        const jobActive = interpretationFollowupJobs.has(interpretation.id);
        if (refs.modelSelect) refs.modelSelect.disabled = jobActive;
        if (refs.inputEl) refs.inputEl.disabled = jobActive;
        if (refs.askBtn) refs.askBtn.disabled = jobActive;
    }
    if (refs.thinkingEl && !interpretationStreamingStateMap.has(interpretation.id)) {
        refs.thinkingEl.style.display = 'none';
    }
}

/**
 * Creates and updates the interpretation group for one translation alternative.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Translation alternative
 * @param {HTMLElement} container - Section content container
 * @returns {void}
 */
function renderInterpretationGroup(translation: Translation, entry: TranslationEntry, container: HTMLElement): void {
    const template = document.getElementById('interpretation-group-template') as HTMLTemplateElement | null;
    if (!template) return;
    const clone = template.content.cloneNode(true) as DocumentFragment;
    const root = clone.firstElementChild as HTMLElement;
    root.dataset.entryId = entry.id;
    const refs: InterpretationGroupRefs = {
        entryId: entry.id,
        root: root,
        modelEl: root.querySelector('.interpretation-group-model') as HTMLElement | null,
        addBtn: root.querySelector('.add-interpretation-btn') as HTMLButtonElement | null,
        container: root.querySelector('.interpretation-alternatives-container') as HTMLElement | null
    };
    interpretationGroupRefsMap.set(entry.id, refs);
    if (refs.modelEl) {
        refs.modelEl.textContent = 'Translation: ' + getAlternativeModelLabel(entry.model, entry.modelName);
    }
    const translationId = translation.id;
    const entryId = entry.id;
    if (refs.addBtn) {
        refs.addBtn.disabled = entry.status !== 'complete' || !entry.translation.trim();
        refs.addBtn.addEventListener('click', function(): void {
            void addInterpretationWithPicker(translationId, entryId);
        });
    }
    if (refs.container) {
        for (const interpretation of entry.interpretations) {
            const cardRefs = createInterpretationAlternativeCard(translation, entry, interpretation);
            updateInterpretationAlternativeContent(translation, entry, interpretation, cardRefs);
            refs.container.appendChild(cardRefs.root);
        }
    }
    container.appendChild(root);
}

/**
 * Creates a section column from the column template.
 * @param {string} label - Column heading
 * @param {(() => void) | null} regenerateHandler - Optional regenerate action
 * @returns {{ root: HTMLElement; body: HTMLElement; regenerateBtn: HTMLButtonElement | null }} Column parts
 */
function createSectionColumn(label: string, regenerateHandler: (() => void) | null): { root: HTMLElement; body: HTMLElement; regenerateBtn: HTMLButtonElement | null } {
    const template = document.getElementById('section-column-template') as HTMLTemplateElement | null;
    if (!template) {
        throw new Error('section-column-template missing');
    }
    const clone = template.content.cloneNode(true) as DocumentFragment;
    const root = clone.firstElementChild as HTMLElement;
    const modelEl = root.querySelector('.translation-section-column-model') as HTMLElement | null;
    const body = root.querySelector('.translation-section-column-body') as HTMLElement;
    const regenerateBtn = root.querySelector('.section-column-regenerate-btn') as HTMLButtonElement | null;
    if (modelEl) modelEl.textContent = label;
    if (regenerateBtn) {
        if (regenerateHandler) {
            regenerateBtn.style.display = '';
            regenerateBtn.addEventListener('click', regenerateHandler);
        } else {
            regenerateBtn.style.display = 'none';
        }
    }
    return { root, body, regenerateBtn };
}

/**
 * Renders the literal section column body.
 * @param {HTMLElement} body - Column body
 * @param {TranslationEntry} entry - Translation alternative
 * @returns {void}
 */
function renderLiteralColumnBody(body: HTMLElement, entry: TranslationEntry): void {
    const busy = entry.literalPending === true || literalStreamingStateMap.has(entry.id);
    if (busy) {
        body.innerHTML = '<div class="spinner-border spinner-border-sm" role="status"></div><span style="margin-left: 0.5rem;">Retranslating...</span>';
    } else {
        body.innerHTML = entry.literalRetranslation ? renderMarkdown(entry.literalRetranslation) : '';
    }
}

/**
 * Renders the word section column body.
 * @param {HTMLElement} body - Column body
 * @param {TranslationEntry} entry - Translation alternative
 * @returns {void}
 */
function renderWordsColumnBody(body: HTMLElement, entry: TranslationEntry): void {
    if (entry.wordPending) {
        body.innerHTML = '<div class="spinner-border spinner-border-sm" role="status"></div><span style="margin-left: 0.5rem;">Loading definitions...</span>';
        return;
    }
    renderWordContent(body, entry);
}

/**
 * Renders the active section tab content for an input/output message.
 * @param {Translation} translation - Owning translation
 * @param {TranslationDomRefs} refs - Message-level refs
 * @returns {void}
 */
function renderActiveSection(translation: Translation, refs: TranslationDomRefs): void {
    const content = refs.sectionContentEl;
    if (!content) return;
    ensureEntries(translation);
    let tab: SectionTab = activeSectionByTranslation.get(translation.id) ?? 'literal';
    if (translation.pill === 'input' && tab === 'interpretation') {
        tab = 'literal';
    }
    activeSectionByTranslation.set(translation.id, tab);
    refs.sectionTabs.forEach(function(button: HTMLButtonElement, section: SectionTab): void {
        const selected = section === tab;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
    });

    for (const entry of translation.entries) {
        interpretationGroupRefsMap.delete(entry.id);
        for (const interpretation of entry.interpretations) {
            interpretationRefsMap.delete(interpretation.id);
        }
    }
    content.innerHTML = '';
    refs.sectionBodies.clear();

    const activeEntry = resolveActiveAlternative(translation);

    if (tab === 'interpretation') {
        content.classList.remove('translation-section-columns');
        if (activeEntry) {
            renderInterpretationGroup(translation, activeEntry, content);
        }
        return;
    }

    content.classList.add('translation-section-columns');
    const entries: TranslationEntry[] = translation.pill === 'input' && (tab === 'literal' || tab === 'words')
        ? [getSourceSectionsEntry(translation)].filter(function(entry: TranslationEntry | null): entry is TranslationEntry { return entry !== null; })
        : (activeEntry ? [activeEntry] : []);
    const sharedSource = translation.pill === 'input' && (tab === 'literal' || tab === 'words');

    for (const entry of entries) {
        const label = sharedSource ? 'Source text' : getAlternativeModelLabel(entry.model, entry.modelName);
        let regenerateHandler: (() => void) | null = null;
        const sectionText = tab === 'literal' || tab === 'words'
            ? (translation.pill === 'input' ? entry.source : entry.translation)
            : '';
        const sectionBusy = tab === 'literal'
            ? (entry.literalPending === true || literalStreamingStateMap.has(entry.id))
            : entry.wordPending === true;
        const statusReady = translation.pill === 'input' || entry.status === 'complete';
        if (tab === 'literal' && currentLiteralModel && statusReady && !sectionBusy && sectionText.trim()) {
            regenerateHandler = function(): void {
                void regenerateLiteralSection(translation.id, entry.id);
            };
        } else if (tab === 'words' && currentWordDefModel && statusReady && !sectionBusy && sectionText.trim()) {
            regenerateHandler = function(): void {
                void regenerateWordDefinitions(translation.id, entry.id);
            };
        }
        const column = createSectionColumn(label, regenerateHandler);
        refs.sectionBodies.set(entry.id, column.body);
        if (tab === 'literal') {
            renderLiteralColumnBody(column.body, entry);
        } else if (tab === 'words') {
            renderWordsColumnBody(column.body, entry);
        } else if (tab === 'explanation') {
            column.body.innerHTML = entry.explanation ? renderMarkdown(entry.explanation) : '';
        } else if (tab === 'nuances') {
            column.body.innerHTML = entry.nuances ? renderMarkdown(entry.nuances) : '';
        }
        content.appendChild(column.root);
    }
}

/**
 * Selects the active section tab for a message and re-renders it.
 * @param {string} translationId - Translation id
 * @param {SectionTab} tab - Section to show
 * @returns {void}
 */
function setActiveSectionTab(translationId: string, tab: SectionTab): void {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    activeSectionByTranslation.set(translationId, tab);
    const refs = domRefsMap.get(translation);
    if (refs) renderActiveSection(translation, refs);
}

/**
 * Updates question/context item content using the existing single-entry layout.
 * @param {Translation} translation - Question or context message
 * @param {TranslationDomRefs} refs - Captured item refs
 * @returns {void}
 */
function updateSingleEntryItemContent(translation: Translation, refs: TranslationDomRefs): void {
    const entry = getPrimaryAlternative(translation);
    const entrySource = entry?.source ?? '';
    const entryTranslation = entry?.translation ?? '';
    if (refs.sourceEl) refs.sourceEl.innerHTML = renderMarkdown(normalizeForMarkdown(entrySource));
    paintReplyQuote(translation, refs);
    if (refs.replyToBtn) {
        refs.replyToBtn.style.display = (translation.status === 'complete' || translation.status === 'error') ? '' : 'none';
    }
    if (refs.promptEl) refs.promptEl.textContent = entry?.prompt ?? '';
    if (refs.charCountEl) refs.charCountEl.textContent = `(${entrySource.length}/—)`;

    const isQuestion = translation.pill === 'question';
    if (translation.status === 'pending' || translation.status === 'streaming') {
        if (refs.spinnerEl) refs.spinnerEl.style.display = 'block';
        if (refs.errorEl) refs.errorEl.style.display = 'none';
        if (refs.targetEl) refs.targetEl.innerHTML = '';
        if (refs.regenerateAnswerBtn) refs.regenerateAnswerBtn.style.display = 'none';
        if (refs.copyAnswerBtn) refs.copyAnswerBtn.style.display = 'none';
        if (refs.saveAnswerBtn) refs.saveAnswerBtn.style.display = 'none';
        if (refs.stopGenerationBtn) refs.stopGenerationBtn.style.display = 'inline-block';
        if (refs.retryBtn) refs.retryBtn.style.display = 'none';
    } else if (translation.status === 'error') {
        if (refs.spinnerEl) refs.spinnerEl.style.display = 'none';
        if (refs.targetEl) refs.targetEl.innerHTML = '';
        if (refs.regenerateAnswerBtn) refs.regenerateAnswerBtn.style.display = isQuestion ? 'inline-block' : 'none';
        if (refs.copyAnswerBtn) refs.copyAnswerBtn.style.display = isQuestion ? 'inline-block' : 'none';
        if (refs.saveAnswerBtn) refs.saveAnswerBtn.style.display = isQuestion ? 'inline-block' : 'none';
        if (refs.stopGenerationBtn) refs.stopGenerationBtn.style.display = 'none';
        if (refs.retryBtn) refs.retryBtn.style.display = '';
        if (refs.errorEl) {
            refs.errorEl.style.display = 'block';
            if (refs.errorMessageEl) refs.errorMessageEl.textContent = translation.error ?? 'Translation failed';
        }
    } else {
        if (refs.spinnerEl) refs.spinnerEl.style.display = 'none';
        if (refs.errorEl) refs.errorEl.style.display = 'none';
        if (refs.stopGenerationBtn) refs.stopGenerationBtn.style.display = 'none';
        if (refs.retryBtn) refs.retryBtn.style.display = isQuestion ? 'none' : 'none';
        if (refs.targetEl) {
            if (isQuestion) {
                if (!/\S/.test(entryTranslation)) {
                    refs.targetEl.innerHTML = '';
                    if (refs.errorEl) {
                        refs.errorEl.style.display = 'block';
                        if (refs.errorMessageEl) refs.errorMessageEl.textContent = 'Translation returned empty content. Try again.';
                    }
                } else {
                    refs.targetEl.innerHTML = renderMarkdown(entryTranslation);
                }
            }
        }
        if (isQuestion && refs.targetEl) {
            const hasAnswer = /\S/.test(entryTranslation);
            if (translation.answerCollapsed) {
                refs.targetEl.classList.add('answer-collapsed');
            } else {
                refs.targetEl.classList.remove('answer-collapsed');
            }
            if (refs.regenerateAnswerBtn) refs.regenerateAnswerBtn.style.display = hasAnswer && !translation.answerCollapsed ? 'inline-block' : 'none';
            if (refs.copyAnswerBtn) refs.copyAnswerBtn.style.display = hasAnswer && !translation.answerCollapsed ? 'inline-block' : 'none';
            if (refs.saveAnswerBtn) refs.saveAnswerBtn.style.display = hasAnswer && !translation.answerCollapsed ? 'inline-block' : 'none';
            if (refs.toggleAnswerBtn) refs.toggleAnswerBtn.textContent = translation.answerCollapsed ? '▼' : '▲';
        }
    }
}

/**
 * Updates an input/output message item including all alternatives and sections.
 * @param {Translation} translation - Translation message
 * @param {TranslationDomRefs} refs - Captured item refs
 * @returns {void}
 */
function updateMessageItemContent(translation: Translation, refs: TranslationDomRefs): void {
    ensureEntries(translation);
    const primary = getPrimaryAlternative(translation);
    if (!primary) return;
    if (refs.sourceEl) refs.sourceEl.innerHTML = renderMarkdown(normalizeForMarkdown(primary.source));
    paintReplyQuote(translation, refs);
    if (refs.replyToBtn) {
        refs.replyToBtn.style.display = (translation.status === 'complete' || translation.status === 'error') ? '' : 'none';
    }
    if (refs.promptEl) refs.promptEl.textContent = primary.prompt;
    if (refs.charCountEl) {
        refs.charCountEl.textContent = `(${primary.source.length}/${primary.translation.length})`;
    }
    syncTranslationAlternativeTabs(translation, refs);
    syncTranslationAlternativeColumns(translation, refs);
    renderActiveSection(translation, refs);
    if (refs.sectionsArea && refs.toggleSectionsBtn) {
        refs.sectionsArea.classList.toggle('translation-sections-collapsed', translation.sectionsCollapsed === true);
        refs.toggleSectionsBtn.textContent = translation.sectionsCollapsed ? '▼' : '▲';
    }
}

/**
 * Updates a translation item's dynamic fields in the DOM using captured DOM refs.
 * @param {Translation} translation - Translation object with updated data
 * @param {TranslationDomRefs} [existingRefs] - Optional captured refs
 * @returns {void}
 */
function updateTranslationItemContent(translation: Translation, existingRefs?: TranslationDomRefs): void {
    const refs = existingRefs ?? domRefsMap.get(translation);
    if (!refs) return;
    refs.element.dataset.pill = translation.pill;
    ensureEntries(translation);
    if (translation.pill === 'input' || translation.pill === 'output') {
        updateMessageItemContent(translation, refs);
    } else {
        updateSingleEntryItemContent(translation, refs);
    }
}

/**
 * Looks up the captured DOM refs for a translation and updates the item's DOM.
 * @param {Translation} translation - Translation object with updated data
 * @returns {void}
 */
function updateTranslationItem(translation: Translation): void {
    updateTranslationItemContent(translation);
}

/**
 * Disposes DOM refs belonging to one translation alternative and its interpretations.
 * @param {string} entryId - Translation alternative id
 * @returns {void}
 */
function disposeAlternativeDomState(entryId: string): void {
    const altRefs = alternativeRefsMap.get(entryId);
    if (altRefs) {
        alternativeRefsMap.delete(entryId);
    }
    const groupRefs = interpretationGroupRefsMap.get(entryId);
    if (groupRefs) {
        interpretationGroupRefsMap.delete(entryId);
    }
}

/**
 * Disposes all DOM refs and ephemeral UI state belonging to a translation.
 * @param {Translation} translation - Translation being removed
 * @returns {void}
 */
function disposeTranslationDomState(translation: Translation): void {
    domRefsMap.delete(translation);
    activeSectionByTranslation.delete(translation.id);
    activeAlternativeByTranslation.delete(translation.id);
    const entries = translation.entries ?? [];
    for (const entry of entries) {
        disposeAlternativeDomState(entry.id);
        for (const interpretation of entry.interpretations ?? []) {
            interpretationRefsMap.delete(interpretation.id);
        }
    }
}

/**
 * Shows a promise-based model picker modal.
 * @param {{ title: string; description: string; initialModelId: string | null; confirmLabel: string }} options - Picker options
 * @returns {Promise<string | null>} Selected model id, or null when cancelled
 */
function showModelPickerModal(options: { title: string; description: string; initialModelId: string | null; confirmLabel: string }): Promise<string | null> {
    return new Promise(function(resolve): void {
        const template = document.getElementById('model-picker-modal-template') as HTMLTemplateElement | null;
        if (!template) {
            resolve(null);
            return;
        }
        const clone = template.content.cloneNode(true) as DocumentFragment;
        const modalEl = clone.firstElementChild as HTMLElement;
        const titleEl = modalEl.querySelector('.modal-title') as HTMLElement | null;
        const descEl = modalEl.querySelector('.model-picker-description') as HTMLElement | null;
        const selectEl = modalEl.querySelector('.model-picker-select') as HTMLSelectElement | null;
        const confirmBtn = modalEl.querySelector('.model-picker-confirm-btn') as HTMLButtonElement | null;
        const cancelBtn = modalEl.querySelector('.model-picker-cancel-btn') as HTMLButtonElement | null;
        const closeBtn = modalEl.querySelector('.model-picker-close-btn') as HTMLButtonElement | null;
        if (titleEl) titleEl.textContent = options.title;
        if (descEl) descEl.textContent = options.description;
        if (selectEl) {
            populateModelSelect(selectEl, approvedModels, { includeDefault: false, selectedModelId: options.initialModelId });
        }
        if (confirmBtn) {
            confirmBtn.textContent = options.confirmLabel;
            confirmBtn.disabled = !selectEl || selectEl.options.length === 0;
        }
        let resolved = false;
        function finish(value: string | null): void {
            if (resolved) return;
            resolved = true;
            resolve(value);
            modal.hide();
        }
        const modal = new Modal(modalEl);
        modalEl.addEventListener('hidden.bs.modal', function(): void {
            if (!resolved) {
                resolved = true;
                resolve(null);
            }
            if (modalEl.isConnected) modalEl.remove();
        });
        if (confirmBtn && selectEl) {
            confirmBtn.addEventListener('click', function(): void {
                finish(selectEl.value || null);
            });
        }
        if (cancelBtn) cancelBtn.addEventListener('click', function(): void { finish(null); });
        if (closeBtn) closeBtn.addEventListener('click', function(): void { finish(null); });
        document.body.appendChild(clone);
        modal.show();
    });
}

/**
 * Opens the model picker and adds a translation alternative when confirmed.
 * @param {string} translationId - Translation message id
 * @returns {Promise<void>}
 */
async function addTranslationAlternativeWithPicker(translationId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    const primary = translation ? getPrimaryAlternative(translation) : null;
    const model = await showModelPickerModal({
        title: 'Add translation alternative',
        description: 'Choose a model for another side-by-side translation.',
        initialModelId: primary?.model || getTranslationModelToUse(await loadSession(currentSessionId)),
        confirmLabel: 'Add translation'
    });
    if (!model) return;
    await addTranslationAlternative(translationId, model);
}

/**
 * Opens the model picker and adds an interpretation alternative when confirmed.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @returns {Promise<void>}
 */
async function addInterpretationWithPicker(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    const entry = translation ? getAlternativeById(translation, entryId) : undefined;
    const model = await showModelPickerModal({
        title: 'Add interpretation alternative',
        description: 'Choose a model to interpret this translation.',
        initialModelId: currentInterpretationModel ?? entry?.interpretations[0]?.model ?? null,
        confirmLabel: 'Add interpretation'
    });
    if (!model) return;
    await addInterpretationAlternative(translationId, entryId, model);
}

/**
 * Renders a single translation item, creating or updating its DOM element.
 * @param {HTMLElement} container - Container element
 * @param {Translation} translation - Translation object
 * @param {'top' | 'bottom' | 'chronological'} [insertPosition='top'] - Where a newly created item is inserted
 * @returns {void}
 */
function renderTranslationItem(container: HTMLElement, translation: Translation, insertPosition: 'top' | 'bottom' | 'chronological' = 'top'): void {
    const elementId = 'translation-' + translation.id;
    let element = document.getElementById(elementId);
    if (element && !domRefsMap.get(translation)) {
        element.remove();
        element = null;
    }

    if (!element) {
        const template = document.getElementById(getItemTemplateId(translation.pill)) as HTMLTemplateElement | null;
        if (!template) return;
        const clone = template.content.cloneNode(true) as DocumentFragment;
        element = clone.firstElementChild as HTMLElement;
        element.id = elementId;
        element.dataset.pill = translation.pill;

        const sectionTabs = new Map<SectionTab, HTMLButtonElement>();
        element.querySelectorAll('.translation-section-tab').forEach(function(node: Element): void {
            const button = node as HTMLButtonElement;
            const section = button.dataset.section as SectionTab | undefined;
            if (section) sectionTabs.set(section, button);
        });
        const refs: TranslationDomRefs = {
            element: element,
            sourceEl: element.querySelector('.translation-source') as HTMLElement | null,
            targetEl: element.querySelector('.translation-target') as HTMLElement | null,
            thinkingEl: element.querySelector('.translation-thinking') as HTMLElement | null,
            thinkingContentEl: element.querySelector('.thinking-content') as HTMLElement | null,
            spinnerEl: element.querySelector('.translation-spinner') as HTMLElement | null,
            errorEl: element.querySelector('.translation-error') as HTMLElement | null,
            errorMessageEl: element.querySelector('.error-message') as HTMLElement | null,
            promptEl: element.querySelector('.translation-prompt') as HTMLElement | null,
            charCountEl: element.querySelector('.translation-char-count') as HTMLElement | null,
            sectionsArea: element.querySelector('.translation-sections-area') as HTMLElement | null,
            toggleSectionsBtn: element.querySelector('.toggle-sections-btn') as HTMLButtonElement | null,
            toggleAnswerBtn: element.querySelector('.toggle-answer-btn') as HTMLButtonElement | null,
            retryBtn: element.querySelector('.retry-btn') as HTMLButtonElement | null,
            regenerateAnswerBtn: element.querySelector('.regenerate-answer-btn') as HTMLButtonElement | null,
            stopGenerationBtn: element.querySelector('.stop-generation-btn') as HTMLButtonElement | null,
            copySourceBtn: element.querySelector('.copy-source-btn') as HTMLButtonElement | null,
            copyTargetBtn: element.querySelector('.copy-target-btn') as HTMLButtonElement | null,
            copyAnswerBtn: element.querySelector('.copy-answer-btn') as HTMLButtonElement | null,
            saveAnswerBtn: element.querySelector('.save-answer-btn') as HTMLButtonElement | null,
            editArea: element.querySelector('.translation-edit-area') as HTMLElement | null,
            editSource: element.querySelector('.translation-edit-source') as HTMLTextAreaElement | null,
            editIntent: element.querySelector('.translation-edit-intent') as HTMLTextAreaElement | null,
            retranslateBtn: element.querySelector('.retranslate-btn') as HTMLButtonElement | null,
            addContextBtn: element.querySelector('.add-context-from-edit-btn') as HTMLButtonElement | null,
            editToggleBtn: element.querySelector('.edit-toggle-btn') as HTMLButtonElement | null,
            quickQuestionBtn: element.querySelector('.quick-question-btn') as HTMLButtonElement | null,
            includeInContextToggle: element.querySelector('.include-in-context-toggle') as HTMLInputElement | null,
            replyQuoteEl: element.querySelector('.translation-reply-quote') as HTMLElement | null,
            replyQuoteRoleEl: element.querySelector('.translation-reply-role') as HTMLElement | null,
            replyQuoteTimeEl: element.querySelector('.translation-reply-time') as HTMLElement | null,
            replyQuoteTextEl: element.querySelector('.translation-reply-text') as HTMLElement | null,
            replyQuoteSecondaryEl: element.querySelector('.translation-reply-secondary') as HTMLElement | null,
            replyQuoteEditBtn: element.querySelector('.translation-reply-edit-btn') as HTMLButtonElement | null,
            replyQuoteRemoveBtn: element.querySelector('.translation-reply-remove-btn') as HTMLButtonElement | null,
            replyToBtn: element.querySelector('.reply-to-btn') as HTMLButtonElement | null,
            alternativesContainer: element.querySelector('.translation-alternatives-container') as HTMLElement | null,
            alternativeTabsEl: element.querySelector('.translation-alternative-tabs') as HTMLElement | null,
            alternativeTabRefs: new Map<string, TranslationAlternativeTabRefs>(),
            sectionTabs: sectionTabs,
            sectionContentEl: element.querySelector('.translation-section-content') as HTMLElement | null,
            sectionBodies: new Map<string, HTMLElement>(),
            deleteBtn: element.querySelector('.delete-translation-btn') as HTMLButtonElement | null,
            saveContextBtn: element.querySelector('.save-context-btn') as HTMLButtonElement | null
        };
        domRefsMap.set(translation, refs);
        wireTranslationItemControls(translation, refs);

        if (insertPosition === 'bottom') {
            container.appendChild(element);
        } else if (insertPosition === 'chronological') {
            insertItemChronologically(container, element, translation);
        } else {
            container.insertBefore(element, container.firstChild);
        }
    }

    updateTranslationItemContent(translation);
}

/**
 * Wires message-level controls for a newly created translation item.
 * @param {Translation} translation - Owning translation
 * @param {TranslationDomRefs} refs - Captured message-level refs
 * @returns {void}
 */
function wireTranslationItemControls(translation: Translation, refs: TranslationDomRefs): void {
    const translationId = translation.id;

    if (refs.retryBtn) {
        refs.retryBtn.addEventListener('click', function(): void { void retryTranslation(translationId); });
    }
    if (refs.deleteBtn) {
        refs.deleteBtn.addEventListener('click', function(): void { void deleteTranslation(translationId); });
    }
    if (refs.saveContextBtn) {
        refs.saveContextBtn.addEventListener('click', function(): void { saveContextEdit(translationId); });
    }
    if (refs.copySourceBtn) {
        refs.copySourceBtn.addEventListener('click', function(): void {
            const t = allTranslations.find(function(x) { return x.id === translationId; });
            if (!t) return;
            const source = getPrimaryAlternative(t)?.source ?? '';
            navigator.clipboard.writeText(source).catch(function(): void { console.log('Failed to copy source text'); });
        });
    }
    if (refs.copyTargetBtn) {
        refs.copyTargetBtn.addEventListener('click', function(): void {
            const t = allTranslations.find(function(x) { return x.id === translationId; });
            if (!t) return;
            const text = getPrimaryAlternative(t)?.translation ?? '';
            navigator.clipboard.writeText(text).catch(function(): void { console.log('Failed to copy translation text'); });
        });
    }
    if (refs.copyAnswerBtn) {
        refs.copyAnswerBtn.addEventListener('click', function(): void {
            const t = allTranslations.find(function(x) { return x.id === translationId; });
            if (!t) return;
            const text = getPrimaryAlternative(t)?.translation ?? '';
            navigator.clipboard.writeText(text).catch(function(): void { console.log('Failed to copy answer text'); });
        });
    }
    if (refs.saveAnswerBtn) {
        refs.saveAnswerBtn.addEventListener('click', function(): void {
            const t = allTranslations.find(function(x) { return x.id === translationId; });
            if (!t) return;
            const text = getPrimaryAlternative(t)?.translation ?? '';
            if (!text) return;
            const blob = new Blob([text], { type: 'text/markdown' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'answer.md';
            a.click();
            URL.revokeObjectURL(url);
        });
    }
    if (refs.retranslateBtn) {
        refs.retranslateBtn.addEventListener('click', function(): void {
            const newSource = refs.editSource?.value.trim() ?? '';
            if (!newSource) {
                ui.displayError('Source text cannot be empty');
                return;
            }
            if (refs.editArea) refs.editArea.style.display = 'none';
            if (translation.pill === 'question') {
                const entry = getPrimaryAlternative(translation);
                if (entry) entry.source = newSource;
                void retryTranslation(translation.id);
            } else {
                const newIntent = refs.editIntent?.value.trim() ?? '';
                void retranslateFromEdit(translation.id, newSource, newIntent);
            }
        });
    }
    if (refs.addContextBtn) {
        const seedTimestamp = translation.timestamp - 1000;
        refs.addContextBtn.addEventListener('click', function(): void {
            if (refs.editArea) refs.editArea.style.display = 'none';
            void showContextNoteModal(seedTimestamp);
        });
    }
    if (refs.editToggleBtn && refs.editArea) {
        refs.editToggleBtn.addEventListener('click', function(): void {
            const entry = getPrimaryAlternative(translation);
            if (refs.editSource) refs.editSource.value = entry?.source ?? '';
            if (refs.editIntent) refs.editIntent.value = entry?.intent ?? '';
            refs.editArea!.style.display = refs.editArea!.style.display === 'none' ? 'block' : 'none';
        });
    }
    if (refs.quickQuestionBtn && translation.pill === 'context') {
        refs.quickQuestionBtn.addEventListener('click', function(): void {
            if (quickQuestionModalOpen) return;
            const entry = getPrimaryAlternative(translation);
            showQuickQuestionModal({
                kind: 'contextNote',
                sourceText: entry?.source ?? '',
                systemPrompt: QUICK_QUESTION_NOTE_PROMPT,
                placeholderQuestion: 'What implications does this have?'
            });
        });
    }
    if (refs.quickQuestionBtn && translation.pill === 'input') {
        refs.quickQuestionBtn.addEventListener('click', function(): void {
            if (quickQuestionModalOpen) return;
            const entry = getPrimaryAlternative(translation);
            showQuickQuestionModal({
                kind: 'sourceMessage',
                sourceText: entry?.source ?? '',
                systemPrompt: QUICK_QUESTION_MESSAGE_PROMPT,
                placeholderQuestion: 'What are the nuances of this message?',
                replyTo: translation.replyTo
            });
        });
    }
    if (refs.regenerateAnswerBtn) {
        refs.regenerateAnswerBtn.addEventListener('click', function(): void { void retryTranslation(translationId); });
    }
    if (refs.stopGenerationBtn) {
        refs.stopGenerationBtn.addEventListener('click', function(): void { stopGeneration(translationId); });
    }
    refs.sectionTabs.forEach(function(button: HTMLButtonElement, section: SectionTab): void {
        button.addEventListener('click', function(): void {
            setActiveSectionTab(translationId, section);
        });
    });
    setupToggleHandler(refs, translation);
    if (translation.pill === 'question' && refs.includeInContextToggle) {
        refs.includeInContextToggle.checked = translation.includeInContext === true;
        refs.includeInContextToggle.addEventListener('change', function(): void {
            translation.includeInContext = refs.includeInContextToggle!.checked;
            void saveSessionTranslation(currentSessionId, translation);
        });
    }
    wireReplyControls(translation, refs);
}

/**
 * Renders all translations in the single pane, sorted by timestamp descending.
 * @returns {void}
 */
export function renderAllTranslations(): void {
    const container = document.getElementById('translations-container');
    if (!container) return;

    const sorted = [...allTranslations].sort(function(a, b) { return b.timestamp - a.timestamp; });
    const neededIds = new Set(sorted.map(function(t) { return 'translation-' + t.id; }));
    const existing = container.querySelectorAll('.translation-item');
    existing.forEach(function(el): void {
        if (!neededIds.has(el.id)) {
            el.remove();
        }
    });
    for (const [translation, refs] of Array.from(domRefsMap.entries())) {
        if (!allTranslations.includes(translation)) {
            refs.element.remove();
            disposeTranslationDomState(translation);
        }
    }
    const oldestFirst = [...sorted].reverse();
    for (const translation of oldestFirst) {
        renderTranslationItem(container, translation);
    }
}

/**
 * Renders translations for the specified pane (legacy, redirects to renderAllTranslations).
 * @param {'input' | 'output'} _pill - Ignored
 * @returns {void}
 */
export function renderTranslations(_pill: 'input' | 'output'): void {
    renderAllTranslations();
}

/**
 * Cancels the active translation stream for one translation alternative.
 * @param {string} entryId - Translation alternative id
 * @returns {void}
 */
function cancelTranslationJob(entryId: string): void {
    const state = streamingStateMap.get(entryId);
    if (state) {
        state.abort();
        streamingStateMap.delete(entryId);
    }
}

/**
 * Cancels the active literal stream for one translation alternative.
 * @param {string} entryId - Translation alternative id
 * @returns {void}
 */
function cancelLiteralJob(entryId: string): void {
    const state = literalStreamingStateMap.get(entryId);
    if (state) {
        state.abort();
        literalStreamingStateMap.delete(entryId);
    }
}

/**
 * Invalidates an active word-definition request for one translation alternative.
 * @param {string} entryId - Translation alternative id
 * @returns {void}
 */
function invalidateWordJob(entryId: string): void {
    wordJobs.delete(entryId);
}

/**
 * Cancels the active interpretation stream for one interpretation alternative.
 * @param {string} interpretationId - Interpretation id
 * @returns {void}
 */
function cancelInterpretationJob(interpretationId: string): void {
    const state = interpretationStreamingStateMap.get(interpretationId);
    if (state) {
        state.abort();
        interpretationStreamingStateMap.delete(interpretationId);
    }
}

/**
 * Cancels the active follow-up stream for one interpretation alternative.
 * @param {string} interpretationId - Interpretation id
 * @returns {void}
 */
function cancelFollowupJob(interpretationId: string): void {
    const job = interpretationFollowupJobs.get(interpretationId);
    if (job) {
        job.abort();
        interpretationFollowupJobs.delete(interpretationId);
    }
}

/**
 * Cancels all jobs belonging to one translation alternative.
 * @param {string} entryId - Translation alternative id
 * @param {boolean} includeInterpretations - Whether to cancel interpretation/follow-up jobs too
 * @returns {void}
 */
function cancelJobsForAlternative(entryId: string, includeInterpretations: boolean): void {
    cancelTranslationJob(entryId);
    cancelLiteralJob(entryId);
    invalidateWordJob(entryId);
    if (!includeInterpretations) return;
    const translation = allTranslations.find(function(t: Translation): boolean {
        return t.entries.some(function(entry: TranslationEntry): boolean { return entry.id === entryId; });
    });
    const entry = translation?.entries.find(function(item: TranslationEntry): boolean { return item.id === entryId; });
    if (!entry) return;
    for (const interpretation of entry.interpretations) {
        cancelInterpretationJob(interpretation.id);
        cancelFollowupJob(interpretation.id);
    }
}

/**
 * Aborts all in-flight jobs and clears ephemeral session UI state.
 * @returns {void}
 */
function clearRuntimeStateForSessionChange(): void {
    streamingStateMap.forEach(function(state: StreamingState): void { state.abort(); });
    streamingStateMap.clear();
    literalStreamingStateMap.forEach(function(state: LiteralStreamingState): void { state.abort(); });
    literalStreamingStateMap.clear();
    interpretationStreamingStateMap.forEach(function(state: InterpretationStreamingState): void { state.abort(); });
    interpretationStreamingStateMap.clear();
    interpretationFollowupJobs.forEach(function(job: FollowupStreamingState): void { job.abort(); });
    interpretationFollowupJobs.clear();
    wordJobs.clear();
    autoSectionsStarted.clear();
    followupThreads.clear();
    activeSectionByTranslation.clear();
    activeAlternativeByTranslation.clear();
    domRefsMap.clear();
    alternativeRefsMap.clear();
    interpretationGroupRefsMap.clear();
    interpretationRefsMap.clear();
}

/**
 * Retries a failed translation or question.
 * @param {string} translationId - ID of translation to retry
 * @param {string} [entryId] - Specific translation alternative to retry
 * @returns {Promise<void>}
 */
export async function retryTranslation(translationId: string, entryId?: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    if (translation.pill !== 'input' && translation.pill !== 'output' && translation.pill !== 'question') return;

    const session = await loadSession(currentSessionId);
    if (translation.pill === 'question') {
        const entry = getPrimaryAlternative(translation);
        if (!entry) return;
        const questionModel = getQuestionModelToUse(session);
        if (!config || !config.openRouterApiKey || !questionModel) {
            ui.displayError('No model configured for question');
            return;
        }
        cancelTranslationJob(entry.id);
        translation.status = 'streaming';
        translation.error = null;
        entry.status = 'streaming';
        entry.error = null;
        updateTranslationItem(translation);
        const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
        const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';
        const userMessage = await buildQuestionMessage(entry.source, myLangName);
        await handleQuestionStreaming(translation, userMessage, questionModel, getQuestionReasoningToUse(session));
        return;
    }

    ensureEntries(translation);
    const entry = entryId ? getAlternativeById(translation, entryId) : getPrimaryAlternative(translation);
    if (!entry) return;
    const effectiveModel = entry.model || getTranslationModelToUse(session);
    if (!config || !config.openRouterApiKey || !effectiveModel) {
        ui.displayError('Cannot retry: no model selected or no API key');
        return;
    }
    cancelJobsForAlternative(entry.id, true);
    for (const interpretation of entry.interpretations) {
        followupThreads.delete(interpretation.id);
    }
    resetTranslationAlternativeForGeneration(entry, translation.pill === 'input' && entry.id === getSourceSectionsEntry(translation)?.id);
    autoSectionsStarted.delete(entry.id + ':sections');
    autoSectionsStarted.delete(entry.id + ':interp');
    syncTopLevelFromPrimary(translation);
    updateTranslationItem(translation);
    const systemPrompt = translation.pill === 'input' ? INPUT_SYSTEM_PROMPT : OUTPUT_SYSTEM_PROMPT;
    await handleTranslateStreaming(translation, entry.id, translation.pill, systemPrompt, effectiveModel, getTranslationReasoningToUse(session), {
        skipBackgroundTasks: false
    });
}

/**
 * Resets one translation alternative before regenerating it, clearing derived output.
 * @param {TranslationEntry} entry - Alternative to reset
 * @param {boolean} [preserveSourceSections] - Keep shared input source literal/word data
 * @returns {void}
 */
function resetTranslationAlternativeForGeneration(entry: TranslationEntry, preserveSourceSections: boolean = false): void {
    entry.translation = '';
    entry.explanation = '';
    entry.nuances = '';
    entry.reasoning = '';
    entry.reasoningDetails = '';
    if (!preserveSourceSections) {
        entry.literalRetranslation = undefined;
        entry.literalPending = false;
        entry.wordDefinitions = undefined;
        entry.wordData = undefined;
        entry.wordPending = false;
    } else {
        entry.literalPending = false;
        entry.wordPending = false;
    }
    entry.status = 'streaming';
    entry.error = null;
    entry.interpretations = [];
    entry.generationId = undefined;
    entry.usage = undefined;
    entry.cost = undefined;
}

/**
 * Deletes a translation from the session history and cancels all its jobs.
 * @param {string} translationId - ID of translation to delete
 * @returns {Promise<void>}
 */
export async function deleteTranslation(translationId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;

    ensureEntries(translation);
    for (const entry of translation.entries) {
        cancelJobsForAlternative(entry.id, true);
        for (const interpretation of entry.interpretations) {
            cancelInterpretationJob(interpretation.id);
            cancelFollowupJob(interpretation.id);
            followupThreads.delete(interpretation.id);
        }
    }
    disposeTranslationDomState(translation);

    const element = document.getElementById('translation-' + translationId);
    if (element) element.remove();

    const idx = allTranslations.indexOf(translation);
    if (idx !== -1) allTranslations.splice(idx, 1);

    const timestampIdx = sessionTranslationTimestamps.indexOf(translation.timestamp);
    if (timestampIdx !== -1) sessionTranslationTimestamps.splice(timestampIdx, 1);
    await deleteSessionTranslation(currentSessionId, translation.timestamp);
    sessionActiveDays = groupTimestampsByDay(sessionTranslationTimestamps);
}

/**
 * Adds another translation alternative using the chosen model.
 * @param {string} translationId - Translation message id
 * @param {string} model - Chosen model id
 * @returns {Promise<void>}
 */
export async function addTranslationAlternative(translationId: string, model: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    ensureEntries(translation);
    const primary = getPrimaryAlternative(translation);
    if (!primary) return;
    const session = await loadSession(currentSessionId);
    if (!config || !config.openRouterApiKey || !model) {
        ui.displayError('Cannot add translation: no model selected or no API key');
        return;
    }
    const entry = createPendingTranslationAlternative({
        id: generateUuid(),
        source: primary.source,
        intent: primary.intent,
        model: model,
        modelName: getModelName(model),
        prompt: primary.prompt,
        promptContent: primary.promptContent
    });
    entry.status = 'streaming';
    translation.entries.push(entry);
    activeAlternativeByTranslation.set(translationId, entry.id);
    updateTranslationItem(translation);
    await saveSessionTranslation(currentSessionId, translation);
    const systemPrompt = translation.pill === 'input' ? INPUT_SYSTEM_PROMPT : OUTPUT_SYSTEM_PROMPT;
    await handleTranslateStreaming(translation, entry.id, translation.pill, systemPrompt, model, getTranslationReasoningToUse(session), {
        skipBackgroundTasks: false
    });
}

/**
 * Regenerates one translation alternative in place using its stored model.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Alternative id to regenerate
 * @returns {Promise<void>}
 */
export async function regenerateTranslationAlternative(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    const session = await loadSession(currentSessionId);
    const effectiveModel = entry.model || getTranslationModelToUse(session);
    if (!config || !config.openRouterApiKey || !effectiveModel) {
        ui.displayError('Cannot regenerate: no model selected or no API key');
        return;
    }
    cancelJobsForAlternative(entry.id, true);
    for (const interpretation of entry.interpretations) {
        cancelInterpretationJob(interpretation.id);
        cancelFollowupJob(interpretation.id);
        followupThreads.delete(interpretation.id);
        interpretationRefsMap.delete(interpretation.id);
    }
    interpretationGroupRefsMap.delete(entry.id);
    resetTranslationAlternativeForGeneration(entry, translation.pill === 'input' && entry.id === getSourceSectionsEntry(translation)?.id);
    entry.model = effectiveModel;
    entry.modelName = getModelName(effectiveModel);
    autoSectionsStarted.delete(entry.id + ':sections');
    autoSectionsStarted.delete(entry.id + ':interp');
    syncTopLevelFromPrimary(translation);
    updateTranslationItem(translation);
    await saveSessionTranslation(currentSessionId, translation);
    const systemPrompt = translation.pill === 'input' ? INPUT_SYSTEM_PROMPT : OUTPUT_SYSTEM_PROMPT;
    await handleTranslateStreaming(translation, entry.id, translation.pill, systemPrompt, effectiveModel, getTranslationReasoningToUse(session), {
        skipBackgroundTasks: false
    });
}

/**
 * Removes a translation alternative, keeping at least one alternative.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Alternative id to remove
 * @returns {Promise<void>}
 */
export async function removeTranslationAlternative(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    ensureEntries(translation);
    const index = translation.entries.findIndex(function(entry: TranslationEntry): boolean { return entry.id === entryId; });
    if (index === -1 || translation.entries.length <= 1) return;
    const wasActive = activeAlternativeByTranslation.get(translationId) === entryId;
    const entry = translation.entries[index];
    cancelJobsForAlternative(entry.id, true);
    for (const interpretation of entry.interpretations) {
        cancelInterpretationJob(interpretation.id);
        cancelFollowupJob(interpretation.id);
        followupThreads.delete(interpretation.id);
        interpretationRefsMap.delete(interpretation.id);
    }
    if (translation.pill === 'input' && index === 0) {
        const next = translation.entries[1];
        next.literalRetranslation = entry.literalRetranslation;
        next.literalPending = false;
        next.wordDefinitions = entry.wordDefinitions;
        next.wordData = entry.wordData;
        next.wordPending = false;
    }
    translation.entries.splice(index, 1);
    if (wasActive) {
        const neighbor = translation.entries[Math.min(index, translation.entries.length - 1)];
        if (neighbor) activeAlternativeByTranslation.set(translationId, neighbor.id);
    }
    disposeAlternativeDomState(entry.id);
    interpretationGroupRefsMap.delete(entry.id);
    ensureEntries(translation);
    syncTopLevelFromPrimary(translation);
    await saveSessionTranslation(currentSessionId, translation);
    updateTranslationItem(translation);
}

/**
 * Retranslates an existing translation with edited source and/or intent.
 * @param {string} translationId - ID of translation to retranslate
 * @param {string} newSource - New source text
 * @param {string} newIntent - New intent text
 * @returns {Promise<void>}
 */
export async function retranslateFromEdit(translationId: string, newSource: string, newIntent: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    if (translation.pill !== 'input' && translation.pill !== 'output') return;

    const session = await loadSession(currentSessionId);
    const effectiveModel = getTranslationModelToUse(session);
    if (!config || !effectiveModel || !config.openRouterApiKey) {
        ui.displayError('Cannot retranslate: no model selected or no API key');
        return;
    }
    ensureEntries(translation);
    const previousPrimary = getPrimaryAlternative(translation);
    const oldEntries = translation.entries.slice();
    for (const oldEntry of oldEntries) {
        cancelJobsForAlternative(oldEntry.id, true);
        for (const interpretation of oldEntry.interpretations) {
            cancelInterpretationJob(interpretation.id);
            cancelFollowupJob(interpretation.id);
            followupThreads.delete(interpretation.id);
            interpretationRefsMap.delete(interpretation.id);
        }
        disposeAlternativeDomState(oldEntry.id);
        interpretationGroupRefsMap.delete(oldEntry.id);
    }
    const reasoningLevel = getTranslationReasoningToUse(session);
    const theirLang = LANGUAGES.find(function(l) { return l.id === session?.theirLanguage; });
    const promptName = translation.pill === 'input'
        ? session?.interlocutorName ?? theirLang?.name ?? 'Foreign'
        : 'Me';
    const newEntry = createPendingTranslationAlternative({
        id: generateUuid(),
        source: newSource,
        intent: newIntent,
        model: effectiveModel,
        modelName: getModelName(effectiveModel),
        prompt: promptName,
        promptContent: previousPrimary?.promptContent ?? ''
    });
    newEntry.status = 'streaming';
    translation.status = 'streaming';
    translation.error = null;
    translation.entries = [newEntry];
    translation.activeEntryIndex = 0;
    activeAlternativeByTranslation.set(translationId, newEntry.id);
    syncTopLevelFromPrimary(translation);
    updateTranslationItem(translation);
    const systemPrompt = translation.pill === 'input' ? INPUT_SYSTEM_PROMPT : OUTPUT_SYSTEM_PROMPT;
    await handleTranslateStreaming(translation, newEntry.id, translation.pill, systemPrompt, effectiveModel, reasoningLevel, {
        oldTimestampToDelete: translation.timestamp,
        skipBackgroundTasks: false
    });
}

/**
 * Adds an interpretation alternative to a completed output translation alternative.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @param {string} model - Chosen interpretation model id
 * @returns {Promise<void>}
 */
export async function addInterpretationAlternative(translationId: string, entryId: string, model: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || translation.pill !== 'output') return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry || entry.status !== 'complete' || !entry.translation.trim()) return;
    if (!config || !config.openRouterApiKey || !model) {
        ui.displayError('Cannot add interpretation: no model selected or no API key');
        return;
    }
    const interpretation = createPendingInterpretationAlternative(generateUuid(), model, getModelName(model));
    interpretation.status = 'streaming';
    entry.interpretations.push(interpretation);
    getOrCreateFollowupThread(interpretation.id);
    updateTranslationItem(translation);
    await saveSessionTranslation(currentSessionId, translation);
    await generateInterpretationAlternative(translation, entry, interpretation);
}

/**
 * Streams one interpretation alternative into its card.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Translation alternative being interpreted
 * @param {InterpretationAlternative} interpretation - Interpretation alternative to fill
 * @returns {Promise<void>}
 */
async function generateInterpretationAlternative(
    translation: Translation,
    entry: TranslationEntry,
    interpretation: InterpretationAlternative
): Promise<void> {
    const startSessionId = currentSessionId;
    const session = await loadSession(startSessionId);
    if (startSessionId !== currentSessionId || !allTranslations.includes(translation)) return;
    const model = interpretation.model || getInterpretationModelToUse(session);
    if (!config || !config.openRouterApiKey || !model) {
        interpretation.status = 'error';
        interpretation.error = 'No model or API key configured for interpretation.';
        updateTranslationItem(translation);
        return;
    }
    interpretation.model = model;
    interpretation.modelName = interpretation.modelName || getModelName(model);
    cancelInterpretationJob(interpretation.id);
    cancelFollowupJob(interpretation.id);
    followupThreads.delete(interpretation.id);
    getOrCreateFollowupThread(interpretation.id);
    interpretation.text = '';
    interpretation.reasoning = '';
    interpretation.status = 'streaming';
    interpretation.error = null;
    interpretation.generationId = undefined;
    updateTranslationItem(translation);

    const jobSessionId = startSessionId;
    const streamState: InterpretationStreamingState = {
        abort: () => undefined,
        entryId: entry.id,
        interpretationId: interpretation.id,
        sessionId: jobSessionId,
        accumulatedText: '',
        renderedUpTo: 0,
        hasPainted: false
    };
    interpretationStreamingStateMap.set(interpretation.id, streamState);
    let message: string;
    try {
        message = await buildInterpretationMessage(translation, entry);
    } catch (error) {
        if (interpretationStreamingStateMap.get(interpretation.id) === streamState) {
            interpretationStreamingStateMap.delete(interpretation.id);
            interpretation.status = 'error';
            interpretation.error = (error as Error).message;
            updateTranslationItem(translation);
        }
        return;
    }
    if (interpretationStreamingStateMap.get(interpretation.id) !== streamState || jobSessionId !== currentSessionId) {
        return;
    }
    const abortHandle = streamSendChatMessage(
        config.openRouterApiKey,
        message,
        buildInterpretationSystemPrompt(session),
        model,
        {
            onChunk: function(text: string, reasoning: string): void {
                if (interpretationStreamingStateMap.get(interpretation.id) !== streamState) return;
                interpretation.text = text;
                interpretation.reasoning = reasoning;
                const refs = interpretationRefsMap.get(interpretation.id);
                if (refs) {
                    if (reasoning && refs.thinkingEl && refs.thinkingContentEl && !text) {
                        refs.thinkingEl.style.display = '';
                        refs.thinkingContentEl.textContent = reasoning;
                    }
                    if (text) {
                        if (refs.thinkingEl) refs.thinkingEl.style.display = 'none';
                        scheduleStreamRender(streamState, function(): void {
                            if (interpretationStreamingStateMap.get(interpretation.id) !== streamState) return;
                            const currentRefs = interpretationRefsMap.get(interpretation.id);
                            if (currentRefs?.markdownEl) currentRefs.markdownEl.innerHTML = renderMarkdown(text);
                            if (currentRefs?.rawEl) currentRefs.rawEl.textContent = '';
                        });
                    }
                }
            },
            onDone: function(fullText: string, _fullReasoning: string, generationId: string | null, usage?: StreamUsage): void {
                if (interpretationStreamingStateMap.get(interpretation.id) !== streamState) return;
                interpretationStreamingStateMap.delete(interpretation.id);
                cancelStreamRender(streamState);
                interpretation.text = fullText;
                interpretation.reasoning = '';
                interpretation.status = 'complete';
                interpretation.error = null;
                if (generationId) interpretation.generationId = generationId;
                if (usage) {
                    interpretation.usage = {
                        promptTokens: usage.prompt_tokens,
                        completionTokens: usage.completion_tokens,
                        totalTokens: usage.total_tokens
                    };
                }
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation);
                updateTranslationItem(translation);
            },
            onError: function(error: Error): void {
                if (interpretationStreamingStateMap.get(interpretation.id) !== streamState) return;
                interpretationStreamingStateMap.delete(interpretation.id);
                cancelStreamRender(streamState);
                interpretation.status = 'error';
                interpretation.error = error.message;
                console.error('[interpretation] Error:', error);
                updateTranslationItem(translation);
            }
        },
        getInterpretationReasoningToUse(session),
        config.temperature
    );
    streamState.abort = abortHandle.abort;
}

/**
 * Regenerates a specific interpretation alternative in place.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @param {string} interpretationId - Interpretation id
 * @returns {Promise<void>}
 */
export async function regenerateInterpretation(translationId: string, entryId: string, interpretationId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || translation.pill !== 'output') return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    const interpretation = entry ? getInterpretationById(entry, interpretationId) : undefined;
    if (!entry || !interpretation) return;
    const session = await loadSession(currentSessionId);
    const model = interpretation.model || getInterpretationModelToUse(session);
    if (!config || !config.openRouterApiKey || !model) {
        console.error('[regenerateInterpretation] No interpretation model or API key');
        return;
    }
    cancelInterpretationJob(interpretation.id);
    cancelFollowupJob(interpretation.id);
    followupThreads.delete(interpretation.id);
    interpretation.model = model;
    interpretation.modelName = getModelName(model);
    await generateInterpretationAlternative(translation, entry, interpretation);
}

/**
 * Removes one interpretation alternative and its follow-up thread.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @param {string} interpretationId - Interpretation id
 * @returns {Promise<void>}
 */
export async function removeInterpretationAlternative(translationId: string, entryId: string, interpretationId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || translation.pill !== 'output') return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    const index = entry.interpretations.findIndex(function(item: InterpretationAlternative): boolean { return item.id === interpretationId; });
    if (index === -1) return;
    cancelInterpretationJob(interpretationId);
    cancelFollowupJob(interpretationId);
    followupThreads.delete(interpretationId);
    interpretationRefsMap.delete(interpretationId);
    entry.interpretations.splice(index, 1);
    syncTopLevelFromPrimary(translation);
    await saveSessionTranslation(currentSessionId, translation);
    updateTranslationItem(translation);
}

/**
 * Regenerates the literal retranslation for a specific alternative (or shared input source).
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @returns {Promise<void>}
 */
async function regenerateLiteralSection(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    const session = await loadSession(currentSessionId);
    if (!session || !config || !config.openRouterApiKey) return;
    const literalModel = getLiteralModelToUse(session);
    if (!literalModel) return;
    ensureEntries(translation);
    const entry = translation.pill === 'input'
        ? getSourceSectionsEntry(translation)
        : getAlternativeById(translation, entryId);
    if (!entry) return;
    const literalUserMessage = translation.pill === 'input' ? entry.source : entry.translation;
    if (!literalUserMessage.trim()) return;
    const myLang = LANGUAGES.find(function(l) { return l.id === session.myLanguage; });
    const myLangName = myLang?.name ?? session.myLanguage ?? 'English';
    handleLiteralRetranslationStreaming(translation, entry.id, literalUserMessage, literalModel, myLangName, translation.pill);
}

/**
 * Regenerates word definitions for a specific alternative (or shared input source).
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @returns {Promise<void>}
 */
async function regenerateWordDefinitions(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    const session = await loadSession(currentSessionId);
    if (!session || !config || !config.openRouterApiKey) return;
    const wordDefModel = getWordDefModelToUse(session);
    if (!wordDefModel) return;
    ensureEntries(translation);
    const entry = translation.pill === 'input'
        ? getSourceSectionsEntry(translation)
        : getAlternativeById(translation, entryId);
    if (!entry) return;
    const wordText = translation.pill === 'input' ? entry.source : entry.translation;
    if (!wordText.trim()) return;
    const myLang = LANGUAGES.find(function(l) { return l.id === session.myLanguage; });
    const myLangName = myLang?.name ?? session.myLanguage ?? 'English';
    const jobSessionId = currentSessionId;
    const jobState: WordJobState = { entryId: entry.id, sessionId: jobSessionId };
    wordJobs.set(entry.id, jobState);
    entry.wordPending = true;
    entry.wordDefinitions = undefined;
    entry.wordData = undefined;
    updateTranslationItem(translation);
    try {
        const { xml: wordXml } = await fetchWordDefinitions(wordDefModel, getWordDefReasoningToUse(session), wordText, myLangName);
        if (wordJobs.get(entry.id) !== jobState) return;
        wordJobs.delete(entry.id);
        entry.wordDefinitions = wordXml;
        entry.wordData = parseWordDefinitions(wordXml);
        entry.wordPending = false;
        syncTopLevelFromPrimary(translation);
        await saveSessionTranslation(jobSessionId, translation);
        updateTranslationItem(translation);
    } catch (wordDefError) {
        if (wordJobs.get(entry.id) !== jobState) return;
        wordJobs.delete(entry.id);
        console.error('[wordDefinitions] Failed:', wordDefError);
        entry.wordPending = false;
        updateTranslationItem(translation);
    }
}

/**
 * Starts dependent section work once for a translation alternative.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @returns {Promise<void>}
 */
async function startDependentSectionsForAlternative(translationId: string, entryId: string): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation || (translation.pill !== 'input' && translation.pill !== 'output')) return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    if (translation.pill === 'input') {
        if (!entry.translation.trim()) return;
        const key = translation.id + ':source';
        if (autoSectionsStarted.has(key)) return;
        autoSectionsStarted.add(key);
        const sourceEntry = getSourceSectionsEntry(translation);
        if (!sourceEntry) return;
        if (!sourceEntry.literalRetranslation) void regenerateLiteralSection(translationId, sourceEntry.id);
        if (!sourceEntry.wordData) void regenerateWordDefinitions(translationId, sourceEntry.id);
        return;
    }
    if (!entry.translation.trim()) return;
    const sectionsKey = entry.id + ':sections';
    if (!autoSectionsStarted.has(sectionsKey)) {
        autoSectionsStarted.add(sectionsKey);
        void regenerateLiteralSection(translationId, entry.id);
        void regenerateWordDefinitions(translationId, entry.id);
    }
    const interpKey = entry.id + ':interp';
    if (entry.status === 'complete' && !autoSectionsStarted.has(interpKey) && entry.interpretations.length === 0) {
        autoSectionsStarted.add(interpKey);
        const session = await loadSession(currentSessionId);
        const interpModel = getInterpretationModelToUse(session);
        if (interpModel) {
            await addInterpretationAlternative(translationId, entry.id, interpModel);
        }
    }
}

/**
 * Stops all generation for one translation alternative.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @returns {void}
 */
export function stopAlternativeGeneration(translationId: string, entryId: string): void {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    cancelJobsForAlternative(entry.id, true);
    let changed = false;
    if (entry.status === 'pending' || entry.status === 'streaming') {
        entry.status = 'error';
        entry.error = 'Generation stopped';
        changed = true;
    }
    if (entry.literalPending) {
        entry.literalPending = false;
        changed = true;
    }
    if (entry.wordPending) {
        entry.wordPending = false;
        changed = true;
    }
    for (const interpretation of entry.interpretations) {
        if (interpretation.status === 'pending' || interpretation.status === 'streaming') {
            interpretation.status = 'error';
            interpretation.error = 'Generation stopped';
            changed = true;
        }
    }
    if (changed) {
        syncTopLevelFromPrimary(translation);
        updateTranslationItem(translation);
        void saveSessionTranslation(currentSessionId, translation);
    }
}

/**
 * Fetches word-by-word definitions for a completed translation
 * @param {string} model - Model ID to use
 * @param {string} reasoning - Reasoning level
 * @param {string} text - The foreign-language text to analyze
 * @param {string} outputLanguage - Language name for definitions/explanations in the prompt
 * @returns {Promise<{ xml: string; generationId: string }>} Raw XML response and generation ID
 * @throws {Error} If API request fails
 */
async function fetchWordDefinitions(model: string, reasoning: string, text: string, outputLanguage: string): Promise<{ xml: string; generationId: string }> {
    const prompt = WORD_DEFINITIONS_PROMPT.replace(/\[(TEXT|LANGUAGE)\]/g, function(_match: string, key: string): string {
        return key === 'TEXT' ? text : outputLanguage;
    });
    console.log('[wordDefinitions] Sending API request, text length:', text.length);
    const { content, generationId } = await sendChatMessage(
        config!.openRouterApiKey!,
        prompt,
        'You are a dictionary and grammar reference. Output only the requested XML structure with no additional text.',
        model,
        reasoning,
        config!.temperature
    );
    console.log('[wordDefinitions] API response length:', content.length, 'first 200 chars:', content.substring(0, 200));
    return { xml: content, generationId: generationId };
}

/**
 * Singleton word popup element
 * @type {HTMLElement | null}
 */
let wordPopupEl: HTMLElement | null = null;

/**
 * Hide timeout ID for popup delay
 * @type {number | null}
 */
let wordPopupHideTimeout: number | null = null;

/**
 * Ensures the word popup element exists and returns it
 * @returns {HTMLElement} The popup element
 */
function ensureWordPopup(): HTMLElement {
    if (!wordPopupEl) {
        const template = document.getElementById('word-popup-template') as HTMLTemplateElement;
        if (template) {
            const clone = template.content.cloneNode(true) as DocumentFragment;
            wordPopupEl = clone.firstElementChild as HTMLElement;
            document.body.appendChild(clone);

            // Keep the popup open while the pointer is over it so longer notes can be read or scrolled.
            wordPopupEl.addEventListener('mouseenter', function() {
                if (wordPopupHideTimeout !== null) {
                    clearTimeout(wordPopupHideTimeout);
                    wordPopupHideTimeout = null;
                }
            });
            wordPopupEl.addEventListener('mouseleave', function() {
                hideWordPopup();
            });
        }
    }
    return wordPopupEl!;
}

/**
 * Shows the word definition popup near a target element
 * @param {HTMLElement} target - The word element
 * @param {WordItem} item - Word data to display
 * @returns {void}
 */
function showWordPopup(target: HTMLElement, item: WordItem): void {
    if (wordPopupHideTimeout !== null) {
        clearTimeout(wordPopupHideTimeout);
        wordPopupHideTimeout = null;
    }

    const popup = ensureWordPopup();
    const wordEl = popup.querySelector('.word-popup-word') as HTMLElement | null;
    const metaEl = popup.querySelector('.word-popup-meta') as HTMLElement | null;
    const defEl = popup.querySelector('.word-popup-def') as HTMLElement | null;
    const grammarEl = popup.querySelector('.word-popup-grammar') as HTMLElement | null;

    if (wordEl) {
        wordEl.textContent = item.word;
    }

    const metaParts: string[] = [];
    if (item.pos) {
        metaParts.push(item.pos);
    }
    if (item.lemma && item.lemma !== item.word) {
        metaParts.push(item.lemma);
    }
    const metaText = metaParts.join(' · ');
    if (metaEl) {
        metaEl.textContent = metaText;
        metaEl.style.display = metaText ? '' : 'none';
    }

    if (defEl) {
        defEl.textContent = item.def;
        defEl.style.display = item.def ? '' : 'none';
    }

    const grammarText = item.grammar ?? item.exp ?? '';
    if (grammarEl) {
        grammarEl.textContent = grammarText;
        grammarEl.style.display = grammarText ? '' : 'none';
    }

    popup.style.display = 'block';

    const rect = target.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const margin = 8;
    let left = Math.max(margin, Math.min(rect.left, window.innerWidth - popupRect.width - margin));
    let top = rect.bottom + 6;
    if (top + popupRect.height > window.innerHeight - margin) {
        top = rect.top - popupRect.height - 6;
    }
    top = Math.max(margin, top);

    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
}

/**
 * Hides the word definition popup
 * @returns {void}
 */
function hideWordPopup(): void {
    if (wordPopupHideTimeout !== null) {
        clearTimeout(wordPopupHideTimeout);
    }
    wordPopupHideTimeout = window.setTimeout(function() {
        if (wordPopupEl) {
            wordPopupEl.style.display = 'none';
        }
        wordPopupHideTimeout = null;
    }, 200);
}

/**
 * Renders word-by-word content for one translation alternative.
 * @param {HTMLElement} container - Element to render into
 * @param {TranslationEntry} entry - Translation alternative whose word data to render
 * @returns {void}
 */
function renderWordContent(container: HTMLElement, entry: TranslationEntry): void {
    container.innerHTML = '';
    const wordData = entry.wordData;
    if (entry.wordPending) {
        container.innerHTML = '<div class="spinner-border spinner-border-sm" role="status"></div><span style="margin-left: 0.5rem;">Loading word data...</span>';
        return;
    }
    if (!wordData || wordData.length === 0) {
        container.textContent = 'No word data available.';
        return;
    }
    for (let index = 0; index < wordData.length; index++) {
        const item = wordData[index];
        if (item.type === 'word') {
            const span = document.createElement('span');
            span.className = 'translation-word';
            span.textContent = item.word;
            span.addEventListener('mouseenter', function(): void { showWordPopup(span, item); });
            span.addEventListener('mouseleave', function(): void { hideWordPopup(); });
            container.appendChild(span);
        } else if (item.type === 'punct') {
            const span = document.createElement('span');
            span.textContent = item.text;
            container.appendChild(span);
        } else if (item.type === 'space') {
            container.appendChild(document.createTextNode(' '));
        } else if (item.type === 'nl') {
            container.appendChild(document.createElement('br'));
        }
    }
}

// ===== Streaming Display Functions =====

/**
 * Common streaming display elements shared by alternative columns and question items.
 */
interface StreamingElements {
    targetEl: HTMLElement | null;
    thinkingEl: HTMLElement | null;
    thinkingContentEl: HTMLElement | null;
    spinnerEl: HTMLElement | null;
    stopButton: HTMLButtonElement | null;
    regenerateButton: HTMLButtonElement | null;
}

/**
 * Extracts streaming display elements from an alternative column's refs.
 * @param {TranslationAlternativeRefs} refs - Alternative column refs
 * @returns {StreamingElements} Streaming elements
 */
function getAlternativeStreamingElements(refs: TranslationAlternativeRefs): StreamingElements {
    return {
        targetEl: refs.targetEl,
        thinkingEl: refs.thinkingEl,
        thinkingContentEl: refs.thinkingContentEl,
        spinnerEl: refs.spinnerEl,
        stopButton: refs.stopBtn,
        regenerateButton: refs.regenerateBtn
    };
}

/**
 * Extracts streaming display elements from a question item's refs.
 * @param {TranslationDomRefs} refs - Item refs
 * @returns {StreamingElements} Streaming elements
 */
function getItemStreamingElements(refs: TranslationDomRefs): StreamingElements {
    return {
        targetEl: refs.targetEl,
        thinkingEl: refs.thinkingEl,
        thinkingContentEl: refs.thinkingContentEl,
        spinnerEl: refs.spinnerEl,
        stopButton: refs.stopGenerationBtn,
        regenerateButton: refs.regenerateAnswerBtn
    };
}

/**
 * Sets up the streaming display structure inside a target element.
 * @param {StreamingElements} elements - Target elements
 * @returns {void}
 */
function setupStreamingDisplay(elements: StreamingElements): void {
    if (!elements.targetEl) return;
    elements.targetEl.innerHTML = '<div class="streaming-markdown"></div><span class="streaming-raw"></span>';
    if (elements.stopButton) elements.stopButton.style.display = 'inline-block';
    if (elements.regenerateButton) elements.regenerateButton.style.display = 'none';
    if (elements.spinnerEl) elements.spinnerEl.style.display = 'block';
    if (elements.thinkingEl) elements.thinkingEl.style.display = 'none';
}

/**
 * Display model derived from the accumulated streaming text.
 */
interface StreamingDisplay {
    hasReasoning: boolean;
    hasText: boolean;
    displayText: string;
    isComplete: boolean;
}

/**
 * Derives the display model for the accumulated streaming text.
 * @param {StreamingState} streamingState - Current streaming state
 * @param {string} text - Accumulated main content text
 * @param {string} reasoning - Accumulated reasoning text
 * @returns {StreamingDisplay} Display model
 */
function computeStreamingDisplay(streamingState: StreamingState, text: string, reasoning: string): StreamingDisplay {
    const hasText = text.length > 0;
    const extracted = hasText ? extractTranslationForDisplay(text) : { displayText: '', isComplete: false };
    if (extracted.isComplete) {
        streamingState.translationComplete = true;
    }
    return {
        hasReasoning: reasoning.length > 0,
        hasText: hasText,
        displayText: extracted.displayText,
        isComplete: extracted.isComplete
    };
}

/**
 * Paints the latest streaming text and reasoning into the target elements.
 * @param {StreamingElements} elements - Target elements
 * @param {StreamingDisplay} display - Display model
 * @param {string} reasoning - Accumulated reasoning text
 * @returns {void}
 */
function paintStreamingContent(elements: StreamingElements, display: StreamingDisplay, reasoning: string): void {
    if (elements.spinnerEl) {
        elements.spinnerEl.style.display = (display.hasReasoning || display.hasText) ? 'none' : 'block';
    }
    if (elements.thinkingEl) {
        if (display.hasReasoning && !display.hasText) {
            elements.thinkingEl.style.display = '';
            if (elements.thinkingContentEl) elements.thinkingContentEl.textContent = reasoning;
        } else {
            elements.thinkingEl.style.display = 'none';
        }
    }
    if (!display.hasText || !elements.targetEl) return;
    elements.targetEl.innerHTML = renderMarkdown(normalizeForMarkdown(display.displayText));
}

/**
 * Tears down the streaming display structure.
 * @param {StreamingElements} elements - Target elements
 * @returns {void}
 */
function teardownStreamingDisplay(elements: StreamingElements): void {
    if (elements.targetEl) elements.targetEl.innerHTML = '';
    if (elements.stopButton) elements.stopButton.style.display = 'none';
    if (elements.thinkingEl) elements.thinkingEl.style.display = 'none';
    if (elements.spinnerEl) elements.spinnerEl.style.display = 'none';
}

// ===== Translation Tag Helpers =====

/**
 * Builds the tag instructions block for the prompt if any tags are detected in source text
 * @param {TranslationTag[] | undefined} tags - Session's defined tags
 * @param {string} sourceText - Text being translated
 * @returns {string} Tag instructions block or empty string
 */
function buildTagInstructionsBlock(tags: TranslationTag[] | undefined, sourceText: string): string {
    if (!tags || tags.length === 0) return '';

    const detectedTags = tags.filter(function(tag) {
        return sourceText.includes(tag.openTag);
    });

    if (detectedTags.length === 0) return '';

    const tagList = detectedTags.map(function(tag) {
        return `- ${tag.openTag}...${tag.closeTag}: ${tag.guidance}`;
    }).join('\n');

    return `You may encounter the following inline tags in the source text. Use them as guidance for that portion only, then remove the tags from your output:\n${tagList}`;
}

// ===== Text Selection Tag Popup =====

/** @type {HTMLDivElement | null} */
let tagPopupElement: HTMLDivElement | null = null;

/** @type {HTMLDivElement | null} */
let tagPopupButtonsContainer: HTMLDivElement | null = null;

/**
 * Initializes the tag popup element from the template
 * @returns {void}
 */
function initTagPopup(): void {
    if (tagPopupElement) return;

    const template = document.getElementById('tag-popup-template') as HTMLTemplateElement | null;
    if (!template) return;

    const clone = template.content.cloneNode(true) as DocumentFragment;
    tagPopupElement = clone.firstElementChild as HTMLDivElement;
    tagPopupButtonsContainer = tagPopupElement.querySelector('.tag-popup-buttons') as HTMLDivElement;
    document.body.appendChild(tagPopupElement);
}

/**
 * Shows the tag popup underneath the selected text in the textarea
 * Uses a mirror element to compute the pixel position of the selection
 * @param {HTMLTextAreaElement} textarea - The source textarea element
 * @param {TranslationTag[]} tags - Available tags to show
 * @returns {void}
 */
function showTagPopup(textarea: HTMLTextAreaElement, tags: TranslationTag[]): void {
    if (!tagPopupElement || !tagPopupButtonsContainer) return;

    const container = tagPopupButtonsContainer;
    const popup = tagPopupElement;

    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    if (start === end) {
        hideTagPopup();
        return;
    }

    container.innerHTML = '';

    tags.forEach(function(tag) {
        const btn = document.createElement('button');
        btn.className = 'btn btn-sm btn-outline-secondary';
        btn.textContent = tag.name;
        btn.title = tag.guidance;
        btn.addEventListener('click', function() {
            const text = textarea.value;
            const selectedText = text.substring(start, end);
            const wrappedText = tag.openTag + selectedText + tag.closeTag;

            textarea.value = text.substring(0, start) + wrappedText + text.substring(end);
            textarea.selectionStart = textarea.selectionEnd = start + wrappedText.length;
            textarea.focus();
            hideTagPopup();
        });
        container.appendChild(btn);
    });

    // Mirror element technique for computing textarea selection position
    const mirror = document.createElement('div');
    const computed = window.getComputedStyle(textarea);
    mirror.style.position = 'absolute';
    mirror.style.top = '0';
    mirror.style.left = '0';
    mirror.style.visibility = 'hidden';
    mirror.style.whiteSpace = 'pre-wrap';
    mirror.style.wordWrap = 'break-word';
    mirror.style.overflow = 'hidden';
    mirror.style.width = computed.width;
    mirror.style.height = computed.height;
    mirror.style.padding = computed.padding;
    mirror.style.border = computed.border;
    mirror.style.font = computed.font;
    mirror.style.lineHeight = computed.lineHeight;
    mirror.style.letterSpacing = computed.letterSpacing;

    const textBefore = textarea.value.substring(0, start);
    const selected = textarea.value.substring(start, end);
    mirror.textContent = textBefore;
    const marker = document.createElement('span');
    marker.textContent = selected || '.';
    mirror.appendChild(marker);

    document.body.appendChild(mirror);
    const markerRect = marker.getBoundingClientRect();
    document.body.removeChild(mirror);

    popup.style.display = 'block';
    popup.style.left = Math.max(0, markerRect.left + markerRect.width / 2 - popup.offsetWidth / 2) + 'px';
    popup.style.top = (markerRect.bottom + window.scrollY + 4) + 'px';
}

/**
 * Hides the tag popup
 * @returns {void}
 */
function hideTagPopup(): void {
    if (tagPopupElement) {
        tagPopupElement.style.display = 'none';
    }
}

// ===== Streaming Orchestration Functions =====

// ===== Literal Retranslation Streaming =====

/**
 * Handles literal retranslation streaming for a specific alternative.
 * @param {Translation} translation - Owning translation
 * @param {string} entryId - Translation alternative id
 * @param {string} text - Text to literally retranslate
 * @param {string} model - Literal model id
 * @param {string} myLangName - Language name for prompt
 * @param {'input' | 'output'} mode - Translation mode
 * @returns {void}
 */
function handleLiteralRetranslationStreaming(
    translation: Translation,
    entryId: string,
    text: string,
    model: string,
    myLangName: string,
    mode: 'input' | 'output'
): void {
    const entry = getAlternativeById(translation, entryId);
    if (!entry) return;
    cancelLiteralJob(entry.id);
    const literalPrompt = mode === 'input'
        ? LITERAL_RETRANSLATION_PROMPT
        : OUTPUT_LITERAL_RETRANSLATION_PROMPT;
    const literalSystemPrompt = literalPrompt.replace(/\[LANGUAGE\]/g, myLangName);
    entry.literalPending = true;
    entry.literalRetranslation = undefined;
    updateTranslationItem(translation);

    const jobSessionId = currentSessionId;
    const streamState: LiteralStreamingState = {
        abort: () => undefined,
        entryId: entry.id,
        sessionId: jobSessionId,
        accumulatedText: ''
    };
    literalStreamingStateMap.set(entry.id, streamState);
    const abortHandle = streamSendChatMessage(
        config!.openRouterApiKey!,
        text,
        literalSystemPrompt,
        model,
        {
            onChunk: function(accumulatedText: string): void {
                if (literalStreamingStateMap.get(entry.id) !== streamState) return;
                streamState.accumulatedText = accumulatedText;
                scheduleStreamRender(streamState, function(): void {
                    if (literalStreamingStateMap.get(entry.id) !== streamState) return;
                    const translationRefs = domRefsMap.get(translation);
                    const body = translationRefs?.sectionBodies.get(entry.id);
                    if (body) body.textContent = accumulatedText;
                });
            },
            onDone: function(fullText: string, _fullReasoning: string, generationId: string | null, usage?: StreamUsage): void {
                if (literalStreamingStateMap.get(entry.id) !== streamState) return;
                literalStreamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                if (usage) {
                    entry.usage = {
                        promptTokens: usage.prompt_tokens,
                        completionTokens: usage.completion_tokens,
                        totalTokens: usage.total_tokens
                    };
                }
                if (generationId) entry.generationId = generationId;
                entry.literalRetranslation = fullText;
                entry.literalPending = false;
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation);
                updateTranslationItem(translation);
            },
            onError: function(error: Error): void {
                if (literalStreamingStateMap.get(entry.id) !== streamState) return;
                literalStreamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                console.error('[handleLiteralRetranslationStreaming] Error:', error);
                entry.literalPending = false;
                updateTranslationItem(translation);
            }
        },
        'none',
        config!.temperature
    );
    streamState.abort = abortHandle.abort;
}

/**
 * Stops generation for a question item by its ID.
 * @param {string} translationId - ID of the translation whose generation to stop
 * @returns {void}
 */
function stopGeneration(translationId: string): void {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    ensureEntries(translation);
    const entry = getPrimaryAlternative(translation);
    if (!entry) return;
    cancelJobsForAlternative(entry.id, true);
    if (entry.status === 'pending' || entry.status === 'streaming') {
        entry.status = 'error';
        entry.error = 'Generation stopped';
    }
    syncTopLevelFromPrimary(translation);
    const refs = domRefsMap.get(translation);
    if (refs) {
        if (translation.pill === 'question') {
            teardownStreamingDisplay(getItemStreamingElements(refs));
        }
        updateTranslationItemContent(translation, refs);
    }
    void saveSessionTranslation(currentSessionId, translation);
}

/**
 * Options for customizing handleTranslateStreaming behavior.
 * @property {number} oldTimestampToDelete - If set, renames timestamp and deletes the old OPFS file after save
 * @property {boolean} skipBackgroundTasks - If true, skips literal, words, and interpretation after completion
 * @property {boolean} clearDraftsOnDone - If true, clears composer drafts on completion
 */
interface TranslateStreamingOptions {
    oldTimestampToDelete?: number;
    skipBackgroundTasks?: boolean;
    clearDraftsOnDone?: boolean;
}

/**
 * Streams one translation alternative and updates its column and saved data.
 * @param {Translation} translation - Owning translation
 * @param {string} entryId - Target alternative id
 * @param {'input' | 'output'} mode - Translation mode
 * @param {string} systemPrompt - System prompt
 * @param {string} effectiveModel - Model ID to use
 * @param {string} reasoningLevel - Reasoning effort level
 * @param {TranslateStreamingOptions} [options] - Optional behavior overrides
 * @returns {Promise<void>}
 */
async function handleTranslateStreaming(
    translation: Translation,
    entryId: string,
    mode: 'input' | 'output',
    systemPrompt: string,
    effectiveModel: string,
    reasoningLevel: string,
    options?: TranslateStreamingOptions
): Promise<void> {
    const startSessionId = currentSessionId;
    const entry = getAlternativeById(translation, entryId);
    const altRefs = alternativeRefsMap.get(entryId);
    if (!entry || !altRefs) {
        console.warn('[handleTranslateStreaming] Missing entry or DOM refs', translation.id, entryId);
        return;
    }
    const elements = getAlternativeStreamingElements(altRefs);
    const sourceText = entry.source;
    const session = await loadSession(startSessionId);
    const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
    const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';
    const theirLang = LANGUAGES.find(function(l) { return l.id === session?.theirLanguage; });
    const theirLangName = theirLang?.name ?? session?.theirLanguage ?? 'Foreign';

    let instructions: string;
    if (mode === 'input') {
        instructions = INPUT_INSTRUCTIONS.replace(/\[LANGUAGE\]/g, myLangName);
    } else {
        const intent = entry.intent ?? '';
        const translationInstructions = session?.translationInstructions ?? '';
        const langInstructionsKey = 'langInstructions_' + (session?.theirLanguage ?? '');
        const langInstructions = await getPreference(langInstructionsKey);
        const langInstructionsBlock = langInstructions ? `General ${theirLangName} translation notes:\n${langInstructions}\n\n` : '';
        const translationInstructionsBlock = (translationInstructions || langInstructions)
            ? `The following are instructions on how the translation should be styled and presented:\n<translationinstructions>${langInstructionsBlock}${translationInstructions}</translationinstructions>`
            : '';
        const intentBlock = intent ? `The following is guidance on the intent of the text to be translated:\n<intent>${intent}</intent>` : '';
        instructions = OUTPUT_INSTRUCTIONS.replace(/\[TRANSLATION_INSTRUCTIONS_BLOCK\]/g, translationInstructionsBlock);
        instructions = instructions.replace(/\[INTENT_BLOCK\]/g, intentBlock);
        instructions = instructions.replace(/\[LANGUAGE\]/g, myLangName);
        instructions = instructions.replace(/\[TARGET_LANGUAGE\]/g, theirLangName);
        instructions = instructions.replace(/\[TAG_INSTRUCTIONS_BLOCK\]/g, buildTagInstructionsBlock(session?.translationTags, sourceText));
    }
    const userMessage = await buildUserMessage(mode, sourceText, instructions, translation.replyTo, session?.translationTags ?? []);

    if (startSessionId !== currentSessionId || !allTranslations.includes(translation) || getAlternativeById(translation, entryId) !== entry) {
        return;
    }
    setupStreamingDisplay(elements);
    if (altRefs.errorEl) altRefs.errorEl.style.display = 'none';
    const jobSessionId = startSessionId;
    const streamState: StreamingState = {
        abort: () => undefined,
        entryId: entry.id,
        sessionId: jobSessionId,
        accumulatedText: '',
        accumulatedReasoning: '',
        lastRenderedBreakIndex: 0,
        translationComplete: false,
        sectionsComplete: false,
        milestoneSaved: 0,
        backgroundTasksTriggered: false
    };
    streamingStateMap.set(entry.id, streamState);

    const abortHandle = streamTranslateStructured(
        config!.openRouterApiKey!,
        userMessage,
        systemPrompt,
        effectiveModel,
        {
            onChunk: function(text: string, reasoning: string): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamState.accumulatedText = text;
                streamState.accumulatedReasoning = reasoning;
                const display = computeStreamingDisplay(streamState, text, reasoning);
                scheduleStreamRender(streamState, function(): void {
                    if (streamingStateMap.get(entry.id) !== streamState) return;
                    paintStreamingContent(elements, display, reasoning);
                });

                if (!streamState.translationComplete) {
                    const openIdx = text.indexOf('<translation>');
                    const explanationIdx = text.indexOf('<explanation>');
                    const nuancesIdx = text.indexOf('<nuances>');
                    if (openIdx !== -1 && (explanationIdx > openIdx || nuancesIdx > openIdx)) {
                        streamState.translationComplete = true;
                    }
                }

                if (streamState.translationComplete && !streamState.backgroundTasksTriggered) {
                    streamState.backgroundTasksTriggered = true;
                    const result = extractStructuredResult(text);
                    if (result.translation && /\S/.test(result.translation)) {
                        entry.translation = (mode === 'output' && session?.translationTags && session.translationTags.length > 0)
                            ? stripTranslationTags(result.translation, session.translationTags)
                            : result.translation;
                        if (!options?.skipBackgroundTasks) {
                            void startDependentSectionsForAlternative(translation.id, entry.id);
                        }
                    }
                }

                if (!streamState.sectionsComplete && (text.includes('</explanation>') || text.includes('</nuances>'))) {
                    streamState.sectionsComplete = true;
                }
                const shouldSave = (streamState.translationComplete && !(streamState.milestoneSaved & 1))
                    || (streamState.sectionsComplete && !(streamState.milestoneSaved & 2));
                if (shouldSave) {
                    const partialResult = extractStructuredResult(text);
                    if (partialResult.translation) {
                        entry.translation = (mode === 'output' && session?.translationTags && session.translationTags.length > 0)
                            ? stripTranslationTags(partialResult.translation, session.translationTags)
                            : partialResult.translation;
                    }
                    if (partialResult.explanation) entry.explanation = partialResult.explanation;
                    if (partialResult.nuances) entry.nuances = partialResult.nuances;
                    let milestoneBit = 0;
                    if (streamState.translationComplete) milestoneBit |= 1;
                    if (streamState.sectionsComplete) milestoneBit |= 2;
                    streamState.milestoneSaved = milestoneBit;
                    syncTopLevelFromPrimary(translation);
                    void saveSessionTranslation(jobSessionId, translation);
                }
            },
            onDone: function(fullText: string, _fullReasoning: string, generationId: string | null, usage?: StreamUsage): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                if (usage) {
                    entry.usage = {
                        promptTokens: usage.prompt_tokens,
                        completionTokens: usage.completion_tokens,
                        totalTokens: usage.total_tokens
                    };
                    entry.generationId = generationId ?? undefined;
                } else if (generationId) {
                    entry.generationId = generationId;
                }
                const failEmpty = function(message: string): void {
                    entry.status = 'error';
                    entry.error = message;
                    teardownStreamingDisplay(elements);
                    syncTopLevelFromPrimary(translation);
                    void saveSessionTranslation(jobSessionId, translation);
                    updateTranslationItem(translation);
                    void refreshBalance();
                };
                if (!fullText || !/\S/.test(fullText)) {
                    failEmpty('Translation returned empty content. Try again.');
                    return;
                }
                const result = extractStructuredResult(fullText);
                if (mode === 'output' && session?.translationTags && session.translationTags.length > 0) {
                    result.translation = stripTranslationTags(result.translation, session.translationTags);
                }
                if (!result.translation || !/\S/.test(result.translation)) {
                    failEmpty('Translation returned empty content. Try again.');
                    return;
                }
                entry.translation = result.translation;
                entry.explanation = result.explanation;
                entry.nuances = result.nuances;
                entry.model = effectiveModel;
                entry.modelName = getModelName(effectiveModel);
                entry.status = 'complete';
                entry.error = null;
                const oldTs = options?.oldTimestampToDelete;
                if (oldTs) translation.timestamp = Date.now();
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation).then(function(): void {
                    if (!oldTs) return;
                    deleteSessionTranslation(jobSessionId, oldTs).catch(function(e: unknown): void {
                        console.error('[handleTranslateStreaming] Error deleting old timestamp:', e);
                    });
                });
                if (options?.clearDraftsOnDone) void clearDrafts();
                teardownStreamingDisplay(elements);
                updateTranslationItem(translation);
                void refreshBalance();
                if (!options?.skipBackgroundTasks) {
                    void startDependentSectionsForAlternative(translation.id, entry.id);
                }
            },
            onError: function(error: Error): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                console.error('[handleTranslateStreaming] Error:', error);
                entry.status = 'error';
                entry.error = error.message;
                teardownStreamingDisplay(elements);
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation);
                updateTranslationItem(translation);
                void refreshBalance();
            }
        },
        reasoningLevel,
        config!.temperature
    );
    streamState.abort = abortHandle.abort;
}

/**
 * Streams a question answer into the single-entry question item.
 * @param {Translation} translation - The question translation object
 * @param {string} userMessage - Formatted user message
 * @param {string} effectiveModel - Model ID to use
 * @param {string} reasoningLevel - Reasoning effort level
 * @param {boolean} [clearDraftsOnDone] - Whether to clear composer drafts on completion
 * @returns {Promise<void>}
 */
async function handleQuestionStreaming(
    translation: Translation,
    userMessage: string,
    effectiveModel: string,
    reasoningLevel: string,
    clearDraftsOnDone?: boolean
): Promise<void> {
    const refs = domRefsMap.get(translation);
    const entry = getPrimaryAlternative(translation);
    if (!refs || !entry) return;
    const elements = getItemStreamingElements(refs);
    setupStreamingDisplay(elements);
    const jobSessionId = currentSessionId;
    const streamState: StreamingState = {
        abort: () => undefined,
        entryId: entry.id,
        sessionId: jobSessionId,
        accumulatedText: '',
        accumulatedReasoning: '',
        lastRenderedBreakIndex: 0,
        translationComplete: false,
        sectionsComplete: false,
        milestoneSaved: 0,
        backgroundTasksTriggered: false
    };
    streamingStateMap.set(entry.id, streamState);
    const abortHandle = streamSendChatMessage(
        config!.openRouterApiKey!,
        userMessage,
        QUESTION_SYSTEM_PROMPT,
        effectiveModel,
        {
            onChunk: function(text: string, reasoning: string): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamState.accumulatedText = text;
                streamState.accumulatedReasoning = reasoning;
                const display = computeStreamingDisplay(streamState, text, reasoning);
                scheduleStreamRender(streamState, function(): void {
                    if (streamingStateMap.get(entry.id) !== streamState) return;
                    paintStreamingContent(elements, display, reasoning);
                });
            },
            onDone: function(fullText: string, _fullReasoning: string, generationId: string | null, usage?: StreamUsage): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                if (usage) {
                    entry.usage = {
                        promptTokens: usage.prompt_tokens,
                        completionTokens: usage.completion_tokens,
                        totalTokens: usage.total_tokens
                    };
                }
                if (generationId) entry.generationId = generationId;
                entry.translation = fullText;
                if (!fullText || !/\S/.test(fullText)) {
                    entry.status = 'error';
                    entry.error = 'Question answer returned empty. Try again.';
                } else {
                    entry.status = 'complete';
                    entry.error = null;
                }
                teardownStreamingDisplay(elements);
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation);
                if (clearDraftsOnDone) void clearDrafts();
                updateTranslationItem(translation);
                void refreshBalance();
            },
            onError: function(error: Error): void {
                if (streamingStateMap.get(entry.id) !== streamState) return;
                streamingStateMap.delete(entry.id);
                cancelStreamRender(streamState);
                console.error('[handleQuestionStreaming] Error:', error);
                entry.status = 'error';
                entry.error = error.message;
                teardownStreamingDisplay(elements);
                syncTopLevelFromPrimary(translation);
                void saveSessionTranslation(jobSessionId, translation);
                updateTranslationItem(translation);
                void refreshBalance();
            }
        },
        reasoningLevel,
        config!.questionTemperature
    );
    streamState.abort = abortHandle.abort;
}

/**
 * Builds the user message for a quick question about the current draft.
 * Includes full conversation context, the current source text and intent,
 * and any previous Q&A from the current quick question dialog session.
 * When messageText is provided, it is used instead of sourceText/intent
 * (for input message quick questions).
 * @param {string} questionText - The user's question
 * @param {string} sourceText - Current source textarea content
 * @param {string} intentText - Current intent textarea content
 * @param {string} myLanguage - User's native language
 * @param {Array<{question: string, answer: string}>} previousQA - Previous Q&A pairs from within the same dialog
 * @param {string} [messageText] - Input message text (for message quick questions)
 * @returns {Promise<string>} Complete user message
 */
async function buildQuickQuestionMessage(
    questionText: string,
    sourceText: string,
    intentText: string,
    myLanguage: string,
    previousQA: Array<{question: string; answer: string}> = [],
    messageText?: string,
    translationText?: string,
    translationInstructions?: string,
    translationTags?: TranslationTag[],
    langInstructions?: string,
    replyTo?: ReplyReference
): Promise<string> {
    const background = await getBackground();

    let message = "";

    if (background.trim()) {
        message += `<background>${background}</background>\n\n`;
    }

    const history = await buildHistorySection({
        activeDayCount: HISTORY_CONTEXT_DAYS,
        includeQuestions: true
    });
    if (history) {
        message += history + "\n\n";
    }

    const replyBlock = buildReplyingToBlock(replyTo, allTranslations, false, translationTags ?? []);
    if (replyBlock) {
        message += replyBlock + "\n\n";
    }

    if (translationText) {
        message += `<source_text>${sourceText}</source_text>\n`;
        if (intentText) {
            message += `<intent>${intentText}</intent>\n`;
        }
        message += `<translation>${translationText}</translation>\n`;
    } else if (messageText) {
        message += `<current_message>${messageText}</current_message>\n`;
    } else {
        message += `<draft_text>${sourceText}</draft_text>\n`;
        if (intentText) {
            message += `<intent>${intentText}</intent>\n`;
        }
    }

    if (translationInstructions || langInstructions || (translationTags && translationTags.length > 0)) {
        let refBlock = '';
        if (langInstructions) {
            refBlock += langInstructions;
        }
        if (translationInstructions) {
            if (refBlock) refBlock += '\n\n';
            refBlock += translationInstructions;
        }
        if (translationTags && translationTags.length > 0) {
            if (refBlock) refBlock += '\n\n';
            refBlock += 'The following inline tags may be used in the translation to indicate register/formality:\n';
            refBlock += translationTags.map(function(tag) {
                return `- ${tag.openTag}...${tag.closeTag}: ${tag.guidance}`;
            }).join('\n');
        }
        message += `<reference_translation_instructions>${refBlock}</reference_translation_instructions>\n\n`;
    }

    if (previousQA.length > 0) {
        message += "<previous_qa>\n";
        for (const qa of previousQA) {
            message += `Q: ${qa.question}\nA: ${qa.answer}\n\n`;
        }
        message += "</previous_qa>\n\n";
    }

    message += `<current_time val="${formatTimestampWithOffset(Date.now())}"/>\n`;
    message += `(${TIMESTAMP_NOTE})\n\n`;
    message += `<current_question>${questionText}</current_question>\n\n`;
    message += `<instructions>Answer in ${myLanguage}.</instructions>`;

    return message;
}

/**
 * Appends a synced translation to the current session's UI by timestamp.
 * Loads the translation from OPFS, validates it's not already present,
 * and renders it into the translations container via the standard template flow.
 * The item is placed at its chronological position, which may be older than the
 * currently loaded window. Does nothing if the translation is already displayed
 * or fails to load.
 * @param {number} timestamp - Translation timestamp (milliseconds)
 * @returns {Promise<void>}
 */
export async function appendTranslationFromSync(timestamp: number): Promise<void> {
    const translation = await loadSessionTranslation(currentSessionId, timestamp);
    if (!translation) return;

    if (allTranslations.some(function(t) { return t.id === translation.id; })) return;

    ensureEntries(translation);

    // Keep the window's timestamp index and day buckets current
    if (!sessionTranslationTimestamps.includes(timestamp)) {
        sessionTranslationTimestamps.push(timestamp);
        sessionTranslationTimestamps.sort(function(a, b) { return b - a; });
        sessionActiveDays = groupTimestampsByDay(sessionTranslationTimestamps);
    }
    loadedHistoryDays.add(getDayStart(timestamp));

    allTranslations = allTranslations.concat([translation])
        .sort(function(a, b) { return b.timestamp - a.timestamp; });

    const container = document.getElementById('translations-container');
    if (!container) return;

    renderTranslationItem(container, translation, 'chronological');
}

/** Which context a quick question is about */
type QuickQuestionKind = 'draft' | 'sourceMessage' | 'translation' | 'contextNote';

/**
 * Captured references for one question/answer history item.
 */
interface QuickQuestionHistoryItemRefs {
    item: HTMLElement;
    questionEl: HTMLElement | null;
    answerEl: HTMLElement;
    modelEl: HTMLElement | null;
}

/**
 * Appends a question/answer pair to a quick-question or follow-up history.
 * @param {HTMLElement} historyEl - Container to append to
 * @param {string} question - User's question text
 * @param {boolean} isStreaming - Whether the answer is still loading
 * @param {string} [modelName] - Resolved model display name for the subtle indicator
 * @returns {QuickQuestionHistoryItemRefs | null} Captured item refs, or null when template missing
 */
function appendQuickQuestionHistoryItem(
    historyEl: HTMLElement,
    question: string,
    isStreaming: boolean,
    modelName: string = ''
): QuickQuestionHistoryItemRefs | null {
    const template = document.getElementById('quick-question-history-item-template') as HTMLTemplateElement | null;
    if (!template) return null;
    const itemClone = template.content.cloneNode(true) as DocumentFragment;
    const item = itemClone.firstElementChild as HTMLElement;
    const questionEl = item.querySelector('.quick-question-q') as HTMLElement | null;
    const answerEl = item.querySelector('.quick-question-a') as HTMLElement | null;
    const modelEl = item.querySelector('.quick-question-model') as HTMLElement | null;
    if (!answerEl) return null;
    if (questionEl) questionEl.textContent = question;
    if (isStreaming) {
        answerEl.innerHTML = '<div class="spinner-border spinner-border-sm" role="status"></div><span class="ms-2">Thinking...</span>';
    } else {
        answerEl.innerHTML = '';
    }
    if (modelEl) {
        if (modelName) {
            modelEl.textContent = getModelShortName(modelName);
            modelEl.title = modelName;
        } else {
            modelEl.textContent = '';
        }
    }
    historyEl.appendChild(itemClone);
    return { item, questionEl, answerEl, modelEl };
}

/**
 * Updates the subtle model indicator on a history item with the resolved model.
 * @param {QuickQuestionHistoryItemRefs | null} refs - History item refs
 * @param {string} modelId - Effective model id
 * @returns {void}
 */
function setHistoryItemModel(refs: QuickQuestionHistoryItemRefs | null, modelId: string): void {
    if (!refs?.modelEl) return;
    const fullName = getModelName(modelId);
    refs.modelEl.textContent = getModelShortName(fullName);
    refs.modelEl.title = fullName;
}

/**
 * Asks a follow-up question about one interpretation alternative and streams the answer inline.
 * @param {string} translationId - Translation message id
 * @param {string} entryId - Translation alternative id
 * @param {string} interpretationId - Interpretation alternative id
 * @param {string} questionText - User's question
 * @param {string | null} selectedModelId - Per-question model override, or null for Default LLM
 * @returns {Promise<void>}
 */
async function askInterpretationFollowup(
    translationId: string,
    entryId: string,
    interpretationId: string,
    questionText: string,
    selectedModelId: string | null
): Promise<void> {
    const translation = allTranslations.find(function(t) { return t.id === translationId; });
    if (!translation) return;
    ensureEntries(translation);
    const entry = getAlternativeById(translation, entryId);
    const interpretation = entry ? getInterpretationById(entry, interpretationId) : undefined;
    const refs = interpretationRefsMap.get(interpretationId);
    if (!entry || !interpretation || !refs || !refs.historyEl || !refs.inputEl) return;
    if (interpretationFollowupJobs.has(interpretationId)) return;
    if (interpretation.status !== 'complete' || !interpretation.text.trim()) return;

    const startSessionId = currentSessionId;
    const thread = getOrCreateFollowupThread(interpretationId);
    const historyRefs = appendQuickQuestionHistoryItem(refs.historyEl, questionText, true);
    refs.inputEl.value = '';
    if (refs.followupThinkingEl) refs.followupThinkingEl.style.display = 'none';
    if (refs.followupThinkingContentEl) refs.followupThinkingContentEl.textContent = '';

    const setBusy = function(busy: boolean): void {
        if (refs.inputEl) refs.inputEl.disabled = busy;
        if (refs.askBtn) refs.askBtn.disabled = busy;
        if (refs.modelSelect) refs.modelSelect.disabled = busy;
    };
    setBusy(true);

    const showError = function(message: string): void {
        if (refs.followupThinkingEl) refs.followupThinkingEl.style.display = 'none';
        if (historyRefs) {
            cancelStreamRender(historyRefs.answerEl);
            historyRefs.answerEl.innerHTML = '<span class="text-danger">' + message + '</span>';
        }
        setBusy(false);
    };

    try {
        if (!config || !config.openRouterApiKey) {
            showError('No API key configured.');
            return;
        }
        const session = await loadSession(startSessionId);
        if (startSessionId !== currentSessionId || interpretationRefsMap.get(interpretationId) !== refs) {
            return;
        }
        const effectiveModel = resolveQuickQuestionModel(session, selectedModelId);
        if (!effectiveModel) {
            showError('No model configured for quick questions.');
            return;
        }
        setHistoryItemModel(historyRefs, effectiveModel);
        const userMessage = await buildInterpretationFollowupMessage(
            translation,
            entry,
            interpretation.text,
            thread.previousQA,
            questionText
        );
        if (startSessionId !== currentSessionId || interpretationRefsMap.get(interpretationId) !== refs) {
            return;
        }
        const systemPrompt = buildInterpretationSystemPrompt(session, INTERPRETATION_FOLLOWUP_PROMPT);
        const jobSessionId = startSessionId;
        const job: FollowupStreamingState = {
            abort: () => undefined,
            entryId: entryId,
            interpretationId: interpretationId,
            sessionId: jobSessionId
        };
        interpretationFollowupJobs.set(interpretationId, job);
        const abortHandle = streamSendChatMessage(
            config.openRouterApiKey,
            userMessage,
            systemPrompt,
            effectiveModel,
            {
                onChunk: function(text: string, reasoning: string): void {
                    if (interpretationFollowupJobs.get(interpretationId) !== job) return;
                    if (reasoning && !text) {
                        if (refs.followupThinkingEl && refs.followupThinkingContentEl) {
                            refs.followupThinkingContentEl.textContent = reasoning;
                            refs.followupThinkingEl.style.display = '';
                        }
                    } else if (text) {
                        if (refs.followupThinkingEl) refs.followupThinkingEl.style.display = 'none';
                        if (historyRefs && historyRefs.answerEl.isConnected) {
                            scheduleStreamRender(historyRefs.answerEl, function(): void {
                                if (interpretationFollowupJobs.get(interpretationId) !== job) return;
                                historyRefs.answerEl.innerHTML = renderMarkdown(text);
                            });
                        }
                    }
                },
                onDone: function(fullText: string): void {
                    if (interpretationFollowupJobs.get(interpretationId) !== job) return;
                    interpretationFollowupJobs.delete(interpretationId);
                    if (refs.followupThinkingEl) refs.followupThinkingEl.style.display = 'none';
                    if (historyRefs) {
                        cancelStreamRender(historyRefs.answerEl);
                        if (historyRefs.answerEl.isConnected) historyRefs.answerEl.innerHTML = renderMarkdown(fullText);
                    }
                    thread.previousQA.push({
                        question: questionText,
                        answer: fullText,
                        model: effectiveModel,
                        modelName: getModelName(effectiveModel)
                    });
                    setBusy(false);
                    const latestTranslation = allTranslations.find(function(t) { return t.id === translationId; });
                    if (latestTranslation && interpretationRefsMap.get(interpretationId) !== refs) {
                        updateTranslationItemContent(latestTranslation);
                    }
                },
                onError: function(error: Error): void {
                    if (interpretationFollowupJobs.get(interpretationId) !== job) return;
                    interpretationFollowupJobs.delete(interpretationId);
                    if (refs.followupThinkingEl) refs.followupThinkingEl.style.display = 'none';
                    if (historyRefs) {
                        cancelStreamRender(historyRefs.answerEl);
                        historyRefs.answerEl.innerHTML = '<span class="text-danger">Error: ' + error.message + '</span>';
                    }
                    setBusy(false);
                }
            },
            getQuickQuestionReasoningToUse(session),
            config.questionTemperature
        );
        job.abort = abortHandle.abort;
    } catch (error) {
        showError((error as Error).message);
    }
}

/**
 * Shows a quick-question modal for asking about a draft or message.
 * Accepts optional options for context (sourceText, intentText, translationText),
 * a systemPrompt override, and the kind of context being asked about.
 * The first question asked about the text being composed (draft or translation) is
 * cached in memory so the next modal open pre-fills it. Follow-up questions in the
 * same chain do NOT update the cache.
 * @param {{ kind?: QuickQuestionKind; sourceText?: string; intentText?: string; systemPrompt?: string; placeholderQuestion?: string; prefillQuestion?: string; translationText?: string; replyTo?: ReplyReference }} [options] - Context and prompt overrides
 * @returns {void}
 */
function showQuickQuestionModal(options?: {
    kind?: QuickQuestionKind;
    sourceText?: string;
    intentText?: string;
    systemPrompt?: string;
    placeholderQuestion?: string;
    prefillQuestion?: string;
    translationText?: string;
    replyTo?: ReplyReference;
}): void {
    if (quickQuestionModalOpen) return;
    const template = document.getElementById('quick-question-modal-template') as HTMLTemplateElement | null;
    if (!template) return;
    quickQuestionModalOpen = true;

    const clone = template.content.cloneNode(true) as DocumentFragment;
    const modalEl = clone.firstElementChild as HTMLElement;
    document.body.appendChild(clone);

    const questionInput = modalEl.querySelector('#quick-question-input') as HTMLTextAreaElement | null;
    const modelSelect = modalEl.querySelector('#quick-question-model-select') as HTMLSelectElement | null;
    const submitBtn = modalEl.querySelector('#quick-question-submit-btn') as HTMLButtonElement | null;
    const cancelBtn = modalEl.querySelector('#quick-question-cancel-btn') as HTMLButtonElement | null;
    const thinkingEl = modalEl.querySelector('.translation-thinking') as HTMLElement | null;
    const thinkingContentEl = modalEl.querySelector('.thinking-content') as HTMLElement | null;
    const historyEl = modalEl.querySelector('.quick-question-history') as HTMLElement | null;
    if (modelSelect) {
        populateQuestionModelSelect(modelSelect, null);
        activeQuickQuestionModelSelect = modelSelect;
    }
    if (options?.placeholderQuestion && questionInput) questionInput.placeholder = options.placeholderQuestion;
    if (options?.prefillQuestion && questionInput) questionInput.value = options.prefillQuestion;

    const modal = new Modal(modalEl);
    let abortQuickQuestion: (() => void) | null = null;
    let dialogHistory: QuickQuestionHistoryEntry[] = [];
    let currentItemRefs: QuickQuestionHistoryItemRefs | null = null;
    let cleanedUp = false;

    function setBusy(busy: boolean): void {
        if (submitBtn) submitBtn.disabled = busy;
        if (questionInput) questionInput.disabled = busy;
        if (modelSelect) modelSelect.disabled = busy;
    }

    function showErrorInCurrentAnswer(message: string): void {
        if (currentItemRefs) {
            cancelStreamRender(currentItemRefs.answerEl);
            currentItemRefs.answerEl.innerHTML = '<span class="text-danger">' + message + '</span>';
        }
        currentItemRefs = null;
        setBusy(false);
    }

    function cleanup(): void {
        if (cleanedUp) return;
        cleanedUp = true;
        if (abortQuickQuestion) {
            abortQuickQuestion();
            abortQuickQuestion = null;
        }
        if (activeQuickQuestionModelSelect === modelSelect) activeQuickQuestionModelSelect = null;
        modalEl.removeEventListener('hidden.bs.modal', cleanup);
        if (modalEl.isConnected) modalEl.remove();
        quickQuestionModalOpen = false;
    }

    let hasAutoScrolledThisAnswer = false;

    if (submitBtn) {
        submitBtn.addEventListener('click', async function(): Promise<void> {
            hasAutoScrolledThisAnswer = false;
            const question = questionInput?.value.trim() || questionInput?.placeholder || "How's this?";
            const kind: QuickQuestionKind = options?.kind ?? 'draft';
            const selectedModelId = modelSelect?.value || null;

            if (dialogHistory.length === 0 && kind === 'translation') {
                cachedTranslationQuickQuestion = question;
            } else if (dialogHistory.length === 0 && kind === 'draft') {
                cachedDraftQuickQuestion = question;
            }

            setBusy(true);
            if (thinkingEl) thinkingEl.style.display = 'none';
            currentItemRefs = historyEl ? appendQuickQuestionHistoryItem(historyEl, question, true) : null;

            const isTranslationQuestion = kind === 'translation';
            const isMessageQuestion = kind === 'sourceMessage' || kind === 'contextNote';
            const sourceText = (isMessageQuestion || isTranslationQuestion)
                ? (options?.sourceText ?? '')
                : (document.getElementById('source-textarea') as HTMLTextAreaElement | null)?.value ?? '';
            let intentText: string;
            if (kind === 'translation') {
                intentText = options?.intentText ?? '';
            } else if (kind === 'draft') {
                intentText = (document.getElementById('intent-textarea') as HTMLTextAreaElement | null)?.value ?? '';
            } else {
                intentText = '';
            }

            if (!config || !config.openRouterApiKey) {
                showErrorInCurrentAnswer('No API key configured.');
                return;
            }
            const session = await loadSession(currentSessionId);
            const myLang = LANGUAGES.find(function(l) { return l.id === session?.myLanguage; });
            const myLangName = myLang?.name ?? session?.myLanguage ?? 'English';
            const theirLang = LANGUAGES.find(function(l) { return l.id === session?.theirLanguage; });
            const theirLangName = theirLang?.name ?? session?.theirLanguage ?? 'Foreign';
            const effectiveModel = resolveQuickQuestionModel(session, selectedModelId);
            if (!effectiveModel) {
                showErrorInCurrentAnswer('No model configured for quick questions.');
                return;
            }
            setHistoryItemModel(currentItemRefs, effectiveModel);
            const reasoningLevel = getQuickQuestionReasoningToUse(session);
            const translationInstructions = session?.translationInstructions ?? '';
            const translationTags = session?.translationTags;
            const langInstructionsKey = 'langInstructions_' + (session?.theirLanguage ?? '');
            const langInstructions = await getPreference(langInstructionsKey) ?? undefined;
            const translationModelId = getTranslationModelToUse(session);
            const translationModelName = translationModelId ? getModelName(translationModelId) : 'an LLM';
            const effectivePrompt = options?.systemPrompt ?? QUICK_QUESTION_DRAFT_PROMPT;
            const systemPrompt = effectivePrompt
                .replace(/\[LANGUAGE\]/g, myLangName)
                .replace(/\[TARGET_LANGUAGE\]/g, theirLangName)
                .replace(/\[TRANSLATION_MODEL\]/g, translationModelName);
            const userMessage = await buildQuickQuestionMessage(
                question, sourceText, intentText, myLangName, dialogHistory,
                isMessageQuestion ? sourceText : undefined,
                options?.translationText,
                translationInstructions,
                translationTags,
                langInstructions,
                options?.replyTo
            );

            const abortHandle = streamSendChatMessage(
                config.openRouterApiKey,
                userMessage,
                systemPrompt,
                effectiveModel,
                {
                    onChunk: function(text: string, reasoning: string): void {
                        const hasReasoning = reasoning.length > 0;
                        const hasText = text.length > 0;
                        if (hasReasoning && !hasText) {
                            if (thinkingEl && thinkingContentEl) {
                                thinkingContentEl.textContent = reasoning;
                                thinkingEl.style.display = '';
                            }
                            if (currentItemRefs) currentItemRefs.answerEl.innerHTML = '';
                            if (!hasAutoScrolledThisAnswer && dialogHistory.length > 0) {
                                hasAutoScrolledThisAnswer = true;
                                submitBtn?.scrollIntoView({ behavior: 'smooth', block: 'end' });
                            }
                        } else if (hasText) {
                            if (thinkingEl) thinkingEl.style.display = 'none';
                            const answerEl = currentItemRefs?.answerEl;
                            if (answerEl) {
                                scheduleStreamRender(answerEl, function(): void {
                                    answerEl.innerHTML = renderMarkdown(text);
                                });
                            }
                        }
                    },
                    onDone: function(fullText: string): void {
                        abortQuickQuestion = null;
                        if (thinkingEl) thinkingEl.style.display = 'none';
                        if (currentItemRefs) {
                            cancelStreamRender(currentItemRefs.answerEl);
                            currentItemRefs.answerEl.innerHTML = renderMarkdown(fullText);
                        }
                        dialogHistory.push({
                            question,
                            answer: fullText,
                            model: effectiveModel,
                            modelName: getModelName(effectiveModel)
                        });
                        currentItemRefs = null;
                        if (submitBtn) submitBtn.textContent = 'Ask another';
                        setBusy(false);
                        if (questionInput) {
                            questionInput.value = '';
                            questionInput.placeholder = 'Elaborate?';
                        }
                    },
                    onError: function(error: Error): void {
                        abortQuickQuestion = null;
                        if (thinkingEl) thinkingEl.style.display = 'none';
                        console.error('[quickQuestion] Error:', error);
                        if (currentItemRefs) {
                            cancelStreamRender(currentItemRefs.answerEl);
                            currentItemRefs.answerEl.innerHTML = '<span class="text-danger">Error: ' + error.message + '</span>';
                        }
                        currentItemRefs = null;
                        if (submitBtn) submitBtn.textContent = 'Ask';
                        setBusy(false);
                    }
                },
                reasoningLevel,
                config.questionTemperature
            );
            abortQuickQuestion = abortHandle.abort;
        });
    }

    if (cancelBtn) {
        cancelBtn.addEventListener('click', function(): void {
            if (!modalEl.isConnected) return;
            modal.hide();
        });
    }

    modalEl.addEventListener('hidden.bs.modal', cleanup);
    modal.show();
}
