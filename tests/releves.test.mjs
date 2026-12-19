// Bancs du carnet de relevés (lot C) : numérotation, validation, aller et
// retour du fichier et du lien, refus des entrées altérées
// (docs/outils-v2.md, §4.7, points 3 et 5).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    FORMAT, decoderLien, ecrireCarnet, encoderLien, lireCarnet, lireCarnetTexte, lireReleve,
    numeroDe, refSuivante, valeurPrincipale
} from '../src/tools/releves-model.ts';

const T0 = '2026-12-19T10:00:00.000Z';

const mesure = (id, ref, extra = {}) => ({
    id, type: 'mesure', nom: '', ref, visible: true, cree: T0, modifie: T0, origine: 'visiteur',
    mode: 'points', points: [[0, 0, 0], [8, 0, 0]], valeur: 8, ...extra
});

const exemples = () => [
    mesure('m1', 'M1', { nom: 'Façade sud', vue: { position: [4, 1.6, 10], cible: [4, 1.3, 0] } }),
    mesure('m2', 'M2', { mode: 'angle', points: [[0, 1, 0], [0, 1, 1]], normales: [[1, 0, 0], [0, 0, 1]], valeur: 90 }),
    mesure('m3', 'M3', { mode: 'chaine', points: [[0, 0, 0], [1, 0, 0], [1, 0, 2]], valeur: 3, visible: false }),
    {
        id: 'z1', type: 'zone', nom: 'Terrasse', ref: 'S1', visible: true, cree: T0, modifie: T0, origine: 'visiteur',
        lecture: 'surface', points: [[0, 0, 0], [5.2, 0, 0], [5.2, 0, 3], [0, 0, 3]], ouvertures: [], resultats: { aire: 15.6, perimetre: 16.4 }
    },
    {
        id: 'v1', type: 'zone', nom: '', ref: 'V1', visible: true, cree: T0, modifie: T0, origine: 'visiteur',
        lecture: 'cubature', points: [[0, 0, 0], [2, 0, 0], [2, 0, 2], [0, 0, 2]], ouvertures: [],
        boite: { centre: [1, 0.5, 1], demiTailles: [1, 0.5, 1], cap: 0.3 }, resultats: { volume: 4 }
    },
    {
        id: 'c1', type: 'coupe', nom: '', ref: 'B-B', visible: true, cree: T0, modifie: T0, origine: 'visiteur',
        mode: 'verticale', trace: [[0, 0, 3], [8, 0, 3]],
        placement: { ancre: [4, 1, 3], long: [1, 0, 0], normale: [0, 0, 1], decalage: 0, sol: false },
        extremites: [], haut: [0, 1, 0], poignee: [4, 1, 3], longueurPoignee: 8,
        reglages: { epaisseur: 0.05, filtrerIsoles: true, exageration: 1 }, resultats: { longueur: 8 }
    },
    { id: 'p1', type: 'point', nom: 'Borne', ref: 'P1', visible: true, cree: T0, modifie: T0, origine: 'visiteur', position: [1.25, 0.5, -3] }
];

test('numérotation par nature, jamais réutilisée', () => {
    let c = {};
    const refs = [];
    for (const cle of ['M', 'M', 'CV', 'CV', 'S', 'PL', 'V', 'P', 'PR', 'H']) {
        const r = refSuivante(c, cle);
        refs.push(r.ref);
        c = r.compteurs;
    }
    assert.deepEqual(refs, ['M1', 'M2', 'A-A', 'B-B', 'S1', 'PL1', 'V1', 'P1', 'PR1', 'H1']);
    assert.equal(numeroDe('CV', 'AB-AB'), 28);
    assert.equal(refSuivante({ CV: 26 }, 'CV').ref, 'AA-AA');
    // un carnet lu relève les compteurs au plus grand numéro présent
    const lu = lireCarnet({ format: FORMAT, releves: [mesure('a', 'M7')], compteurs: { M: 2 } });
    assert.equal(lu.ok, true);
    assert.equal(lu.carnet.compteurs.M, 7);
});

test('fichier de relevés : aller et retour à l’identique', () => {
    const fichier = ecrireCarnet(exemples(), { M: 3, S: 1, V: 1, CV: 2, P: 1 }, { cree: T0, vue: { position: [1, 2, 3], cible: [0, 0, 0] } });
    const texte = JSON.stringify(fichier);
    const lu = lireCarnetTexte(texte);
    assert.equal(lu.ok, true);
    assert.equal(lu.ignores, 0);
    assert.equal(lu.carnet.releves.length, 7);
    assert.equal(JSON.stringify(ecrireCarnet(lu.carnet.releves, lu.carnet.compteurs, { cree: lu.carnet.cree, vue: lu.carnet.vue })), texte);
    // valeurs lues
    const v = Object.fromEntries(lu.carnet.releves.map(r => [r.ref, valeurPrincipale(r)]));
    assert.deepEqual(v.S1, { grandeur: 'surface', valeur: 15.6 });
    assert.deepEqual(v.M2, { grandeur: 'angle', valeur: 90 });
    assert.deepEqual(v.V1, { grandeur: 'volume', valeur: 4 });
    assert.deepEqual(v['B-B'], { grandeur: 'longueur', valeur: 8 });
    assert.equal(v.P1, null);
    assert.equal(lu.carnet.releves.find(r => r.ref === 'M3').visible, false);
});

