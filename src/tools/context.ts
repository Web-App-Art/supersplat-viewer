// ARTLIGHT (outils v2, lots A et E) : ce que les six outils partagent.
//
// - l'historique « Annuler / Rétablir » (History) et ses raccourcis ;
// - la consigne en haut de l'écran (ToolHint), une seule pour tous ;
// - le panneau commun (ToolShell) : colonne à droite sur ordinateur, feuille
//   à trois hauteurs sur téléphone ;
// - l'avis passager « … effacée · Annuler » (toast).
//
// Une seule instance par page, créée par initToolContext (ui.ts) avant les
// outils (viewer.ts). Voir docs/outils-v2.md, §1.2 et §2.

import { localize } from '../localization';
import { closeTools } from '../tool-utils';
import type { Global, State } from '../types';
import { History, snapshotCommand } from './history';
import type { Command } from './history';
import { getRelevesStore } from './releves-store';
import type { RelevesStore, StoreSnapshot } from './releves-store';

type ToolMode = 'measureMode' | 'areaMeasureMode' | 'flatnessMeasureMode' | 'volumeMeasureMode' | 'pointMode' | 'sectionMode' | 'maquetteMode';

const TOOL_MODES: readonly ToolMode[] = ['measureMode', 'areaMeasureMode', 'flatnessMeasureMode', 'sectionMode', 'volumeMeasureMode', 'pointMode', 'maquetteMode'];

// Texte d'un outil : clé `artlight.<key>`, {nom} remplacé par params.nom.
// Au doigt, la variante `<key>-touch` est prise si elle existe : plus aucun
// « Cliquez » ni « Échap » sur un téléphone.
const say = (key: string, params: Record<string, string | number> = {}, touch = false): string => {
    let text = '';
    if (touch) {
        const t = localize(`artlight.${key}-touch`);
        if (t !== `artlight.${key}-touch`) text = t;
    }
    if (!text) text = localize(`artlight.${key}`);
    for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value));
    return text;
};

// ── Consigne ──

type HintContent = {
    text: string;
    step?: number;
    of?: number;
    keys?: { key: string, label: string }[];   // raccourcis, masqués au doigt
    extra?: HTMLElement[];                      // boutons propres à l'outil
    lead?: HTMLElement[];                       // réglage à lire avant la consigne (type de coupe)
};

const FLASH_MS = 6000;

class ToolHint {
    readonly el: HTMLDivElement;

    private owner: string | null = null;

    private flashEl: HTMLDivElement;

    private flashTimer: ReturnType<typeof setTimeout> | null = null;

    private isTouch: () => boolean;

    constructor(parent: HTMLElement, isTouch: () => boolean) {
        this.isTouch = isTouch;
        this.el = document.createElement('div');
        this.el.id = 'toolHint';
        this.el.className = 'tool-hint hidden';
        this.el.setAttribute('role', 'status');
        this.el.setAttribute('aria-live', 'polite');
        parent.appendChild(this.el);

        this.flashEl = document.createElement('div');
        this.flashEl.id = 'toolFlash';
        this.flashEl.className = 'tool-flash hidden';
        parent.appendChild(this.flashEl);
    }

    set(owner: string, content: HintContent) {
        this.owner = owner;
        const el = this.el;
        el.textContent = '';
        for (const node of content.lead ?? []) el.appendChild(node);
        if (content.step && content.of) {
            const step = document.createElement('span');
            step.className = 'tool-hint-step';
            step.textContent = say('hint.step', { n: content.step, of: content.of });
            el.appendChild(step);
        }
        const text = document.createElement('span');
        text.className = 'tool-hint-text';
        text.textContent = content.text;
        el.appendChild(text);
        if (!this.isTouch()) {
            for (const k of content.keys ?? []) {
                const item = document.createElement('span');
                item.className = 'tool-hint-key';
                const kbd = document.createElement('kbd');
                kbd.textContent = k.key;
                item.append(kbd, document.createTextNode(` ${k.label}`));
                el.appendChild(item);
            }
        }
        for (const node of content.extra ?? []) el.appendChild(node);
        el.classList.remove('hidden');
    }

