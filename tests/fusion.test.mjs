// Bancs de la fusion des carnets de l'appareil et du compte (lot F,
// docs/outils-v2.md, §6.3).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fusionnerCarnets } from '../src/tools/releves-fusion.ts';

const MAINTENANT = new Date('2026-12-20T10:00:00.000Z');
const J = n => new Date(MAINTENANT.getTime() - n * 86400e3).toISOString();

const mesure = (id, ref, cree, modifie = cree, valeur = 8) => ({
    id, type: 'mesure', nom: '', ref, visible: true, cree, modifie, origine: 'visiteur',
    mode: 'points', points: [[0, 0, 0], [valeur, 0, 0]], valeur
});
const carnet = (releves, supprimes = [], compteurs = {}) => ({ releves, supprimes, compteurs });

test('le plus récent gagne, de chaque côté', () => {
    const a = carnet([mesure('m1', 'M1', J(3), J(1), 8), mesure('m2', 'M2', J(3), J(3), 2)]);
    const b = carnet([mesure('m1', 'M1', J(3), J(2), 9), mesure('m2', 'M2', J(3), J(0.5), 3)]);
    const f = fusionnerCarnets(a, b, MAINTENANT);
    assert.equal(f.releves.find(r => r.id === 'm1').valeur, 8);
    assert.equal(f.releves.find(r => r.id === 'm2').valeur, 3);
    assert.equal(f.releves.length, 2);
});

test('un relevé effacé d\'un côté l\'est des deux', () => {
    const a = carnet([mesure('m1', 'M1', J(3))], [{ id: 'm2', le: J(1) }]);
    const b = carnet([mesure('m1', 'M1', J(3)), mesure('m2', 'M2', J(3))]);
    const f = fusionnerCarnets(a, b, MAINTENANT);
    assert.deepEqual(f.releves.map(r => r.id), ['m1']);
    assert.deepEqual(f.supprimes.map(s => s.id), ['m2']);
});

test('modifié après son effacement, il revit', () => {
    const a = carnet([], [{ id: 'm1', le: J(2) }]);
    const b = carnet([mesure('m1', 'M1', J(3), J(1))]);
    const f = fusionnerCarnets(a, b, MAINTENANT);
    assert.deepEqual(f.releves.map(r => r.id), ['m1']);
    assert.equal(f.supprimes.length, 0);
});

test('pierres tombales de plus de 30 jours oubliées', () => {
    const a = carnet([], [{ id: 'm9', le: J(31) }]);
    const f = fusionnerCarnets(a, carnet([mesure('m9', 'M1', J(40))]), MAINTENANT);
    assert.deepEqual(f.releves.map(r => r.id), ['m9']);
    assert.equal(f.supprimes.length, 0);
});

test('deux M1 différents : le plus récent devient M3', () => {
    const a = carnet([mesure('a1', 'M1', J(2))], [], { M: 1 });
    const b = carnet([mesure('b1', 'M1', J(5)), mesure('b2', 'M2', J(4))], [], { M: 2 });
    const f = fusionnerCarnets(a, b, MAINTENANT);
    const refs = Object.fromEntries(f.releves.map(r => [r.id, r.ref]));
    assert.deepEqual(refs, { b1: 'M1', b2: 'M2', a1: 'M3' });
    assert.deepEqual(f.renumerotes, ['a1']);
    assert.equal(f.compteurs.M, 3);
    assert.equal(f.releves.find(r => r.id === 'a1').modifie, MAINTENANT.toISOString());
});

test('la visibilité de l\'appareil reste', () => {
    const a = carnet([{ ...mesure('m1', 'M1', J(3), J(3)), visible: false }]);
    const b = carnet([mesure('m1', 'M1', J(3), J(1), 9)]);
    const f = fusionnerCarnets(a, b, MAINTENANT);
    assert.equal(f.releves[0].visible, false);
    assert.equal(f.releves[0].valeur, 9);
});
