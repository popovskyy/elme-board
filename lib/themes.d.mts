import type { ProjectTheme } from './store/types';
export const PRESETS: Record<string, { label: string; light: Record<string, string>; dark: Record<string, string> }>;
export const MODES: ('light' | 'dark')[];
export function luminance(hex: string): number;
export function contrast(a: string, b: string): number;
export function themeVars(theme?: Partial<ProjectTheme>, mode?: string): Record<string, string>;
export function themeCss(theme: Partial<ProjectTheme>): string;
export function markSvg(theme?: Partial<ProjectTheme>, size?: number): string;
export function markDataUrl(theme: Partial<ProjectTheme>): string;
