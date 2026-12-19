// ARTLIGHT (outils v2, lot A) : l'unité de longueur choisie par le visiteur
// (Réglages > Unité des longueurs), gardée dans le navigateur, et les
// fonctions d'écriture des outils qui la lisent avec la langue de l'écran.
// Mètres au centimètre par défaut (décision D6).

import { getLocale } from '../localization';
import {
    DEFAULT_LENGTH_UNIT, formatArea, formatControl, formatLength, formatSlope,
    formatVolume, formatAngle, formatCount, formatNumber, isLengthUnit
} from './units';
import type { LengthUnit } from './units';

const STORAGE_KEY = 'artlight.units.length';

const listeners = new Set<(unit: LengthUnit) => void>();

const readStored = (): LengthUnit => {
    try {
        const value = localStorage.getItem(STORAGE_KEY);
        return isLengthUnit(value) ? value : DEFAULT_LENGTH_UNIT;
    } catch {
        return DEFAULT_LENGTH_UNIT;
    }
};

let current: LengthUnit = readStored();

const getLengthUnit = (): LengthUnit => current;

const setLengthUnit = (unit: LengthUnit) => {
    if (!isLengthUnit(unit) || unit === current) return;
    current = unit;
    try {
        localStorage.setItem(STORAGE_KEY, unit);
    } catch {
        // navigation privée : le choix vaut pour la visite
    }
    listeners.forEach(listener => listener(unit));
};

const onLengthUnitChange = (listener: (unit: LengthUnit) => void): () => void => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

// Les mêmes fonctions que units.ts, liées à l'unité et à la langue de l'écran.
const len = (meters: number) => formatLength(meters, current, getLocale());
const ctl = (meters: number) => formatControl(meters, getLocale());
const area = (squareMeters: number) => formatArea(squareMeters, getLocale());
const vol = (cubicMeters: number) => formatVolume(cubicMeters, getLocale());
const slope = (ratio: number) => formatSlope(ratio, getLocale());
const angle = (degrees: number) => formatAngle(degrees, getLocale());
const count = (value: number) => formatCount(value, getLocale());
const num = (value: number, decimals: number) => formatNumber(value, decimals, getLocale());

// Longueur signée (dénivelé, écart par axe) : « + », « − » typographique,
// et zéro sans signe sous le demi-centimètre.
const signedLen = (m: number) => (Math.abs(m) < 0.005 ? len(0) : `${m > 0 ? '+' : '−'}${len(Math.abs(m))}`);

export { signedLen, getLengthUnit, setLengthUnit, onLengthUnitChange, len, ctl, area, vol, slope, angle, count, num };