    clear(owner: string) {
        if (this.owner !== owner) return;
        this.owner = null;
        this.el.textContent = '';
        this.el.classList.add('hidden');
    }

    // Consigne passagère sous la consigne (précision réduite, avis).
    flash(text: string, ms = FLASH_MS) {
        this.flashEl.textContent = text;
        this.flashEl.classList.remove('hidden');
        if (this.flashTimer) clearTimeout(this.flashTimer);
        this.flashTimer = setTimeout(() => {
            this.flashEl.classList.add('hidden');
            this.flashTimer = null;
        }, ms);
    }
}

// ── Panneau commun ──

type ShellHeight = 'peek' | 'half' | 'full';

type ShellTab = {
    label: string;
    active?: boolean;
    id?: string;
    onClick: () => void;
};

type ShellAction = {
    label: string;
    onClick: () => void;
    primary?: boolean;
    disabled?: boolean;
    title?: string;
};

const COLLAPSED_KEY = 'artlight.shell.collapsed';

const HEIGHTS: ShellHeight[] = ['peek', 'half', 'full'];

const ICON_CLOSE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const ICON_DOWN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';
const ICON_UP = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg>';

// Sous 720 px de large (portrait) : feuille basse. Sous 500 px de haut
// (paysage) : panneau à droite sur toute la hauteur, sans poignée.
const isPhonePortrait = () => window.matchMedia('(max-width: 719px)').matches;

class ToolShell {
    readonly el: HTMLDivElement;

    private owner: string | null = null;

    private titleEl: HTMLDivElement;

    private summaryEl: HTMLDivElement;

    private bodyEl: HTMLDivElement;

    private footerEl: HTMLDivElement;

    // Lot D : onglets d'une même zone (Surface, Planéité, Cubature).
    private tabsEl: HTMLDivElement;

    private collapseButton: HTMLButtonElement;

    private collapsed: boolean;

    private height: ShellHeight = 'peek';

    constructor(parent: HTMLElement, onClose: () => void) {
        this.collapsed = (() => {
            try {
                return localStorage.getItem(COLLAPSED_KEY) === '1';
            } catch {
                return false;
            }
        })();

        this.el = document.createElement('div');
        this.el.id = 'toolShell';
        this.el.className = 'tool-shell hidden';
        this.el.setAttribute('role', 'region');

        // Poignée de la feuille (téléphone en portrait seulement).
        const handle = document.createElement('div');
        handle.className = 'tool-shell-handle';
        handle.appendChild(document.createElement('span'));
        this.bindHandle(handle);

        const header = document.createElement('div');
        header.className = 'tool-shell-header';
        const titles = document.createElement('div');
        titles.className = 'tool-shell-titles';
        this.titleEl = document.createElement('div');
        this.titleEl.className = 'tool-shell-title';
        this.summaryEl = document.createElement('div');
        this.summaryEl.className = 'tool-shell-summary';
        titles.append(this.titleEl, this.summaryEl);

        this.collapseButton = document.createElement('button');
        this.collapseButton.className = 'tool-icon-btn tool-shell-collapse';
        this.collapseButton.addEventListener('click', () => {
            if (isPhonePortrait()) {
                this.setHeight(this.height === 'peek' ? 'half' : 'peek');
            } else {
                this.setCollapsed(!this.collapsed);
            }
        });

        const close = document.createElement('button');
        close.className = 'tool-icon-btn tool-shell-close';
        close.innerHTML = ICON_CLOSE;
        close.title = say('shell.close');
        close.setAttribute('aria-label', close.title);
        close.addEventListener('click', onClose);

        header.append(titles, this.collapseButton, close);

        this.tabsEl = document.createElement('div');
        this.tabsEl.className = 'tool-shell-tabs tool-seg hidden';
        this.tabsEl.setAttribute('role', 'tablist');

        this.bodyEl = document.createElement('div');
        this.bodyEl.className = 'tool-shell-body';

        this.footerEl = document.createElement('div');
        this.footerEl.className = 'tool-shell-footer';

        this.el.append(handle, header, this.tabsEl, this.bodyEl, this.footerEl);
        parent.appendChild(this.el);
        this.applyState();
    }

