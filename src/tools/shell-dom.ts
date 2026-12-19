import { createSegmented } from '../tool-panel';
import { say } from './context';
import { getLengthUnit, setLengthUnit } from './unit-setting';
import { LENGTH_UNITS } from './units';
import type { LengthUnit } from './units';

// ARTLIGHT (outils v2, lot A) : les briques du gabarit commun des panneaux.
// Chaque outil compose son panneau avec elles, pour que tous se lisent de la
// même façon : une ligne « libellé, valeur », une note, un titre de section,
// une liste de résultats gardés, le choix de l'unité.

// eslint-disable-next-line no-undef
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

const addRow = (parent: HTMLElement, label: string, value: string, title?: string) => {
    const r = el('div', 'tool-row');
    const l = el('span', 'tool-row-label', label);
    const v = el('span', 'tool-row-value', value);
    if (title) r.title = title;
    r.append(l, v);
    parent.appendChild(r);
    return v;
};

const addNote = (parent: HTMLElement, text: string, warn = false) => {
    const n = el('div', warn ? 'tool-note tool-note-warn' : 'tool-note', text);
    parent.appendChild(n);
    return n;
};

const addSectionTitle = (parent: HTMLElement, text: string) => {
    const t = el('div', 'shell-section-title', text);
    parent.appendChild(t);
    return t;
};

type ListItem = {
    name: string;
    value: string;
    onDelete?: () => void;
    onSelect?: () => void;
    selected?: boolean;
};

const CROSS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

const addList = (parent: HTMLElement, items: ListItem[]) => {
    const list = el('div', 'shell-list');
    for (const item of items) {
        const row = el('div', item.selected ? 'shell-list-row selected' : 'shell-list-row');
        const name = el(item.onSelect ? 'button' : 'span', 'shell-list-name', item.name);
        if (item.onSelect) name.addEventListener('click', item.onSelect);
        const value = el('span', 'shell-list-value', item.value);
        row.append(name, value);
        if (item.onDelete) {
            const del = el('button', 'tool-icon-btn');
            del.title = say('shell.delete', { name: item.name });
            del.setAttribute('aria-label', del.title);
            del.innerHTML = CROSS;
            del.addEventListener('click', item.onDelete);
            row.appendChild(del);
        }
        list.appendChild(row);
    }
    parent.appendChild(list);
    return list;
};

// Choix de l'unité des longueurs : le même réglage que dans Réglages.
const addUnitField = (parent: HTMLElement) => {
    const row = el('div', 'shell-field');
    const label = el('span', undefined, say('units.length'));
    const seg = createSegmented<LengthUnit>(LENGTH_UNITS.map(u => ({ value: u, label: u })), getLengthUnit(), u => setLengthUnit(u));
    row.append(label, seg);
    parent.appendChild(row);
    return row;
};

// Détail replié (« Détail dans le repère », réglages avancés…). `open` garde
// l'état d'une reconstruction à l'autre.
const addDetails = (parent: HTMLElement, title: string, open: boolean, onToggle: (open: boolean) => void) => {
    const details = el('details', 'shell-details');
    details.open = open;
    details.addEventListener('toggle', () => onToggle(details.open));
    details.appendChild(el('summary', undefined, title));
    parent.appendChild(details);
    return details;
};

export { el, addRow, addNote, addSectionTitle, addList, addUnitField, addDetails };
export type { ListItem };
