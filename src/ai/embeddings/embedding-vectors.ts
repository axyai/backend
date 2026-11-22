/**
 * Vectors as retrieval keeps them: Float32 numbers at unit length, stored as bytes (little-endian, four a number) in each passage's `embedding` column, so reading a few hundred of them for one question is a copy rather than a parse. Plain Postgres stores them as `bytea`; nothing here needs the pgvector extension.
 */

/** The vector scaled to length 1 (a zero vector is returned as it is). */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const length = Math.sqrt(sum);
  if (!length) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / length;
  return out;
}

/** A vector as the bytes stored for it. */
export function toBytes(vector: Float32Array): Buffer {
  const out = Buffer.alloc(vector.length * 4);
  for (let i = 0; i < vector.length; i++) out.writeFloatLE(vector[i], i * 4);
  return out;
}

/** Stored bytes as a vector; null when they cannot be one (empty, or not a whole number of floats). */
export function fromBytes(
  bytes: Uint8Array | null | undefined,
): Float32Array | null {
  if (!bytes || bytes.length === 0 || bytes.length % 4 !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/** The cosine of two unit vectors (their dot product); null when their sizes differ, so vectors of different spaces are never compared. */
export function cosine(a: Float32Array, b: Float32Array): number | null {
  if (a.length !== b.length || a.length === 0) return null;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}
