/**
 * Shared helpers for building model option labels and populating model selects.
 */
import type { VisionModel } from './types/api';

/**
 * Options controlling how a model dropdown is populated.
 * @property {boolean} includeDefault - Whether to prepend an empty-value default option
 * @property {string} [defaultLabel] - Label for the default option
 * @property {string | null} [selectedModelId] - Initially selected model id
 */
export interface ModelSelectOptions {
    includeDefault: boolean;
    defaultLabel?: string;
    selectedModelId?: string | null;
}

/**
 * Formats the display label for a model option, matching the main model-override selector.
 * @param {VisionModel} model - Model to format
 * @returns {string} Option label
 */
export function formatModelOptionLabel(model: VisionModel): string {
    if (!model.pricing) {
        return model.name;
    }
    const promptCost = (parseFloat(model.pricing.prompt) * 1_000_000).toFixed(2);
    const completionCost = (parseFloat(model.pricing.completion) * 1_000_000).toFixed(2);
    const providerPart = model.providerName ? ' by ' + model.providerName : '';
    return `${model.name}${providerPart} ($${promptCost}/$${completionCost})`;
}

/**
 * Populates a model select element with the supplied models and optional default option.
 * @param {HTMLSelectElement} select - Select element to populate
 * @param {VisionModel[]} models - Approved models
 * @param {ModelSelectOptions} options - Population options
 * @returns {void}
 */
export function populateModelSelect(select: HTMLSelectElement, models: VisionModel[], options: ModelSelectOptions): void {
    select.innerHTML = '';

    if (options.includeDefault) {
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = options.defaultLabel ?? 'Default LLM';
        select.appendChild(defaultOption);
    }

    for (const model of models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = formatModelOptionLabel(model);
        select.appendChild(option);
    }

    const requested = options.selectedModelId ?? '';
    if (requested && models.some(function(model: VisionModel): boolean { return model.id === requested; })) {
        select.value = requested;
    } else if (!options.includeDefault && models.length > 0) {
        select.value = models[0].id;
    } else {
        select.value = '';
    }
}
