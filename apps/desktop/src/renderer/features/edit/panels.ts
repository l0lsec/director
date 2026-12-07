import type { ComponentType } from 'react';
import type { Panel } from './store';

/** Side panels contributed by later features (transcript, text, audio, effects, captions, director, shorts). */
export interface EditPanel { id: Panel; label: string; component: ComponentType; order: number }
const panels: EditPanel[] = [];
export function registerEditPanel(p: EditPanel): void { const i = panels.findIndex((x) => x.id === p.id); if (i >= 0) panels[i] = p; else panels.push(p); panels.sort((a, b) => a.order - b.order); }
export function getEditPanels(): EditPanel[] { return panels; }

/** The left panel's four groups (Hick's law: four choices, then two or three). A panel not listed joins the last group. */
export interface PanelGroup { id: string; label: string; panels: Panel[] }
export const PANEL_GROUPS: PanelGroup[] = [
  { id: 'media', label: 'Media', panels: ['media', 'files'] },
  { id: 'cut', label: 'Cut', panels: ['transcript', 'effects'] },
  { id: 'style', label: 'Style', panels: ['text', 'motion', 'captions', 'audio'] },
  { id: 'ai', label: 'AI', panels: ['director', 'shorts', 'assistant', 'agent'] },
];
/** The group a panel belongs to. */
export function groupOf(panel: Panel): PanelGroup {
  return PANEL_GROUPS.find((g) => g.panels.includes(panel)) ?? PANEL_GROUPS[PANEL_GROUPS.length - 1]!;
}
