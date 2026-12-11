// SPDX-License-Identifier: MIT
// The property key grammar's mode (keyform.ts), alone in its file so that switching it is this one line.
export type PropertyKeyMode = "free-text" | "folded-segments";
/** The mode this SDK writes and reads keys in (pending the PM's ruling on the key grammar). */
export const PROPERTY_KEY_MODE: PropertyKeyMode = "free-text";
