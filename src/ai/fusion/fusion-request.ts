/**
 * The `fusion` field of the streamed chat's body: which models draft and which one writes the fused answer, each as `{ provider, model }`. Checked here for shape in one sentence; the service then checks every model against what this person can use, so a page cannot name a model it was not offered.
 */
import { ValidateBy } from 'class-validator';
import { MAX_DRAFTS, MIN_DRAFTS } from './fusion-format';

export interface FusionModelRef {
  provider: string;
  model: string;
}

export interface StreamFusion {
  /** The drafting models, two to four; left out, the default lineup. */
  drafters?: FusionModelRef[];
  /** The model that writes the fused answer; left out, the default. */
  writer?: FusionModelRef;
}

const isRef = (value: unknown): value is FusionModelRef => {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.provider === 'string' &&
    ref.provider.length >= 1 &&
    ref.provider.length <= 40 &&
    typeof ref.model === 'string' &&
    ref.model.length >= 1 &&
    ref.model.length <= 200
  );
};

/** The whole field checked as one value, so a refusal reads as one sentence. */
export function IsFusion() {
  return ValidateBy({
    name: 'isFusion',
    validator: {
      validate: (value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
          return false;
        const fusion = value as Record<string, unknown>;
        if (fusion.drafters !== undefined) {
          if (!Array.isArray(fusion.drafters)) return false;
          if (
            fusion.drafters.length < MIN_DRAFTS ||
            fusion.drafters.length > MAX_DRAFTS
          )
            return false;
          if (!fusion.drafters.every(isRef)) return false;
        }
        return fusion.writer === undefined || isRef(fusion.writer);
      },
      defaultMessage: () =>
        `Fusion takes ${MIN_DRAFTS} to ${MAX_DRAFTS} drafting models and one model to write the answer, each named by its provider and model.`,
    },
  });
}

/** Only the fields the service reads, copied, so nothing else in the body reaches it. */
export function cleanFusion(value: StreamFusion): StreamFusion {
  return {
    ...(value.drafters
      ? {
          drafters: value.drafters.map((ref) => ({
            provider: ref.provider,
            model: ref.model,
          })),
        }
      : {}),
    ...(value.writer
      ? {
          writer: {
            provider: value.writer.provider,
            model: value.writer.model,
          },
        }
      : {}),
  };
}