    get isOpen(): boolean {
        return this.owner !== null;
    }

    // Ouvre le panneau pour un outil et rend son corps, vide.
    open(owner: string, title: string): HTMLDivElement {
        const fresh = this.owner !== owner;
        this.owner = owner;
        this.titleEl.textContent = title;
        if (fresh) {
            this.summaryEl.textContent = '';
            this.bodyEl.textContent = '';
            this.footerEl.textContent = '';
            this.setTabsEl([]);
            // Passer d'un onglet de la zone à l'autre garde la hauteur.
            if (!this.keepHeight) this.height = 'peek';
        }
        this.keepHeight = false;
        this.el.dataset.owner = owner;
        this.el.classList.remove('hidden');
        this.applyState();
        return this.bodyEl;
    }

    body(owner: string): HTMLDivElement | null {
        return this.owner === owner ? this.bodyEl : null;
    }

    setTitle(owner: string, title: string) {
        if (this.owner === owner) this.titleEl.textContent = title;
    }

    // Le résultat, en grand, lisible même feuille repliée.
    setSummary(owner: string, text: string) {
        if (this.owner !== owner) return;
        this.summaryEl.textContent = text;
        this.summaryEl.classList.toggle('empty', !text);
    }

    // Onglets en tête du panneau (lot D) ; un onglet actif ne fait rien.
    setTabs(owner: string, tabs: ShellTab[]) {
        if (this.owner !== owner) return;
        this.setTabsEl(tabs);
    }

    // Le prochain open() vient d'un onglet : la feuille garde sa hauteur.
    keepHeightOnce() {
        this.keepHeight = true;
    }

    private keepHeight = false;

    private setTabsEl(tabs: ShellTab[]) {
        this.tabsEl.textContent = '';
        for (const tab of tabs) {
            const button = document.createElement('button');
            button.className = tab.active ? 'tool-seg-btn active' : 'tool-seg-btn';
            button.textContent = tab.label;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(!!tab.active));
            if (tab.id) button.dataset.tab = tab.id;
            if (!tab.active) button.addEventListener('click', tab.onClick);
            this.tabsEl.appendChild(button);
        }
        this.tabsEl.classList.toggle('hidden', tabs.length === 0);
    }

    setActions(owner: string, actions: ShellAction[]) {
        if (this.owner !== owner) return;
        this.footerEl.textContent = '';
        for (const action of actions) {
            const button = document.createElement('button');
            button.className = action.primary ? 'tool-btn primary' : 'tool-btn';
            button.textContent = action.label;
            if (action.title) button.title = action.title;
            button.disabled = !!action.disabled;
            button.addEventListener('click', action.onClick);
            this.footerEl.appendChild(button);
        }
        this.footerEl.classList.toggle('hidden', actions.length === 0);
    }

    // Au premier résultat, l'outil propose la mi-hauteur. Jamais plein écran
    // de lui-même, et jamais moins haut que ce que le visiteur a choisi.
    suggest(height: ShellHeight) {
        if (HEIGHTS.indexOf(height) > HEIGHTS.indexOf(this.height) && height !== 'full') {
            this.setHeight(height);
        }
    }

    close(owner: string) {
        if (this.owner !== owner) return;
        this.owner = null;
        this.bodyEl.textContent = '';
        this.footerEl.textContent = '';
        this.summaryEl.textContent = '';
        this.setTabsEl([]);
        delete this.el.dataset.owner;
        this.el.classList.add('hidden');
    }

    private setCollapsed(collapsed: boolean) {
        this.collapsed = collapsed;
        try {
            localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
        } catch {
            // navigation privée
        }
        this.applyState();
    }

    private setHeight(height: ShellHeight) {
        this.height = height;
        this.applyState();
    }

    private applyState() {
        this.el.classList.toggle('collapsed', this.collapsed);
        this.el.dataset.height = this.height;
        const phone = isPhonePortrait();
        const down = phone ? this.height !== 'peek' : !this.collapsed;
        this.collapseButton.innerHTML = down === phone ? ICON_DOWN : ICON_UP;
        const label = say(down ? 'tool.collapse' : 'tool.expand');
        this.collapseButton.title = label;
        this.collapseButton.setAttribute('aria-label', label);
        this.collapseButton.setAttribute('aria-expanded', String(down));
    }

    // Tirer la poignée choisit la hauteur la plus proche ; la toucher passe
    // à la suivante (repliée, mi-hauteur, plein écran, repliée…).
    private bindHandle(handle: HTMLElement) {
        let startY = 0;
        let startHeight = 0;
        let moved = false;
        handle.addEventListener('pointerdown', (event) => {
            startY = event.clientY;
            startHeight = this.el.getBoundingClientRect().height;
            moved = false;
            handle.setPointerCapture(event.pointerId);
            event.stopPropagation();
        });
        handle.addEventListener('pointermove', (event) => {
            if (!handle.hasPointerCapture(event.pointerId)) return;
            const dy = event.clientY - startY;
            if (Math.abs(dy) > 6) moved = true;
            if (moved) this.el.style.height = `${Math.max(56, startHeight - dy)}px`;
        });
        handle.addEventListener('pointerup', (event) => {
            if (!handle.hasPointerCapture(event.pointerId)) return;
            handle.releasePointerCapture(event.pointerId);
            this.el.style.height = '';
            if (!moved) {
                this.setHeight(HEIGHTS[(HEIGHTS.indexOf(this.height) + 1) % HEIGHTS.length]);
                return;
            }
            const h = startHeight - (event.clientY - startY);
            const vh = window.innerHeight;
            const nearest = h < vh * 0.25 ? 'peek' : h < vh * 0.65 ? 'half' : 'full';
            this.setHeight(nearest);
        });
    }
}

