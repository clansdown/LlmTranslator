/**
 * Core translation logic
 * Pure functions with no DOM dependencies — importable from SW or main thread
 */
import type { Translation, TranslationEntry, TranslationWordItem, WordItem, MessageReplyReference, TextReplyReference, ReplyReference, GenerationStatus, InterpretationAlternative } from '@/types/translation';
import type { TranslationTag } from '@/types/translationTag';

/**
 * Legacy fields that may exist on saved translations or entries before normalization.
 */
interface LegacyTranslationFields {
    source?: string;
    intent?: string;
    model?: string;
    modelName?: string;
    prompt?: string;
    promptContent?: string;
    translation?: string;
    explanation?: string;
    nuances?: string;
    reasoning?: string;
    reasoningDetails?: string;
    literalRetranslation?: string;
    literalPending?: boolean;
    wordDefinitions?: string;
    wordData?: TranslationWordItem[];
    wordPending?: boolean;
    interpretation?: string;
    interpretationPending?: boolean;
}

/**
 * Legacy entry input shape accepted during normalization.
 */
type LegacyTranslationEntry = Partial<TranslationEntry> & LegacyTranslationFields;

/**
 * Translation with optional legacy top-level mirror fields.
 */
type TranslationWithLegacy = Translation & LegacyTranslationFields;

/**
 * Reports whether a value is a valid generation status.
 * @param {unknown} value - Value to test
 * @returns {boolean} True when value is a GenerationStatus
 */
function isGenerationStatus(value: unknown): value is GenerationStatus {
    return value === 'pending' || value === 'streaming' || value === 'complete' || value === 'error';
}

/**
 * Creates a deterministic id for a legacy translation alternative.
 * @param {string} translationId - Owning translation id
 * @param {number} index - Entry index
 * @returns {string} Stable alternative id
 */
export function createEntryId(translationId: string, index: number): string {
    return `entry-${translationId}-${index}`;
}

/**
 * Creates a deterministic id for a legacy interpretation alternative.
 * @param {string} translationId - Owning translation id
 * @param {string} entryId - Owning translation alternative id
 * @param {number} index - Interpretation index
 * @returns {string} Stable interpretation id
 */
export function createInterpretationId(translationId: string, entryId: string, index: number): string {
    return `interp-${translationId}-${entryId}-${index}`;
}

/**
 * Creates a pending interpretation alternative.
 * @param {string} id - Stable interpretation id
 * @param {string} model - Model id
 * @param {string} modelName - Model display name
 * @returns {InterpretationAlternative} New pending interpretation alternative
 */
export function createPendingInterpretationAlternative(id: string, model: string, modelName: string): InterpretationAlternative {
    return {
        id,
        model,
        modelName,
        text: '',
        reasoning: '',
        status: 'pending',
        error: null
    };
}

/**
 * Creates a pending translation alternative.
 * @param {Object} fields - Fields copied into the new alternative
 * @param {string} fields.id - Stable alternative id
 * @param {string} fields.source - Source text
 * @param {string} fields.intent - Intent text
 * @param {string} fields.model - Model id
 * @param {string} fields.modelName - Model display name
 * @param {string} fields.prompt - Prompt name
 * @param {string} fields.promptContent - Prompt content
 * @returns {TranslationEntry} New pending translation alternative
 */
export function createPendingTranslationAlternative(fields: {
    id: string;
    source: string;
    intent: string;
    model: string;
    modelName: string;
    prompt: string;
    promptContent: string;
}): TranslationEntry {
    return {
        id: fields.id,
        source: fields.source,
        intent: fields.intent,
        model: fields.model,
        modelName: fields.modelName,
        prompt: fields.prompt,
        promptContent: fields.promptContent,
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
        status: 'pending',
        error: null,
        interpretations: []
    };
}

/**
 * Formats a timestamp as local date/time string
 * @param {number} ts - Timestamp in milliseconds
 * @returns {string} Formatted string like "2025-06-02 14:30"
 */