test('lien : aller et retour, origine « reçu par lien »', async () => {
    const carnet = ecrireCarnet(exemples(), {}, { vue: { position: [1, 2, 3], cible: [0, 0, 0] } });
    const texte = await encoderLien(carnet);
    assert.ok(texte && texte.length < 6000, `lien de ${texte?.length} caractères`);
    assert.match(texte, /^[A-Za-z0-9_-]+$/);
    const lu = await decoderLien(texte);
    assert.equal(lu.ok, true);
    assert.equal(lu.carnet.releves.length, 7);
    assert.ok(lu.carnet.releves.every(r => r.origine === 'lien'));
    assert.deepEqual(lu.carnet.vue, { position: [1, 2, 3], cible: [0, 0, 0] });
    assert.deepEqual(lu.carnet.releves.find(r => r.ref === 'P1').position, [1.25, 0.5, -3]);
});

test('lien trop long : refusé à l’écriture', async () => {
    // 500 chaînes de 200 points tirés au hasard : incompressibles
    let s = 7;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 50;
    const releves = Array.from({ length: 60 }, (_, i) => mesure(`c${i}`, `M${i + 1}`, {
        mode: 'chaine', points: Array.from({ length: 200 }, () => [rnd(), rnd(), rnd()]), valeur: 1
    }));
    assert.equal(await encoderLien(ecrireCarnet(releves, {})), null);
});

test('entrées altérées : refusées sans exception', async () => {
    const bon = JSON.stringify(ecrireCarnet(exemples(), {}));
    // JSON tronqué
    for (const n of [0, 1, 10, bon.length / 2, bon.length - 1]) {
        const lu = lireCarnetTexte(bon.slice(0, n));
        assert.equal(lu.ok, false);
    }
    // pas un carnet
    for (const x of ['null', '[]', '42', '"x"', '{"format":"autre","releves":[]}', '{"format":"artlight.releves/1"}']) {
        assert.equal(lireCarnetTexte(x).ok, false, x);
    }
    // 10 000 relevés
    const trop = { format: FORMAT, releves: Array.from({ length: 10000 }, (_, i) => mesure(`m${i}`, `M${i + 1}`)) };
    assert.deepEqual(lireCarnet(trop), { ok: false, raison: 'trop' });
    assert.equal(lireCarnetTexte(JSON.stringify(trop)).ok, false);
    // nombres non finis, coordonnées folles, sommets en trop : le relevé est écarté
    const mauvais = [
        mesure('a', 'M1', { points: [[0, 0, 0], [Infinity, 0, 0]] }),
        mesure('b', 'M2', { points: [[0, 0, 0], [NaN, 0, 0]] }),
        mesure('c', 'M3', { points: [[0, 0, 0], [1e9, 0, 0]] }),
        mesure('d', 'M4', { valeur: -1 }),
        mesure('e', 'M5', { mode: 'chaine', points: Array.from({ length: 201 }, () => [0, 0, 0]) }),
        mesure('f', 'M6', { mode: 'inconnu' }),
        mesure('g h', 'M7'),
        mesure('i', 'M8', { cree: 'hier' }),
        mesure('j', 'M9', { points: [[0, 0], [1, 0, 0]] }),
        mesure('k', 'M10', { mode: 'angle' }),
        { id: 'z', type: 'zone', ref: 'S1', cree: T0, lecture: 'surface', points: [[0, 0, 0], [1, 0, 0]], resultats: {} },
        { id: 'y', type: 'zone', ref: 'S2', cree: T0, lecture: 'surface', points: [[0, 0, 0], [1, 0, 0], [1, 0, 1]], resultats: { aire: 'grand' } },
        { id: 'x', type: 'point', ref: 'P1', cree: T0, position: [0, 0, '1'] },
        { id: 'w', type: 'coupe', ref: 'A-A', cree: T0, mode: 'verticale', trace: [[0, 0, 0], [1, 0, 0]], placement: null, haut: [0, 1, 0], poignee: [0, 0, 0], longueurPoignee: 1, reglages: { epaisseur: 0.05, filtrerIsoles: false, exageration: 1 } },
        mesure('m1', 'M11'),
        mesure('m1', 'M12'),       // identifiant en double : le second est écarté
        null, 3, 'texte', []
    ];
    const lu = lireCarnet({ format: FORMAT, releves: mauvais });
    assert.equal(lu.ok, true);
    assert.deepEqual(lu.carnet.releves.map(r => r.id), ['m1']);
    assert.equal(lu.ignores, mauvais.length - 1);
    // JSON avec un nombre que JSON.parse ne connaît pas : refusé
    assert.equal(lireCarnetTexte(bon.replace('8,', 'Infinity,')).ok, false);
    // nom trop long : coupé à 80 caractères, caractères de contrôle retirés
    const r = lireReleve(mesure('n', 'M1', { nom: `a\u0000b${'x'.repeat(200)}` }));
    assert.equal(r.nom.length, 80);
    assert.ok(r.nom.startsWith('a b'));
    // lien altéré
    for (const t of ['', '***', 'AAAA', 'x'.repeat(30000), (await encoderLien(ecrireCarnet(exemples(), {}))).slice(0, 50)]) {
        const l = await decoderLien(t);
        assert.equal(l.ok, false, t.slice(0, 20));
    }
});

test('origine imposée par le chemin d’arrivée', () => {
    const r = lireReleve(mesure('a', 'M1', { origine: 'artlight' }), 'lien');
    assert.equal(r.origine, 'lien');
    assert.equal(lireReleve(mesure('a', 'M1', { origine: 'inconnue' })).origine, 'visiteur');
});
