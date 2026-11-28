// Types for validate.mjs, so the TypeScript tests can import it.

export const GLANCE_ICONS: string[];
export const GLANCE_MAX_BLOCKS: number;
export const GLANCE_MAX_CHARS: number;
export const GLANCE_MAX_CHARS_WIDGET: number;
export const DEFAULT_MANIFEST: string;

export function validateGlance(blocks: unknown): { ok: boolean; errors: string[]; valid: number };
export function checkArgs(schema: unknown, args: unknown): string[];
export function validateView(view: unknown, properties?: Record<string, unknown>, prefix?: string): string[];
export function validateManifest(manifest: unknown): { ok: boolean; errors: string[]; warnings: string[] };
export function validatePreview(preview: unknown, manifest: unknown): string[];
export function validateFolder(path?: string): { ok: boolean; lines: string[] };