export function formatTimestamp(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Formats a timestamp as local date/time with the local UTC offset
 * @param {number} ts - Timestamp in milliseconds
 * @returns {string} Formatted string like "2025-06-02 14:30 +02:00"
 */
export function formatTimestampWithOffset(ts: number): string {
    const d = new Date(ts);
    // getTimezoneOffset returns minutes behind UTC, so negate it to get the offset
    const offsetMinutes = -d.getTimezoneOffset();
    const sign = offsetMinutes < 0 ? '-' : '+';
    const absMinutes = Math.abs(offsetMinutes);
    const pad = (n: number) => String(n).padStart(2, '0');
    const offset = `${sign}${pad(Math.floor(absMinutes / 60))}:${pad(absMinutes % 60)}`;
    return `${formatTimestamp(ts)} ${offset}`;
}

/**
 * Strips user-defined translation tags from text
 * @param {string} text - Text to strip tags from
 * @param {TranslationTag[]} tags - Tags to strip
 * @returns {string} Clean text
 */
export function stripTranslationTags(text: string, tags: TranslationTag[]): string {
    let cleaned = text;
    for (const tag of tags) {
        const openEscaped = tag.openTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const closeEscaped = tag.closeTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        cleaned = cleaned.replace(new RegExp(openEscaped, 'g'), '');
        cleaned = cleaned.replace(new RegExp(closeEscaped, 'g'), '');
    }
    return cleaned;
}

/**
 * Strips translation tags from text based on entry mode
 * Used for building history where output text may contain register/formality tags
 * @param {string} text - Text to strip
 * @param {string} pill - The entry's pill type
 * @param {TranslationTag[]} outputTags - Tags to strip for output pills
 * @returns {string} Stripped text
 */
export function stripIfNeeded(text: string, pill: string, outputTags: TranslationTag[]): string {
    if (pill === 'output' && outputTags.length > 0) {
        return stripTranslationTags(text, outputTags);
    }
    return text;
}

/**
 * Extracts structured result from raw streaming text
 * Parses <translation>, <explanation>, and <nuances> XML tags
 * @param {string} rawText - Raw streaming output text
 * @returns {{ translation: string; explanation: string; nuances: string }} Parsed sections
 */
export function extractStructuredResult(rawText: string): { translation: string; explanation: string; nuances: string } {
    let translation = "";
    let explanation = "";
    let nuances = "";

    const transMatch = rawText.match(/<translation>([\s\S]*?)<\/translation>/i);
    if (transMatch) {
        translation = transMatch[1].trim();
    }

    const explMatch = rawText.match(/<explanation>([\s\S]*?)<\/explanation>/i);
    if (explMatch) {
        explanation = explMatch[1].trim();
    }

    const nuancesMatch = rawText.match(/<nuances>([\s\S]*?)<\/nuances>/i);
    if (nuancesMatch) {
        nuances = nuancesMatch[1].trim();
    }

    return { translation, explanation, nuances };
}

/**
 * Decodes common XML entities found in model output
 * @param {string} text - Text to decode
 * @returns {string} Decoded text
 */
function decodeXmlEntities(text: string): string {
    return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, function(match: string, entity: string): string {
        const lower = entity.toLowerCase();
        if (lower === 'amp') return '&';
        if (lower === 'lt') return '<';
        if (lower === 'gt') return '>';
        if (lower === 'quot') return '"';
        if (lower === 'apos') return "'";
        if (lower === 'nbsp') return '\u00A0';

        let code = NaN;
        if (lower.startsWith('#x')) {
            code = parseInt(lower.slice(2), 16);
        } else if (lower.startsWith('#')) {
            code = parseInt(lower.slice(1), 10);
        }

        if (Number.isFinite(code)) {
            try {
                return String.fromCodePoint(code);
            } catch {
                return match;
            }
        }

        return match;
    });
}

/**
 * Strips nested markup from a field value
 * @param {string} text - Field text
 * @returns {string} Text without nested tags
 */
function stripNestedMarkup(text: string): string {
    return text.replace(/<[^>]*>/g, '');
}

/**
 * Extracts a named field from a word item, tolerating attributes and whitespace
 * @param {string} inner - The content inside an item tag
 * @param {string} tagName - Field tag to extract
 * @returns {string | null} Field text, or null when the tag is absent
 */
