// Calculs de la mesure (lot B) : longueur d'un tracé enchaîné, angle entre
// deux surfaces, « d'équerre » (docs/outils-v2.md, §3.4).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isSquare, isWallNormal, polylineLength, surfaceAngle } from '../src/tools/measure-math.ts';

const up = [0, 1, 0];

test('longueur d\'un tracé enchaîné', () => {
    assert.equal(polylineLength([]), 0);
    assert.equal(polylineLength([[0, 0, 0]]), 0);
    assert.ok(Math.abs(polylineLength([[0, 0, 0], [3, 0, 0], [3, 0, 4]]) - 7) < 1e-12);
});

test('un mur se reconnaît à sa normale horizontale', () => {
    assert.equal(isWallNormal([1, 0, 0], up), true);
    assert.equal(isWallNormal([0, 1, 0], up), false);
    assert.equal(isWallNormal([0.6, 0.8, 0], up), false);
});

test('deux murs perpendiculaires font 90° et sont d\'équerre', () => {
    const a = surfaceAngle([1, 0, 0], [0, 0, -1], up);
    assert.ok(Math.abs(a - 90) < 1e-9);
    assert.equal(isSquare(a), true);
});

test('un mur penché de quelques degrés est lu à plat', () => {
    const t = 3 * Math.PI / 180;
    const a = surfaceAngle([Math.cos(t), Math.sin(t), 0], [0, 0, -1], up);
    assert.ok(Math.abs(a - 90) < 1e-9);
});

test('un angle de 92° n\'est pas d\'équerre', () => {
    const t = 92 * Math.PI / 180;
    const a = surfaceAngle([1, 0, 0], [Math.cos(Math.PI - t), 0, Math.sin(Math.PI - t)], up);
    assert.ok(Math.abs(a - 92) < 1e-6 || Math.abs(a - 88) < 1e-6);
    assert.equal(isSquare(a), false);
    assert.equal(isSquare(90.4), true);
    assert.equal(isSquare(90.6), false);
});
