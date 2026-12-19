// Banc de la pose d'une maquette BIM sur la visite (lot A) : la pose par le
// géoréférencement reprend, au millimètre, les points calculés par le moteur
// scan-to-BIM (tests/donnees/pose-reference.json) ; trois points ; affinage
// sur les murs d'une maison décalée.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { parseGtx, undulation } from '../src/geoid.ts';
import {
    affinerSurMurs,
    appliquer,
    epsgDuSysteme,
    inverser,
    lirePose,
    poseParGeoref,
    poseParTroisPoints
} from '../src/maquette/pose.ts';

const ref = JSON.parse(readFileSync(new URL('./donnees/pose-reference.json', import.meta.url), 'utf8'));
const gtx = readFileSync(new URL('../static/geoid/fr_ign_RAF20.gtx', import.meta.url));
const grille = parseGtx(gtx.buffer.slice(gtx.byteOffset, gtx.byteOffset + gtx.byteLength));
const ondulation = (lat, lon) => undulation(grille, lat, lon);

const DATUM = { 'EPSG:2154': 'NGF-IGN69', 'EPSG:3943': 'NGF-IGN69' };

for (const cas of ref.cas) {
    test(`géoréférencement : ${cas.nom}`, () => {
        const g = cas.georef;
        const georef = { ...g, datumVertical: DATUM[g.crs] };
        const visite = { epsg: cas.visite.epsg, offset: cas.visite.offset, heightRef: cas.visite.heightRef };
        const r = poseParGeoref(georef, visite, { ondulation, rayon: 100 });
        assert.ok('pose' in r, r.erreur);
        assert.ok(r.controle.residu < 0.001, `résidu ${r.controle.residu}`);
        for (const [q, attendu] of cas.points) {
            const p = appliquer(r.pose, q);
            const ecart = Math.hypot(p[0] - attendu[0], p[1] - attendu[1], p[2] - attendu[2]);
            // proj4 contre les séries du moteur, RAF20 en GTX contre la copie du moteur : 3 mm au plus.
            assert.ok(ecart < 0.003, `${cas.nom} ${q} : ${(ecart * 1000).toFixed(2)} mm`);
        }
        if (cas.visite.heightRef === 'ellipsoid') {
            assert.ok(Math.abs(r.controle.ondulation - cas.ondulation) < 0.01, `ondulation ${r.controle.ondulation}`);
        } else {
            assert.equal(r.controle.ondulation, null);
            assert.ok(Math.abs(r.controle.rotationDeg - 30) < 1e-6);
            assert.ok(Math.abs(r.controle.echelle - 1) < 1e-9);
        }
    });
}

for (const cas of ref.cas.filter(c => c.calageMoteur)) {
    test(`géoréférencement : rotation et échelle comme le calage du moteur (${cas.nom})`, () => {
        // Axe X de la maquette à l'Est : la rotation et l'échelle de la pose sont celles du changement de système seul.
        const georef = { ...cas.georef, abscisseX: 1, ordonneeX: 0, datumVertical: 'NGF-IGN69' };
        const r = poseParGeoref(georef, cas.visite, { ondulation });
        assert.ok('pose' in r, r.erreur);
        assert.ok(Math.abs(r.controle.rotationDeg - cas.calageMoteur.rotationDeg) < 0.0005, String(r.controle.rotationDeg));
        assert.ok(Math.abs(r.controle.echelle - cas.calageMoteur.echelle) < 0.000002, String(r.controle.echelle));
    });
}

test('géoréférencement : refus dits', () => {
    const g = { ...ref.cas[0].georef, datumVertical: 'NGF-IGN69' };
    const v = ref.cas[0].visite;
    assert.match(poseParGeoref({ ...g, crs: 'Système local' }, v, { ondulation }).erreur, /inconnu/);
    assert.match(poseParGeoref({ ...g, crs: 'EPSG:27572' }, v, { ondulation }).erreur, /non géré/);
    assert.match(poseParGeoref(g, { ...v, epsg: 4326 }, { ondulation }).erreur, /visite non géré/);
    assert.match(poseParGeoref(g, v, {}).erreur, /géoïde indisponible/);
    // Hors de la grille du géoïde (une maquette déclarée en Lambert-93 en pleine Méditerranée, au sud de la grille).
    assert.match(poseParGeoref({ ...g, nord: 5900000 }, v, { ondulation }).erreur, /hors de la grille/);
    // Visite en hauteur NGF : pas de géoïde, pas besoin de la grille.
    assert.ok('pose' in poseParGeoref(g, { ...v, heightRef: 'ngf' }, {}));
    // Maquette en hauteur ellipsoïdale : rien à ajouter.
    const e = poseParGeoref({ ...g, datumVertical: 'Ellipsoidal height' }, v, {});
    assert.ok('pose' in e);
    assert.equal(e.controle.ondulation, null);
});

test('noms de systèmes', () => {
    assert.equal(epsgDuSysteme('EPSG:2154'), 2154);
    assert.equal(epsgDuSysteme('epsg 3943'), 3943);
    assert.equal(epsgDuSysteme('RGF93 v1 / Lambert-93'), 2154);
    assert.equal(epsgDuSysteme('RGF93 / CC43'), 3943);
    assert.equal(epsgDuSysteme('WGS 84 / UTM zone 32N'), 32632);
    assert.equal(epsgDuSysteme('Local'), null);
});

