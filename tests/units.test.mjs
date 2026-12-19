// Bancs de l'écriture des nombres des outils (src/tools/units.ts).
// Lancés par `npm test` (node --test, types retirés à la volée).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    formatLength, formatControl, formatArea, formatVolume, formatSlope,
    formatAngle, formatNumber, isLengthUnit, segmentParts
} from '../src/tools/units.ts';

const NB = '\u00a0';
const FINE = '\u202f';

test('longueur en mètres au centimètre par défaut', () => {
    assert.equal(formatLength(2.6, 'm', 'fr'), `2,60${NB}m`);
    assert.equal(formatLength(0.04, 'm', 'fr'), `0,04${NB}m`);
    assert.equal(formatLength(2.6, 'm', 'en'), `2.60${NB}m`);
});

test('pas de bascule automatique d’unité', () => {
    assert.equal(formatLength(0.004, 'm', 'fr'), `0,00${NB}m`);
    assert.equal(formatLength(1234.5, 'm', 'fr'), `1${FINE}234,50${NB}m`);
});

test('centimètres et millimètres', () => {
    assert.equal(formatLength(2.6, 'cm', 'fr'), `260${NB}cm`);
    assert.equal(formatLength(2.6, 'mm', 'fr'), `2${FINE}600${NB}mm`);
    assert.equal(formatLength(2.6, 'mm', 'en'), `2,600${NB}mm`);
});

test('valeur de contrôle toujours en mm au dixième', () => {
    assert.equal(formatControl(0.0032, 'fr'), `3,2${NB}mm`);
    assert.equal(formatControl(-0.0005, 'fr'), `-0,5${NB}mm`);
});

test('surface, volume, pente, angle', () => {
    assert.equal(formatArea(15.6, 'fr'), `15,60${NB}m²`);
    assert.equal(formatVolume(2.154, 'fr'), `2,15${NB}m³`);
    assert.equal(formatVolume(0.1234, 'fr'), `0,123${NB}m³`);
    assert.equal(formatSlope(0.015, 'fr'), `1,5${NB}%`);
    assert.equal(formatAngle(89.96, 'fr'), '90,0°');
});

test('zéro sans signe', () => {
    assert.equal(formatNumber(-0.001, 2, 'fr'), '0,00');
    assert.equal(formatNumber(Number.NaN, 2, 'fr'), '–');
});

test('unités reconnues', () => {
    assert.ok(isLengthUnit('cm'));
    assert.ok(!isLengthUnit('km'));
    assert.ok(!isLengthUnit(undefined));
});

test('segment : à plat, dénivelé, pente', () => {
    const p = segmentParts([0, 0, 0], [3, 4, 0]);
    assert.equal(p.length, 5);
    assert.equal(p.rise, 4);
    assert.equal(p.horizontal, 3);
    assert.ok(Math.abs(p.slope - 4 / 3) < 1e-12);
    const v = segmentParts([0, 0, 0], [0, 2.6, 0]);
    assert.equal(v.slope, null);
    assert.equal(v.angle, 90);
});