// ── Avis passager avec « Annuler » ──

const TOAST_MS = 6000;

class ToolToast {
    readonly el: HTMLDivElement;

    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(parent: HTMLElement) {
        this.el = document.createElement('div');
        this.el.id = 'toolToast';
        this.el.className = 'tool-toast hidden';
        this.el.setAttribute('role', 'status');
        parent.appendChild(this.el);
    }

    show(text: string, action?: { label: string, onClick: () => void }) {
        this.el.textContent = '';
        const span = document.createElement('span');
        span.textContent = text;
        this.el.appendChild(span);
        if (action) {
            const button = document.createElement('button');
            button.textContent = action.label;
            button.addEventListener('click', () => {
                this.hide();
                action.onClick();
            });
            this.el.appendChild(button);
        }
        this.el.classList.remove('hidden');
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.hide(), TOAST_MS);
    }

    hide() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.el.classList.add('hidden');
    }
}

// ── Contexte ──

// Photographie d'un geste : l'état de l'outil et le carnet (lot C) ; un
// outil écrit son relevé terminé dans le carnet, annuler doit l'en retirer.
type Capture<S> = { t: S; r: StoreSnapshot };

// Propriétaire d'un geste : un outil, ou le panneau « Relevés ».
type Owner = ToolMode | 'carnet';

type ToolContext = {
    global: Global;
    history: History;
    hint: ToolHint;
    shell: ToolShell;
    toast: ToolToast;
    isTouch: () => boolean;
    say: (key: string, params?: Record<string, string | number>) => string;
    releves: RelevesStore;
    // Geste suivi par l'historique, par photographies de l'état de l'outil
    // et du carnet.
    track: <S>(owner: Owner, label: string, snapshot: () => S, restore: (s: S) => void, mutate: () => void) => boolean;
    // Photographie et remise en place (glisser un sommet).
    capture: <S>(snapshot: () => S) => Capture<S>;
    reinstate: <S>(restore: (s: S) => void, s: Capture<S>) => void;
    // Ouvre un outil (et ferme les autres).
    openTool: (mode: ToolMode) => void;
    // Outil proposé dans cette visite (tous, ou Mesure seule : lot F).
    toolAllowed: (mode: ToolMode) => boolean;
    // Ouvre le panneau « Relevés » (et ferme les outils).
    openCarnet: () => void;
    undo: () => void;
    redo: () => void;
};