test('pose lue, inversée', () => {
    const p = lirePose('0.866,-0.5,0,10, 0.5,0.866,0,-4, 0,0,1,2');
    assert.ok(p);
    const q = appliquer(inverser(p), appliquer(p, [3, -7, 1.5]));
    assert.ok(Math.hypot(q[0] - 3, q[1] + 7, q[2] - 1.5) < 1e-9);
    assert.equal(lirePose('1,0,0'), null);
    assert.equal(lirePose('0,0,0,0,0,0,0,0,0,0,0,0'), null, 'dégénérée');
    assert.equal(lirePose([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 'x']), null);
});

// Maison d'essai (8 × 6 m intérieur, murs de 25 cm) posée à 37° et décalée.
const VRAIE = (() => {
    const a = 37 * Math.PI / 180;
    return [Math.cos(a), -Math.sin(a), 0, 12.3, Math.sin(a), Math.cos(a), 0, -4.1, 0, 0, 1, 0.75];
})();

test('trois points : pose retrouvée, troisième point en contrôle', () => {
    const coins = [[0, 0, 0], [8, 0, 0], [8, 6, 2.6]];
    const couples = coins.map(m => ({ maquette: m, visite: appliquer(VRAIE, m) }));
    const r = poseParTroisPoints(couples);
    assert.ok('pose' in r, r.erreur);
    assert.ok(Math.abs(r.rotationDeg - 37) < 1e-9);
    assert.ok(r.controle < 1e-9);
    for (let i = 0; i < 12; i++) assert.ok(Math.abs(r.pose[i] - VRAIE[i]) < 1e-9, `terme ${i}`);

    // Troisième point mal désigné de 12 cm : la pose reste celle des deux premiers, le contrôle le dit.
    const faux = couples.map((c, i) => (i === 2 ? { ...c, visite: [c.visite[0] + 0.12, c.visite[1], c.visite[2]] } : c));
    const f = poseParTroisPoints(faux);
    assert.ok(Math.abs(f.controle - 0.12) < 1e-9);

    assert.match(poseParTroisPoints(couples.slice(0, 2)).erreur, /trois/);
    const proches = [couples[0], { maquette: [0.2, 0, 0], visite: appliquer(VRAIE, [0.2, 0, 0]) }, couples[2]];
    assert.match(poseParTroisPoints(proches).erreur, /trop proches/);
});

// Bruit à graine fixe.
let seed = 7;
const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test('affinage sur les murs : rattrape 0,6° et 6 cm au millimètre', () => {
    // Faces intérieures des quatre murs (repère IFC), normales vers l'intérieur.
    const faces = [
        { point: [0, 3, 0], normale: [1, 0] },
        { point: [8, 3, 0], normale: [-1, 0] },
        { point: [4, 0, 0], normale: [0, 1] },
        { point: [4, 6, 0], normale: [0, -1] }
    ];
    // Centres de splats sur les vraies faces (bruit de 1 cm), plus 30 % de mobilier près des murs.
    const points = [];
    for (let k = 0; k < 1600; k++) {
        const f = faces[k % 4];
        const long = (rand() - 0.5) * (f.normale[0] ? 6 : 8);
        const z = rand() * 2.5;
        const m = [f.point[0] + (f.normale[0] ? 0 : long), f.point[1] + (f.normale[0] ? long : 0), z];
        const bruit = (rand() - 0.5) * 0.02;
        const p = [m[0] + f.normale[0] * bruit, m[1] + f.normale[1] * bruit, m[2]];
        points.push(appliquer(VRAIE, p));
    }
    for (let k = 0; k < 500; k++) {
        const f = faces[k % 4];
        const d = 0.05 + rand() * 0.1;
        const m = [f.point[0] + f.normale[0] * d + (f.normale[0] ? 0 : (rand() - 0.5) * 3), f.point[1] + f.normale[1] * d + (f.normale[0] ? (rand() - 0.5) * 3 : 0), rand()];
        points.push(appliquer(VRAIE, m));
    }
    // Pose de départ fausse de 0,6° et (5 cm, −3,5 cm).
    const d = 0.6 * Math.PI / 180;
    const pivot = appliquer(VRAIE, [4, 3, 0]);
    const depart = [...VRAIE];
    for (const col of [0, 1, 2]) {
        const x = VRAIE[col], y = VRAIE[4 + col];
        depart[col] = Math.cos(d) * x - Math.sin(d) * y;
        depart[4 + col] = Math.sin(d) * x + Math.cos(d) * y;
    }
    const x = VRAIE[3] - pivot[0], y = VRAIE[7] - pivot[1];
    depart[3] = pivot[0] + Math.cos(d) * x - Math.sin(d) * y + 0.05;
    depart[7] = pivot[1] + Math.sin(d) * x + Math.cos(d) * y - 0.035;

    const r = affinerSurMurs(depart, faces, points, pivot);
    assert.ok('pose' in r, r.erreur);
    for (const m of [[0, 0, 0], [8, 6, 0], [8, 0, 2.6]]) {
        const a = appliquer(r.pose, m), b = appliquer(VRAIE, m);
        const e = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        assert.ok(e < 0.003, `coin ${m} : ${(e * 1000).toFixed(1)} mm`);
    }
    assert.ok(Math.abs(r.rotationDeg + 0.6) < 0.05, String(r.rotationDeg));

    // Murs tous parallèles : refusé.
    assert.match(affinerSurMurs(depart, faces.slice(0, 2), points, pivot).erreur, /parallèles/);
});