function extractWordField(inner: string, tagName: string): string | null {
    const regex = new RegExp('<' + tagName + '\\b[^>]*>([\\s\\S]*?)<\\/' + tagName + '>', 'i');
    const match = regex.exec(inner);
    if (!match) {
        return null;
    }
    return decodeXmlEntities(stripNestedMarkup(match[1])).trim();
}

/**
 * Parses one item into a WordItem
 * @param {string} inner - The content inside an item tag
 * @returns {WordItem | null} Parsed word item, or null when no word is present
 */
function parseWordItem(inner: string): WordItem | null {
    const word = extractWordField(inner, 'word');
    if (!word) {
        return null;
    }

    const item: WordItem = {
        type: 'word',
        word: word,
        def: extractWordField(inner, 'def') ?? ''
    };

    const pos = extractWordField(inner, 'pos');
    const lemma = extractWordField(inner, 'lemma');
    const grammar = extractWordField(inner, 'grammar');
    const exp = extractWordField(inner, 'exp');

    if (pos) item.pos = pos;
    if (lemma) item.lemma = lemma;
    if (grammar) item.grammar = grammar;
    if (exp) item.exp = exp;

    return item;
}

/**
 * Normalizes model output before tokenizing
 * @param {string} xml - Raw model output
 * @returns {string} XML without fences, declarations, or comments
 */
