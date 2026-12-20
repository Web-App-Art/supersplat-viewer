// Banc de la lecture des maquettes reçues (lot A).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lireDemandeAdresse, lireListeMaquettes } from '../src/maquette/sources.ts';

const POSE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

test('liste lue, entrées douteuses écartées', () => {
    const lu = lireListeMaquettes({
        format: 'artlight.maquettes/1',
        maquettes: [
            { id: 'm1', titre: 'Maquette', url: 'https://bucket.example/m1.glb', pose: POSE, poseValidee: true, lienMaquette: 'https://clients.artlight.fr/projets/a/maquette/l', droits: { caler: true } },
            { id: 'm2', url: 'javascript:alert(1)' },
            { id: 'm3', url: 'https://bucket.example/m3.glb', pose: [1, 2, 3], poseValidee: true },
            null
        ]
    });
    assert.ok('maquettes' in lu);
    assert.equal(lu.maquettes.length, 2);
    assert.deepEqual(lu.maquettes[0].droits, { caler: true, relire: false });
    assert.equal(lu.maquettes[0].poseValidee, true);
    assert.equal(lu.maquettes[1].pose, null, 'pose illisible : aucune');
    assert.equal(lu.maquettes[1].poseValidee, false, 'pas validée sans pose');
    assert.equal(lu.maquettes[1].titre, 'm3');
    assert.deepEqual(lireListeMaquettes({ format: 'autre', maquettes: [] }), { raison: 'format inconnu' });
});

test('adresse de la visite : local et production', () => {
    const q = '?maquette=http://localhost:4003/m.glb&maquettePose=1,0,0,0,0,1,0,0,0,0,1,0&vueIfc=1,2,3;4,5,6&element=2O2Fr$t4X7Zf8NOew3FLOH&maquetteEcarts=http://localhost:4003/e.json';
    const local = lireDemandeAdresse(q, true);
    assert.equal(local.maquette, 'http://localhost:4003/m.glb');
    assert.deepEqual(local.pose, POSE);
    assert.deepEqual(local.vueIfc, { position: [1, 2, 3], cible: [4, 5, 6] });
    assert.equal(local.element, '2O2Fr$t4X7Zf8NOew3FLOH');
    assert.equal(local.ecarts, 'http://localhost:4003/e.json');
    const prod = lireDemandeAdresse(q, false);
    assert.equal(prod.maquette, null, 'un .glb par son adresse : localhost seulement');
    assert.equal(prod.pose, null);
    assert.equal(prod.ecarts, null, 'des écarts par leur adresse : localhost seulement');
    assert.equal(lireDemandeAdresse('?maquettesApi=https://clients.artlight.fr/api/visites/x/maquettes', false).api,
        'https://clients.artlight.fr/api/visites/x/maquettes');
    assert.equal(lireDemandeAdresse('?maquettesApi=https://ailleurs.example/api', false).api, null);
    assert.equal(lireDemandeAdresse('?maquettesApi=http://crm.artlight.fr/api', false).api, null);
});
