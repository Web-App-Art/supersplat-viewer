// Banc de la carte des écarts (lot B, TKT-469). Les cas sont ceux du banc du package
// `@repo/visualisateur-bim` (src/ecarts.test.ts du dépôt artlight), dont src/maquette/ecarts.ts
// est la copie : les deux doivent lire et colorer de la même façon. Le fichier
// tests/donnees/ecarts-maison.json a été écrit par la conversion du CRM (ecartsMaquette.ts)
// depuis un rapport du moteur FABRIQUÉ pour la maison d'essai : le mur est (M3) décalé de 5 cm.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
    COULEURS_ECART,
    FORMAT_ECARTS,
    couleurEcart,
    etatAffiche,
    facesHorsTolerance,
    facesParElement,
    lireEcarts,
    synthetiser
} from '../src/maquette/ecarts.ts';

const face = f => ({
    nom: null,
    face: '+',
    plan: null,
    ecart: 0,
    medianeSignee: 0,
    medianeAbsolue: 0.004,
    p95: 0.012,
    parts: { '2cm': 0.9, '4cm': 0.97, '8cm': 1 },
    points: 1000,
    vue: 1,
    surface: 10,
    etat: 'bon',
    alertes: [],
    origine: 'mesure',
    carreaux: null,
    ...f
});

const fichier = faces => lireEcarts({ format: FORMAT_ECARTS, unite: 'm', tolerance: 0.02, calcul: {}, faces });

test('lecture : refuse ce qui n\'est pas un fichier d\'écarts, écarte une face mal formée', () => {
    assert.equal(lireEcarts(null), null);
    assert.equal(lireEcarts({ format: 'autre', faces: [] }), null);
    const f = lireEcarts({
        format: FORMAT_ECARTS,
        faces: [face({ element: 'A' }), { element: '', face: '+', etat: 'bon' }, { element: 'B', face: 'x', etat: 'bon' }, { ...face({ element: 'C' }), origine: 'n\'importe' }]
    });
    assert.deepEqual(f.faces.map(x => x.element), ['A', 'C']);
    assert.equal(f.faces[1].origine, 'mesure');
    assert.equal(f.tolerance, 0.02);
});

test('états affichés selon la tolérance et le signe', () => {
    assert.equal(etatAffiche(face({ ecart: 0.015 }), 0.02), 'dans');
    assert.equal(etatAffiche(face({ ecart: 0.02 }), 0.02), 'dans');
    assert.equal(etatAffiche(face({ ecart: 0.015 }), 0.01), 'en-retrait');
    assert.equal(etatAffiche(face({ ecart: -0.05 }), 0.02), 'en-avant');
    assert.equal(etatAffiche(face({ ecart: null, etat: 'non-conclu' }), 0.02), 'non-conclu');
    assert.equal(etatAffiche(face({ etat: 'deduite' }), 0.02), 'deduite');
    assert.equal(etatAffiche(face({ origine: 'suppose', ecart: 0.2 }), 0.02), 'deduite');
});

test('un élément prend la couleur de sa face la plus éloignée', () => {
    const f = fichier([
        face({ element: 'M', face: '+', ecart: 0.004 }),
        face({ element: 'M', face: '-', ecart: -0.06, etat: 'alerte' }),
        face({ element: 'S', face: 'dessus', ecart: null, etat: 'non-conclu' })
    ]);
    assert.equal(facesParElement(f, 0.02).get('M')[0].face, '-');
    assert.deepEqual(facesHorsTolerance(f, 0.05).map(x => x.element), ['M']);
    assert.deepEqual(facesHorsTolerance(f, 0.1), []);
});

test('couleurs : neutre dans la tolérance, orange en avant, bleu en retrait, saturées à 8 cm', () => {
    assert.deepEqual(couleurEcart(face({ ecart: 0.01 }), 0.02), [...COULEURS_ECART.dans]);
    const avant = couleurEcart(face({ ecart: -0.2 }), 0.02);
    assert.deepEqual(avant.map(v => Math.round(v * 100)), COULEURS_ECART.enAvant.map(v => Math.round(v * 100)));
    const retrait = couleurEcart(face({ ecart: 0.03 }), 0.02);
    assert.ok(retrait[2] > retrait[0], 'le bleu domine');
});

test('synthèse pondérée par la surface vue, faces déduites et non conclues à part', () => {
    const faces = [
        face({ element: 'A', ecart: 0.005, surface: 30, vue: 1 }),
        face({ element: 'B', ecart: -0.05, surface: 10, vue: 0.5, etat: 'alerte', parts: { '2cm': 0.1, '4cm': 0.3, '8cm': 1 } }),
        face({ element: 'C', ecart: null, etat: 'non-conclu', surface: 20, vue: 0.1, parts: null, points: 12 }),
        face({ element: 'D', etat: 'deduite', surface: 50, vue: 0 })
    ];
    const s = synthetiser(faces, 0.02);
    assert.deepEqual(s.faces, { total: 4, bon: 1, alerte: 1, nonConclu: 1, deduite: 1 });
    assert.equal(s.dansTolerance, Math.round((30 / 35) * 1000) / 1000);
    assert.equal(s.surfaceVue, Math.round((37 / 60) * 1000) / 1000);
    assert.equal(s.points.moins2cm, 0.5);
});

test('maison d\'essai : le mur est décalé de 5 cm sort en alerte, une face en avant, l\'autre en retrait', () => {
    const f = lireEcarts(JSON.parse(readFileSync(new URL('./donnees/ecarts-maison.json', import.meta.url), 'utf8')));
    const hors = facesHorsTolerance(f, 0.02);
    assert.deepEqual(hors.map(x => x.nom), ['Mur est', 'Mur est']);
    assert.deepEqual(hors.map(x => Math.abs(x.ecart)), [0.05, 0.05]);
    assert.deepEqual(hors.map(x => etatAffiche(x, 0.02)).sort(), ['en-avant', 'en-retrait']);
    // À 1 cm, les pignons (1,4 et 1,6 cm) et une face du mur nord (1,2 cm) sortent aussi ; à 5 cm, plus rien.
    assert.equal(facesHorsTolerance(f, 0.01).length, 5);
    assert.equal(facesHorsTolerance(f, 0.05).length, 0);
    // La cloison supposée est violette, jamais jugée.
    const cloison = f.faces.find(x => x.nom === 'Cloison');
    assert.equal(etatAffiche(cloison, 0.02), 'deduite');
});
