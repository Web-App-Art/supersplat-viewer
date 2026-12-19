// Bancs de l'historique commun des outils (src/tools/history.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { History, snapshotCommand } from '../src/tools/history.ts';

const counter = () => {
    const state = { n: 0 };
    const set = (v) => {
        state.n = v;
    };
    return { state, set };
};

test('annuler puis rétablir', () => {
    const h = new History();
    const c = counter();
    c.set(1);
    h.push(snapshotCommand('plus un', 'measureMode', 0, 1, c.set));
    c.set(2);
    h.push(snapshotCommand('plus un', 'measureMode', 1, 2, c.set));
    assert.ok(h.canUndo);
    h.undo();
    assert.equal(c.state.n, 1);
    h.undo();
    assert.equal(c.state.n, 0);
    assert.ok(!h.canUndo);
    h.redo();
    assert.equal(c.state.n, 1);
});

test('un geste neuf efface ce qu’on pouvait rétablir', () => {
    const h = new History();
    const c = counter();
    h.push(snapshotCommand('a', 'x', 0, 1, c.set));
    h.undo();
    assert.ok(h.canRedo);
    h.push(snapshotCommand('b', 'x', 0, 5, c.set));
    assert.ok(!h.canRedo);
});

test('un geste sans changement ne s’empile pas', () => {
    assert.equal(snapshotCommand('rien', 'x', { a: [1, 2] }, { a: [1, 2] }, () => {}), null);
});

test('limite de 100 gestes', () => {
    const h = new History();
    for (let i = 0; i < 130; i++) h.push(snapshotCommand('g', 'x', i, i + 1, () => {}));
    assert.equal(h.size, 100);
});

test('rien ne s’empile pendant une restauration', () => {
    const h = new History();
    let inner = null;
    h.push({
        label: 'a',
        owner: 'x',
        undo: () => {
            inner = h.isReplaying;
            h.push({ label: 'parasite', owner: 'x', undo() {}, redo() {} });
        },
        redo() {}
    });
    h.undo();
    assert.equal(inner, true);
    assert.equal(h.size, 0);
    assert.ok(h.canRedo);
});

test('prévient à chaque changement', () => {
    const h = new History();
    let calls = 0;
    const off = h.onChange(() => calls++);
    h.push(snapshotCommand('a', 'x', 0, 1, () => {}));
    h.undo();
    h.redo();
    h.clear();
    off();
    h.push(snapshotCommand('a', 'x', 0, 1, () => {}));
    assert.equal(calls, 4);
});
