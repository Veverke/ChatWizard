// src/instructions/hash.ts
//
// The one content-hash implementation for the instructions feature.
//
// The priming file's write decision compares the bytes on disk with the bytes a
// Chat Wizard release is recorded to have written, and the manifest stores the
// hash of every file Chat Wizard owns. If those two places computed hashes
// differently (different encoding, different normalisation) every user would see
// a phantom "modified outside Chat Wizard" conflict, so both use this function.

import { createHash } from 'crypto';

/**
 * `sha256` of the UTF-8 bytes of `text`, lowercase hex.
 *
 * Text is never normalised here: line endings, trailing whitespace and the final
 * newline are part of the identity of a file on purpose — a rewritten file with
 * different line endings *is* a different file.
 */
export function sha256Hex(text: string): string {
    return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}
