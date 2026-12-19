// ARTLIGHT (outils v2, lot A) : l'historique « Annuler / Rétablir » commun
// aux six outils. Module PUR : il ne connaît ni les outils ni le DOM, il
// empile des commandes. Essayé par tests/history.test.mjs.
//
// Une commande porte son outil (`owner`) : annuler un geste fait dans un
// outil fermé rouvre d'abord cet outil (c'est l'appelant qui le fait, voir
// tools/context.ts), pour qu'on voie ce qui est défait.

type Command = {
    label: string;          // « Point ajouté », « Mesure effacée »…
    owner: string;          // outil d'origine (clé de State : 'measureMode'…)
    undo: () => void;
    redo: () => void;
};

const MAX_COMMANDS = 100;

class History {
    private done: Command[] = [];

    private undone: Command[] = [];

    private listeners = new Set<() => void>();

    private max: number;

    // Pendant un undo ou un redo, les commandes ne s'empilent pas : la
    // restauration d'un état ne doit pas se compter comme un nouveau geste.
    private replaying = false;

    constructor(max = MAX_COMMANDS) {
        this.max = Math.max(1, max);
    }

    get isReplaying(): boolean {
        return this.replaying;
    }

    get canUndo(): boolean {
        return this.done.length > 0;
    }

    get canRedo(): boolean {
        return this.undone.length > 0;
    }

    get size(): number {
        return this.done.length;
    }

    peekUndo(): Command | null {
        return this.done[this.done.length - 1] ?? null;
    }

    peekRedo(): Command | null {
        return this.undone[this.undone.length - 1] ?? null;
    }

    push(command: Command) {
        if (this.replaying) return;
        this.done.push(command);
        if (this.done.length > this.max) this.done.splice(0, this.done.length - this.max);
        // Un geste neuf efface ce qu'on pouvait rétablir.
        this.undone = [];
        this.emit();
    }

    undo(): Command | null {
        const command = this.done.pop();
        if (!command) return null;
        this.replay(() => command.undo());
        this.undone.push(command);
        this.emit();
        return command;
    }

    redo(): Command | null {
        const command = this.undone.pop();
        if (!command) return null;
        this.replay(() => command.redo());
        this.done.push(command);
        this.emit();
        return command;
    }

    clear() {
        if (!this.done.length && !this.undone.length) return;
        this.done = [];
        this.undone = [];
        this.emit();
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private replay(fn: () => void) {
        this.replaying = true;
        try {
            fn();
        } finally {
            this.replaying = false;
        }
    }

    private emit() {
        this.listeners.forEach(listener => listener());
    }
}

// Commande par photographies : l'état d'un outil avant et après le geste.
// `same` évite d'empiler un geste qui n'a rien changé (clic dans le vide,
// glisser relâché sur place).
const snapshotCommand = <S>(
    label: string,
    owner: string,
    before: S,
    after: S,
    restore: (state: S) => void
): Command | null => {
    if (JSON.stringify(before) === JSON.stringify(after)) return null;
    return {
        label,
        owner,
        undo: () => restore(before),
        redo: () => restore(after)
    };
};

export { History, snapshotCommand, MAX_COMMANDS };

export type { Command };
