import { Artifact, StructCodec, StructCodecOptions, createStructCodec } from '@cashscript/utils';
import { ArtifactStructs, StructsToCodecMap } from './types/type-inference.js';

export type StructCodecSource = Pick<Artifact, 'structs'>;

/**
 * Create a map of typed binary codecs for every packed struct schema declared in `source.structs`,
 * wired together so nested struct fields encode and decode recursively.
 *
 * Accepts any artifact or library object carrying `structs`.
 */
export function createStructCodecs<TSource extends StructCodecSource>(
  source: TSource,
  options?: StructCodecOptions,
): StructsToCodecMap<ArtifactStructs<TSource>> {
  const codecs: Record<string, StructCodec> = Object.create(null);
  const schemas = source.structs ?? [];
  for (const schema of schemas) {
    codecs[schema.name] = createStructCodec(schema, schemas, options);
  }
  return codecs as StructsToCodecMap<ArtifactStructs<TSource>>;
}