function normalizeWordDefinitionsXml(xml: string): string {
    return xml
        .replace(/```[a-z]*\s*([\s\S]*?)```/gi, function(_match: string, body: string): string {
            return body;
        })
        .replace(/<\?xml[\s\S]*?\?>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Parses word definitions XML into structured items.
 * Tolerates whitespace, attributes, mixed case, code fences, and old <exp>/<nl> output.
 * @param {string} xml - Raw XML string from LLM
 * @returns {TranslationWordItem[]} Parsed word definition items
 */
export function parseWordDefinitions(xml: string): TranslationWordItem[] {
    const normalized = normalizeWordDefinitionsXml(xml);
    const items: TranslationWordItem[] = [];
    const tokenRegex = /<item\b[^>]*>([\s\S]*?)<\/item>|<p\b[^>]*>([\s\S]*?)<\/p>|<br\s*\/?>|<nl\s*\/?>|<space\s*\/?>/gi;
    let match: RegExpExecArray | null;

    while ((match = tokenRegex.exec(normalized)) !== null) {
        const token = match[0];
        if (/^<item\b/i.test(token)) {
            const item = parseWordItem(match[1] ?? '');
            if (item) {
                items.push(item);
            }
        } else if (/^<p\b/i.test(token)) {
            items.push({
                type: 'punct',
                text: decodeXmlEntities(match[2] ?? '')
            });
        } else if (/^<space\b/i.test(token)) {
            items.push({
                type: 'space'
            });
        } else {
            items.push({
                type: 'nl'
            });
        }
    }

    return items;
}

/**
 * Derives a missing legacy entry status from its content and message status.
 * @param {LegacyTranslationEntry} entry - Entry being normalized
 * @param {Translation} translation - Owning translation
 * @param {number} index - Entry index after legacy active-entry promotion
 * @returns {GenerationStatus} Normalized status
 */
function deriveEntryStatus(entry: LegacyTranslationEntry, translation: Translation, index: number): GenerationStatus {
    if (isGenerationStatus(entry.status)) {
        return entry.status;
    }
    const hasText = typeof entry.translation === 'string' && entry.translation.trim().length > 0;
    if (hasText) {
        return 'complete';
    }
    if (index === 0 && isGenerationStatus(translation.status) && translation.status !== 'complete') {
        return translation.status;
    }
    if (translation.status === 'error') {
        return 'error';
    }
    return 'complete';
}

/**
 * Normalizes one interpretation object in place, preserving its identity.
 * @param {Translation} translation - Owning translation
 * @param {string} entryId - Stable entry id
 * @param {object} target - Interpretation object to mutate
 * @param {number} index - Interpretation index
 * @returns {InterpretationAlternative} The same object, normalized
 */
function normalizeInterpretationInPlace(
    translation: Translation,
    entryId: string,
    target: object,
    index: number
): InterpretationAlternative {
    const existing = target as Partial<InterpretationAlternative>;
    if (typeof existing.id !== 'string' || !existing.id) {
        existing.id = createInterpretationId(translation.id, entryId, index);
    }
    existing.model = typeof existing.model === 'string' ? existing.model : '';
    existing.modelName = typeof existing.modelName === 'string' ? existing.modelName : '';
    existing.text = typeof existing.text === 'string' ? existing.text : '';
    existing.reasoning = typeof existing.reasoning === 'string' ? existing.reasoning : '';
    existing.status = isGenerationStatus(existing.status) ? existing.status : 'complete';
    existing.error = typeof existing.error === 'string' ? existing.error : null;
    return existing as InterpretationAlternative;
}

/**
 * Creates a placeholder interpretation object for a non-object array element.
 * @param {Translation} translation - Owning translation
 * @param {string} entryId - Stable entry id
 * @param {number} index - Interpretation index
 * @returns {InterpretationAlternative} New placeholder interpretation
 */
function createEmptyInterpretation(translation: Translation, entryId: string, index: number): InterpretationAlternative {
    return {
        id: createInterpretationId(translation.id, entryId, index),
        model: '',
        modelName: '',
        text: '',
        reasoning: '',
        status: 'complete',
        error: null
    };
}

/**
 * Normalizes the interpretations array for one translation entry in place.
 * Preserves the existing array and interpretation object references.
 * @param {Translation} translation - Owning translation
 * @param {string} entryId - Stable entry id
 * @param {LegacyTranslationEntry} entry - Entry being normalized
 * @returns {InterpretationAlternative[]} Normalized interpretations (same array when already present)
 */
function normalizeInterpretations(translation: Translation, entryId: string, entry: LegacyTranslationEntry): InterpretationAlternative[] {
    const rawInterpretations: unknown = entry.interpretations;
    const hasLegacyInterpretation = typeof entry.interpretation === 'string' && entry.interpretation.trim().length > 0;
    if (Array.isArray(rawInterpretations) && (rawInterpretations.length > 0 || (!hasLegacyInterpretation && !entry.interpretationPending))) {
        for (let index = 0; index < rawInterpretations.length; index++) {
            const raw = rawInterpretations[index];
            if (raw && typeof raw === 'object') {
                normalizeInterpretationInPlace(translation, entryId, raw, index);
            } else {
                rawInterpretations[index] = createEmptyInterpretation(translation, entryId, index);
            }
        }
        return rawInterpretations as InterpretationAlternative[];
    }

    const legacyText = entry.interpretation;
    const legacyPending = entry.interpretationPending === true;
    if (typeof legacyText === 'string' && legacyText.trim().length > 0) {
        return [{
            id: createInterpretationId(translation.id, entryId, 0),
            model: '',
            modelName: '',
            text: legacyText,
            reasoning: '',
            status: 'complete',
            error: null
        }];
    }
    if (legacyPending) {
        return [{
            id: createInterpretationId(translation.id, entryId, 0),
            model: '',
            modelName: '',
            text: '',
            reasoning: '',
            status: 'pending',
            error: null
        }];
    }
    return [];
}

/**
 * Normalizes one translation entry in place.
 * @param {Translation} translation - Owning translation
 * @param {TranslationEntry} entry - Entry to normalize
 * @param {number} index - Entry index
 * @returns {void}
 */
function normalizeEntry(translation: Translation, entry: TranslationEntry, index: number): void {
    const legacyEntry = entry as TranslationEntry & LegacyTranslationFields & Partial<TranslationEntry>;
    if (typeof legacyEntry.id !== 'string' || !legacyEntry.id) {
        legacyEntry.id = createEntryId(translation.id, index);
    }
    legacyEntry.status = deriveEntryStatus(legacyEntry, translation, index);
    legacyEntry.error = typeof legacyEntry.error === 'string' ? legacyEntry.error : (legacyEntry.status === 'error' ? 'Generation was interrupted.' : null);
    const normalizedInterpretations = normalizeInterpretations(translation, legacyEntry.id, legacyEntry);
    if (legacyEntry.interpretations !== normalizedInterpretations) {
        legacyEntry.interpretations = normalizedInterpretations;
    }
    delete legacyEntry.interpretation;
    delete legacyEntry.interpretationPending;
}

/**
 * Ensures a translation has normalized entries with at least one entry.
 * Promotes a legacy active entry, migrates legacy top-level fields, and
 * converts legacy single interpretation fields into interpretation alternatives.
 * @param {Translation} translation - Translation object to normalize
 * @returns {void}
 */
export function ensureEntries(translation: Translation): void {
    const legacyTranslation = translation as TranslationWithLegacy;
    if (!translation.entries || translation.entries.length === 0) {
        const legacyActiveIndex = typeof translation.activeEntryIndex === 'number' ? translation.activeEntryIndex : 0;
        const entryId = createEntryId(translation.id, 0);
        const status: GenerationStatus = isGenerationStatus(translation.status) ? translation.status : 'complete';
        const legacyEntry: LegacyTranslationEntry = {
            id: entryId,
            source: legacyTranslation.source ?? '',
            intent: legacyTranslation.intent ?? '',
            model: legacyTranslation.model ?? '',
            modelName: legacyTranslation.modelName ?? '',
            prompt: legacyTranslation.prompt ?? '',
            promptContent: legacyTranslation.promptContent ?? '',
            translation: legacyTranslation.translation ?? '',
            explanation: legacyTranslation.explanation ?? '',
            nuances: legacyTranslation.nuances ?? '',
            reasoning: legacyTranslation.reasoning ?? '',
            reasoningDetails: legacyTranslation.reasoningDetails ?? '',
            literalRetranslation: legacyTranslation.literalRetranslation,
            literalPending: legacyTranslation.literalPending,
            wordDefinitions: legacyTranslation.wordDefinitions,
            wordData: legacyTranslation.wordData,
            wordPending: legacyTranslation.wordPending,
            interpretation: legacyTranslation.interpretation,
            interpretationPending: legacyTranslation.interpretationPending,
            status: legacyActiveIndex === 0 ? status : undefined,
            error: legacyActiveIndex === 0 ? translation.error : null,
            interpretations: undefined
        };
        translation.entries = [legacyEntry as TranslationEntry];
    } else if (translation.activeEntryIndex > 0 && translation.activeEntryIndex < translation.entries.length) {
        const activeEntry = translation.entries.splice(translation.activeEntryIndex, 1)[0];
        translation.entries.unshift(activeEntry);
    }

    translation.entries.forEach(function(entry: TranslationEntry, index: number): void {
        normalizeEntry(translation, entry, index);
    });
    translation.activeEntryIndex = 0;
    translation.includeInContext = translation.includeInContext ?? false;
}

/**
 * Gets the primary/context translation alternative.
 * Prefers the first complete alternative, otherwise the first available one.
 * @param {Translation} translation - Translation to inspect
 * @returns {TranslationEntry | null} Primary alternative, or null when unavailable
 */
export function getPrimaryAlternative(translation: Translation): TranslationEntry | null {
    ensureEntries(translation);
    const complete = translation.entries.find(function(entry: TranslationEntry): boolean {
        return entry.status === 'complete';
    });
    return complete ?? translation.entries[0] ?? null;
}

/**
 * Finds a translation alternative by stable id.
 * @param {Translation} translation - Translation to inspect
 * @param {string} alternativeId - Alternative id
 * @returns {TranslationEntry | undefined} Matching alternative
 */
export function getAlternativeById(translation: Translation, alternativeId: string): TranslationEntry | undefined {
    ensureEntries(translation);
    return translation.entries.find(function(entry: TranslationEntry): boolean {
        return entry.id === alternativeId;
    });
}

/**
 * Finds an interpretation alternative by stable id.
 * @param {TranslationEntry} entry - Translation alternative to inspect
 * @param {string} interpretationId - Interpretation id
 * @returns {InterpretationAlternative | undefined} Matching interpretation alternative
 */
export function getInterpretationById(entry: TranslationEntry, interpretationId: string): InterpretationAlternative | undefined {
    return entry.interpretations.find(function(interpretation: InterpretationAlternative): boolean {
        return interpretation.id === interpretationId;
    });
}

/**
 * Gets the canonical entry storing shared input source sections.
 * @param {Translation} translation - Translation to inspect
 * @returns {TranslationEntry | null} First alternative, or null when unavailable
 */
export function getSourceSectionsEntry(translation: Translation): TranslationEntry | null {
    ensureEntries(translation);
    return translation.entries[0] ?? null;
}

/**
 * Syncs legacy top-level mirror fields from the primary alternative.
 * @param {Translation} translation - Translation to sync
 * @returns {void}
 */
export function syncTopLevelFromPrimary(translation: Translation): void {
    ensureEntries(translation);
    const primary = getPrimaryAlternative(translation);
    if (!primary) return;
    const mirror = translation as TranslationWithLegacy;
    mirror.source = primary.source;
    mirror.intent = primary.intent;
    mirror.model = primary.model;
    mirror.modelName = primary.modelName;
    mirror.prompt = primary.prompt;
    mirror.promptContent = primary.promptContent;
    mirror.translation = primary.translation;
    mirror.explanation = primary.explanation;
    mirror.nuances = primary.nuances;
    mirror.reasoning = primary.reasoning;
    mirror.reasoningDetails = primary.reasoningDetails;
    mirror.literalRetranslation = primary.literalRetranslation;
    mirror.literalPending = primary.literalPending;
    mirror.wordDefinitions = primary.wordDefinitions;
    mirror.wordData = primary.wordData;
    mirror.wordPending = primary.wordPending;
    const firstInterpretation = primary.interpretations[0];
    mirror.interpretation = firstInterpretation?.text;
    mirror.interpretationPending = firstInterpretation
        ? (firstInterpretation.status === 'pending' || firstInterpretation.status === 'streaming')
        : false;
    translation.status = primary.status;
    translation.error = primary.error;
    translation.activeEntryIndex = 0;
}

/**
 * A reply reference with its texts resolved against the currently loaded messages.
 */
export type ResolvedReplyReference =
    | {
        kind: 'message';
        pill: 'input' | 'output';
        timestamp: number;
        source: string;
        translation: string;
    }
    | {
        kind: 'text';
        pill?: 'input' | 'output';
        text: string;
    };

/**
 * The display-oriented view of a reply reference.
 * @property {string} roleLabel - Human-readable author label ("Me", "Them", or a quoted label)
 * @property {number | null} timestamp - Target timestamp, or null for a free-text quote
 * @property {string} primaryText - The text the user would naturally read
 * @property {string} secondaryText - The counterpart text, when available
 * @property {boolean} quoted - Whether the reference is a user-supplied quote/description
 */
export interface ReplyReferenceDisplay {
    roleLabel: string;
    timestamp: number | null;
    primaryText: string;
    secondaryText: string;
    quoted: boolean;
}

/**
 * Resolves a reply reference, preferring the live target message when it is loaded.
 * @param {ReplyReference} reference - Reference to resolve
 * @param {ReadonlyArray<Translation>} candidates - Currently loaded messages to search
 * @returns {ResolvedReplyReference} Resolved reference
 */
export function resolveReplyReference(
    reference: ReplyReference,
    candidates: ReadonlyArray<Translation>
): ResolvedReplyReference {
    if (reference.kind === 'text') {
        return {
            kind: 'text',
            pill: reference.pill,
            text: reference.text
        };
    }

    const target = candidates.find(function(candidate: Translation): boolean {
        return candidate.id === reference.messageId;
    });
    if (target) {
        const entry = getPrimaryAlternative(target);
        if (entry) {
            return {
                kind: 'message',
                pill: reference.pill,
                timestamp: target.timestamp,
                source: entry.source,
                translation: entry.translation
            };
        }
    }

    return {
        kind: 'message',
        pill: reference.pill,
        timestamp: reference.timestamp,
        source: reference.source,
        translation: reference.translation
    };
}

/**
 * Creates a snapshot reference for an already loaded message.
 * @param {Translation} translation - Target message
 * @param {string} [alternativeId] - Explicit alternative to snapshot; defaults to primary
 * @returns {MessageReplyReference | null} Reference, or null for non-message pills
 */
export function createMessageReplyReference(translation: Translation, alternativeId?: string): MessageReplyReference | null {
    if (translation.pill !== 'input' && translation.pill !== 'output') {
        return null;
    }
    const entry = alternativeId ? getAlternativeById(translation, alternativeId) : getPrimaryAlternative(translation);
    return {
        kind: 'message',
        messageId: translation.id,
        timestamp: translation.timestamp,
        pill: translation.pill,
        source: entry?.source ?? '',
        translation: entry?.translation ?? ''
    };
}

/**
 * Creates a free-text reply reference.
 * @param {'input' | 'output' | undefined} pill - Author of the quoted message, when known
 * @param {string} text - Quote or description
 * @returns {TextReplyReference} Reference
 */
export function createTextReplyReference(
    pill: 'input' | 'output' | undefined,
    text: string
): TextReplyReference {
    return {
        kind: 'text',
        pill: pill,
        text: text.trim()
    };
}

/**
 * Builds the display data for a reply reference.
 * @param {ReplyReference} reference - Reference to display
 * @param {ReadonlyArray<Translation>} candidates - Currently loaded messages for live resolution
 * @returns {ReplyReferenceDisplay} Display data
 */
export function getReplyReferenceDisplay(
    reference: ReplyReference,
    candidates: ReadonlyArray<Translation>
): ReplyReferenceDisplay {
    const resolved = resolveReplyReference(reference, candidates);

    if (resolved.kind === 'text') {
        let roleLabel = 'a quoted message';
        if (resolved.pill === 'input') {
            roleLabel = 'Them (quoted)';
        } else if (resolved.pill === 'output') {
            roleLabel = 'Me (quoted)';
        }
        return {
            roleLabel: roleLabel,
            timestamp: null,
            primaryText: resolved.text,
            secondaryText: '',
            quoted: true
        };
    }

    const roleLabel = resolved.pill === 'input' ? 'Them' : 'Me';
    let primaryText = '';
    let secondaryText = '';
    if (resolved.pill === 'input') {
        primaryText = resolved.translation || resolved.source;
        secondaryText = resolved.translation && resolved.source !== resolved.translation ? resolved.source : '';
    } else {
        primaryText = resolved.source || resolved.translation;
        secondaryText = resolved.source && resolved.translation !== resolved.source ? resolved.translation : '';
    }

    return {
        roleLabel: roleLabel,
        timestamp: resolved.timestamp,
        primaryText: primaryText,
        secondaryText: secondaryText,
        quoted: false
    };
}

/**
 * Formats a <replying_to> block for a prompt.
 * @param {ReplyReference | undefined} reference - Reference to format
 * @param {ReadonlyArray<Translation>} candidates - Loaded messages for live resolution
 * @param {boolean} recipientView - Whether to include only the version the listener received
 * @param {TranslationTag[]} outputTags - Tags to strip from output translations
 * @returns {string} Formatted block, or an empty string when there is no reference
 */
export function buildReplyingToBlock(
    reference: ReplyReference | undefined,
    candidates: ReadonlyArray<Translation>,
    recipientView: boolean,
    outputTags: TranslationTag[]
): string {
    if (!reference) {
        return '';
    }

    if (reference.kind === 'text') {
        const roleAttribute = reference.pill
            ? ` role="${reference.pill === 'input' ? 'them' : 'me'}"`
            : '';
        return `<replying_to${roleAttribute} quoted="true">\n<text>${reference.text}</text>\n</replying_to>`;
    }

    const resolved = resolveReplyReference(reference, candidates);
    if (resolved.kind !== 'message') {
        return '';
    }

    const role = resolved.pill === 'input' ? 'them' : 'me';
    const header = `<replying_to role="${role}" ts="${formatTimestamp(resolved.timestamp)}">`;
    const translation = stripIfNeeded(resolved.translation, 'output', outputTags);

    if (recipientView) {
        const receivedText = resolved.pill === 'input' ? resolved.source : translation;
        return `${header}\n<text>${receivedText}</text>\n</replying_to>`;
    }

    return `${header}\n<original>${resolved.source}</original>\n<rendered>${translation}</rendered>\n</replying_to>`;
}
