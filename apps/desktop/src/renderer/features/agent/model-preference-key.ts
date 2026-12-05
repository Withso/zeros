/** The settings key of the per-model configuration memory. Its own module so
 *  model-catalog can read a remembered context size without importing
 *  model-preferences (which imports model-catalog). */
export const MODEL_PREFERENCES_KEY = "model-preferences-by-model";