let context: ToolContext | null = null;

const openTool = (state: State, mode: ToolMode) => {
    if (state[mode]) return;
    closeTools(state);
    state[mode] = true;
};

const openCarnet = (state: State) => {
    if (state.relevesMode) return;
    closeTools(state);
    state.relevesMode = true;
};

const initToolContext = (global: Global): ToolContext => {
    if (context) return context;

    const ui = document.getElementById('ui') ?? document.body;
    const isTouch = () => global.state.inputMode === 'touch';
    const toolAllowed = (mode: ToolMode) => global.config.tools !== 'essential' || mode === 'measureMode' || mode === 'maquetteMode';
    const history = new History();
    const hint = new ToolHint(ui, isTouch);
    const shell = new ToolShell(ui, () => closeTools(global.state));
    const toast = new ToolToast(ui);
    const releves = getRelevesStore();

    // Défaire (ou refaire) un geste fait dans un outil fermé : on rouvre
    // d'abord l'outil, pour voir ce qui change.
    const replay = (command: Command | null, run: () => Command | null, key: string) => {
        if (!command) return;
        if (TOOL_MODES.includes(command.owner as ToolMode)) openTool(global.state, command.owner as ToolMode);
        else if (command.owner === 'carnet') openCarnet(global.state);
        const done = run();
        if (done) hint.flash(say(key, { what: done.label }), 2500);
        global.app.renderNextFrame = true;
    };

    const undo = () => replay(history.peekUndo(), () => history.undo(), 'history.undone');

    const redo = () => replay(history.peekRedo(), () => history.redo(), 'history.redone');

    // Ctrl+Z (Cmd+Z sur Mac) annule, Ctrl+Maj+Z et Ctrl+Y rétablissent ; pas
    // pendant la saisie d'un champ, qui garde son propre « annuler ».
    document.addEventListener('keydown', (event) => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
        const key = event.key.toLowerCase();
        if (key === 'z' && !event.shiftKey) {
            if (!history.canUndo) return;
            event.preventDefault();
            undo();
        } else if ((key === 'z' && event.shiftKey) || key === 'y') {
            if (!history.canRedo) return;
            event.preventDefault();
            redo();
        }
    });

    // L'outil d'abord : sa photographie écrit son relevé terminé dans le
    // carnet (synchronisation), le carnet ensuite.
    const capture = <S>(snapshot: () => S): Capture<S> => {
        const t = snapshot();
        return { t, r: releves.snapshot() };
    };

    // Le carnet d'abord, puis l'outil, qui y retrouve son relevé.
    const reinstate = <S>(restore: (s: S) => void, s: Capture<S>) => {
        releves.restore(s.r);
        restore(s.t);
    };

    const track = <S>(owner: Owner, label: string, snapshot: () => S, restore: (s: S) => void, mutate: () => void): boolean => {
        if (history.isReplaying) {
            mutate();
            return false;
        }
        const before = capture(snapshot);
        mutate();
        const after = capture(snapshot);
        const command = snapshotCommand(label, owner, before, after, (s: Capture<S>) => reinstate(restore, s));
        if (command) history.push(command);
        return !!command;
    };

    context = {
        global,
        history,
        hint,
        shell,
        toast,
        isTouch,
        say: (key, params) => say(key, params, isTouch()),
        releves,
        track,
        capture,
        reinstate,
        openTool: (mode) => {
            if (toolAllowed(mode)) openTool(global.state, mode);
        },
        toolAllowed,
        openCarnet: () => openCarnet(global.state),
        undo,
        redo
    };
    return context;
};

const getToolContext = (): ToolContext => {
    if (!context) throw new Error('initToolContext doit être appelé avant les outils');
    return context;
};

export { initToolContext, getToolContext, TOOL_MODES, say };

export type { ToolContext, ToolMode, Owner, Capture, HintContent, ShellAction, ShellHeight, ShellTab };
