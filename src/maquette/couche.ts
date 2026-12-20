import {
    type AppBase,
    BLEND_NORMAL,
    CULLFACE_NONE,
    Entity,
    FUNC_EQUAL,
    FUNC_LESSEQUAL,
    Layer,
    Mesh,
    MeshInstance,
    PRIMITIVE_LINES,
    PRIMITIVE_TRIANGLES,
    SEMANTIC_COLOR,
    SEMANTIC_POSITION,
    ShaderMaterial,
    SORTMODE_MANUAL
} from 'playcanvas';

import type { ModeleMaquette, P3 } from './modele.ts';

// ARTLIGHT (maquette BIM sur la visite, lot A) : la maquette dessinée sur la
// visite. Un calque à part, rendu après les splats sur un tampon de
// profondeur vidé (la maquette passe donc devant le relevé, sans tri avec
// les splats : choix de la spec, S6), en trois passes comme l'affichage de
// mise au point (mesh-debug-overlay.ts) :
//
//   1. profondeur seule des faces visibles (aucune couleur) ;
//   2. couleur des faces, profondeur ÉGALE (une seule épaisseur, même en
//      fantôme) ;
//   3. arêtes vives, profondeur inférieure ou égale (les arêtes cachées par
//      une face restent cachées, même quand la face est invisible).
//
// Les trois passes sont « transparentes » (BLEND_NORMAL) : elles partagent
// ainsi l'action de rendu du calque et un seul vidage de la profondeur.
//
// Les couleurs sont écrites en sRGB dans les sommets ; le shader les
// décode puis les rend par `gammaCorrectOutput`, comme les lignes du moteur :
// même rendu avec ou sans CameraFrame. Le rideau coupe la maquette d'un côté
// d'un plan passant par la caméra (uniforme `uRideau`).

type Affichage = 'aretes' | 'fantome' | 'pleine';

type Couleurs = 'categorie' | 'uniforme' | 'origine' | 'ecart';

type Rgb = [number, number, number];

const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

// Une couleur par catégorie (clés de `@repo/visualisateur-bim`, classes.ts).
// Jamais de bleu nuit : le relevé est sombre, la maquette doit s'en détacher.
const COULEURS_CATEGORIE: Record<string, Rgb> = {
    murs: hex('#F59E0B'),
    mursRideaux: hex('#38BDF8'),
    dalles: hex('#14B8A6'),
    toitures: hex('#EF4444'),
    portes: hex('#3B82F6'),
    fenetres: hex('#38BDF8'),
    escaliers: hex('#F472B6'),
    gardeCorps: hex('#E879F9'),
    poteaux: hex('#FB923C'),
    poutres: hex('#FB923C'),
    ossatures: hex('#FDBA74'),
    revetements: hex('#A3A3A3'),
    fondations: hex('#78716C'),
    mobilier: hex('#C4B5FD'),
    equipements: hex('#A78BFA'),
    terrain: hex('#84CC16'),
    generiques: hex('#D4D4D8'),
    autres: hex('#D4D4D8')
};

const COULEUR_UNIFORME = hex('#84CC16');

// Origine du relevé (règle R4 du moteur : supposé en violet).
const COULEURS_ORIGINE: Record<string, Rgb> = {
    mesure: hex('#22C55E'),
    deduit: hex('#F59E0B'),
    suppose: hex('#A855F7')
};

const COULEUR_SANS_ORIGINE = hex('#71717A');

// Par écart (lot B) : un élément que le contrôle au nuage n'a pas jugé
// (porte, plafond, toiture…) reste sombre, pour que les couleurs des écarts
// se lisent seules.
const COULEUR_SANS_ECART = hex('#3F3F46');

const COULEUR_SELECTION = hex('#FACC15');

// Catégories jamais dessinées (volumes des pièces, vides d'ouverture).
const CATEGORIES_CACHEES = new Set(['espaces', 'ouvertures']);

const couleurCategorie = (cle: string): Rgb => COULEURS_CATEGORIE[cle] ?? COULEURS_CATEGORIE.autres;

// Ombrage plat d'une face, cuit dans sa couleur : une lumière fixe venue du
// haut et du côté, pour lire les volumes sans éclairage.
const LUMIERE: P3 = (() => {
    const v: P3 = [0.35, 0.8, 0.45];
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
})();

const VS_GLSL = /* glsl */ `
    attribute vec3 vertex_position;
    attribute vec4 vertex_color;
    uniform mat4 matrix_model;
    uniform mat4 matrix_viewProjection;
    varying vec4 vColor;
    varying vec3 vPosW;
    void main(void) {
        vec4 posW = matrix_model * vec4(vertex_position, 1.0);
        vPosW = posW.xyz;
        vColor = vertex_color;
        gl_Position = matrix_viewProjection * posW;
    }
`;

const FS_GLSL = /* glsl */ `
    #include "gammaPS"
    uniform vec4 uRideau;
    uniform float uRideauActif;
    varying vec4 vColor;
    varying vec3 vPosW;
    void main(void) {
        if (uRideauActif > 0.5 && dot(uRideau.xyz, vPosW) + uRideau.w > 0.0) discard;
        gl_FragColor = vec4(gammaCorrectOutput(decodeGamma(vColor.rgb)), vColor.a);
    }
`;

const VS_WGSL = /* wgsl */ `
    attribute vertex_position: vec3f;
    attribute vertex_color: vec4f;
    uniform matrix_model: mat4x4f;
    uniform matrix_viewProjection: mat4x4f;
    varying vColor: vec4f;
    varying vPosW: vec3f;
    @vertex fn vertexMain(input: VertexInput) -> VertexOutput {
        var output: VertexOutput;
        let posW = uniform.matrix_model * vec4f(input.vertex_position, 1.0);
        output.vPosW = posW.xyz;
        output.vColor = input.vertex_color;
        output.position = uniform.matrix_viewProjection * posW;
        return output;
    }
`;

const FS_WGSL = /* wgsl */ `
    #include "gammaPS"
    uniform uRideau: vec4f;
    uniform uRideauActif: f32;
    varying vColor: vec4f;
    varying vPosW: vec3f;
    @fragment fn fragmentMain(input: FragmentInput) -> FragmentOutput {
        var output: FragmentOutput;
        if (uniform.uRideauActif > 0.5 && dot(uniform.uRideau.xyz, input.vPosW) + uniform.uRideau.w > 0.0) {
            discard;
        }
        output.color = vec4f(gammaCorrectOutput(decodeGamma3(input.vColor.rgb)), input.vColor.a);
        return output;
    }
`;

const nouveauMateriau = () => {
    const m = new ShaderMaterial({
        uniqueName: 'ArtlightMaquette',
        vertexGLSL: VS_GLSL,
        fragmentGLSL: FS_GLSL,
        vertexWGSL: VS_WGSL,
        fragmentWGSL: FS_WGSL,
        attributes: { vertex_position: SEMANTIC_POSITION, vertex_color: SEMANTIC_COLOR }
    });
    m.cull = CULLFACE_NONE;
    m.blendType = BLEND_NORMAL;
    m.depthTest = true;
    return m;
};

type Reglages = {
    affichage: Affichage;
    couleurs: Couleurs;
    opacite: number;                     // fantôme, 0,1 à 0,9
    categoriesMasquees: Set<string>;
    niveauxMasques: Set<number>;
    selection: number | null;            // rang d'élément
    // Par écart : une couleur sRGB (0 à 255) par rang d'élément, null pour
    // un élément sans face contrôlée. Calculée par l'outil (ecarts.ts).
    couleursEcart: (Rgb | null)[] | null;
};

class CoucheMaquette {
    private app: AppBase;

    private camera: Entity;

    private layer: Layer;

    private entity: Entity;

    private surface: Mesh;

    private lignes: Mesh;

    private materiaux: ShaderMaterial[];

    private modele: ModeleMaquette;

    private couleursSurface: Uint8Array;

    private couleursLignes: Uint8Array;

    private reglages: Reglages = {
        affichage: 'fantome',
        couleurs: 'categorie',
        opacite: 0.35,
        categoriesMasquees: new Set(),
        niveauxMasques: new Set(),
        selection: null,
        couleursEcart: null
    };

    private _enabled = false;

    // Appelé quand ce qui est dessiné change (allumée, catégories, niveaux) :
    // la Coupe retrace alors la section de la maquette.
    quandChange: (() => void) | null = null;

    constructor(app: AppBase, camera: Entity, modele: ModeleMaquette) {
        this.app = app;
        this.camera = camera;
        this.modele = modele;
        const device = app.graphicsDevice;
        const nt = modele.triangles.length / 3;

        // Faces : trois sommets propres par triangle (couleur plate).
        const positions = new Float32Array(nt * 9);
        for (let t = 0; t < nt; t++) {
            for (let j = 0; j < 3; j++) {
                const s = modele.triangles[t * 3 + j] * 3;
                positions[t * 9 + j * 3] = modele.positions[s];
                positions[t * 9 + j * 3 + 1] = modele.positions[s + 1];
                positions[t * 9 + j * 3 + 2] = modele.positions[s + 2];
            }
        }
        this.couleursSurface = new Uint8Array(nt * 12);
        this.surface = new Mesh(device);
        this.surface.setPositions(positions);
        this.surface.setColors32(this.couleursSurface);
        this.surface.setIndices(new Uint32Array(0));
        this.surface.update(PRIMITIVE_TRIANGLES);

        // Arêtes : sommets soudés de la maquette.
        this.couleursLignes = new Uint8Array((modele.positions.length / 3) * 4);
        this.lignes = new Mesh(device);
        this.lignes.setPositions(modele.positions);
        this.lignes.setColors32(this.couleursLignes);
        this.lignes.setIndices(new Uint32Array(0));
        this.lignes.update(PRIMITIVE_LINES);

        this.layer = new Layer({
            name: 'ArtlightMaquette',
            enabled: false,
            clearColorBuffer: false,
            clearDepthBuffer: true,
            opaqueSortMode: SORTMODE_MANUAL,
            transparentSortMode: SORTMODE_MANUAL
        });
        app.scene.layers.push(this.layer);
        camera.camera.layers = [...camera.camera.layers, this.layer.id];

        // Passe 1 : profondeur des faces. Même biais que la passe 2 pour que
        // l'égalité tienne, et les faces un peu en arrière des arêtes.
        const profondeur = nouveauMateriau();
        profondeur.depthWrite = true;
        profondeur.depthBias = 1;
        profondeur.slopeDepthBias = 1;
        profondeur.redWrite = false;
        profondeur.greenWrite = false;
        profondeur.blueWrite = false;
        profondeur.alphaWrite = false;

        // Passe 2 : couleur des faces.
        const faces = nouveauMateriau();
        faces.depthWrite = false;
        faces.depthFunc = FUNC_EQUAL;
        faces.depthBias = 1;
        faces.slopeDepthBias = 1;

        // Passe 3 : arêtes.
        const aretes = nouveauMateriau();
        aretes.depthWrite = false;
        aretes.depthFunc = FUNC_LESSEQUAL;

        this.materiaux = [profondeur, faces, aretes];
        for (const m of this.materiaux) {
            this.rideau(null, m);
            m.update();
        }

        const enfant = (nom: string, mesh: Mesh, materiau: ShaderMaterial, ordre: number) => {
            const instance = new MeshInstance(mesh, materiau);
            instance.drawOrder = ordre;
            instance.cull = false;
            const e = new Entity(nom);
            e.addComponent('render', { meshInstances: [instance], layers: [this.layer.id] });
            return e;
        };

        this.entity = new Entity('ArtlightMaquette');
        this.entity.addChild(enfant('MaquetteProfondeur', this.surface, profondeur, 0));
        this.entity.addChild(enfant('MaquetteFaces', this.surface, faces, 1));
        this.entity.addChild(enfant('MaquetteAretes', this.lignes, aretes, 2));
        this.entity.enabled = false;
        app.root.addChild(this.entity);

        this.reconstruire();
    }

    set enabled(value: boolean) {
        this._enabled = value;
        this.entity.enabled = value;
        // Sans lui, le calque viderait encore la profondeur à chaque image.
        this.layer.enabled = value;
        this.app.renderNextFrame = true;
        this.quandChange?.();
    }

    get enabled() {
        return this._enabled;
    }

    get etat(): Readonly<Reglages> {
        return this.reglages;
    }

    regler(r: Partial<Reglages>) {
        Object.assign(this.reglages, r);
        this.reconstruire();
        if (r.categoriesMasquees || r.niveauxMasques) this.quandChange?.();
    }

    // Triangle dessiné (catégorie et niveau visibles) : le pointage ne vise
    // que ceux-là.
    visible(triangle: number): boolean {
        const m = this.modele;
        const cle = m.cles[m.triangleCategorie[triangle]];
        if (CATEGORIES_CACHEES.has(cle) || this.reglages.categoriesMasquees.has(cle)) return false;
        const niveau = m.meta.elements[m.triangleElement[triangle]]?.niveau;
        return niveau === null || niveau === undefined || !this.reglages.niveauxMasques.has(niveau);
    }

    /**
     * Rideau : la maquette n'est dessinée que du côté négatif du plan
     * (normale et distance, repère du moteur) ; null le retire.
     *
     * @param plan - Normale (3) et distance, ou null.
     * @param seul - Matériau seul à régler (sinon tous).
     */
    rideau(plan: [number, number, number, number] | null, seul?: ShaderMaterial) {
        for (const m of seul ? [seul] : this.materiaux) {
            m.setParameter('uRideau', plan ?? [0, 0, 0, 0]);
            m.setParameter('uRideauActif', plan ? 1 : 0);
        }
        this.app.renderNextFrame = true;
    }

    private couleurElement(element: number, categorie: string): Rgb {
        const { couleurs } = this.reglages;
        if (couleurs === 'uniforme') return COULEUR_UNIFORME;
        if (couleurs === 'ecart') return this.reglages.couleursEcart?.[element] ?? COULEUR_SANS_ECART;
        if (couleurs === 'origine') {
            const o = this.modele.meta.elements[element]?.origine;
            return o ? COULEURS_ORIGINE[o] : COULEUR_SANS_ORIGINE;
        }
        return couleurCategorie(categorie);
    }

    // Couleurs, transparence et triangles visibles, selon les réglages.
    private reconstruire() {
        const m = this.modele;
        const { affichage, opacite, selection } = this.reglages;
        const nt = m.triangles.length / 3;
        const visibles: number[] = [];
        for (let t = 0; t < nt; t++) {
            const cle = m.cles[m.triangleCategorie[t]];
            const el = m.triangleElement[t];
            const choisi = el === selection;
            let rgb = choisi ? COULEUR_SELECTION : this.couleurElement(el, cle);
            let alpha: number;
            if (affichage === 'pleine') alpha = 1;
            else if (affichage === 'fantome') alpha = choisi ? Math.max(0.6, opacite) : opacite;
            else alpha = choisi ? 0.45 : 0;
            const n = Math.abs(m.normales[t * 3] * LUMIERE[0] + m.normales[t * 3 + 1] * LUMIERE[1] + m.normales[t * 3 + 2] * LUMIERE[2]);
            const ombre = 0.62 + 0.38 * n;
            rgb = [rgb[0] * ombre, rgb[1] * ombre, rgb[2] * ombre];
            for (let j = 0; j < 3; j++) {
                const k = t * 12 + j * 4;
                this.couleursSurface[k] = Math.round(rgb[0]);
                this.couleursSurface[k + 1] = Math.round(rgb[1]);
                this.couleursSurface[k + 2] = Math.round(rgb[2]);
                this.couleursSurface[k + 3] = Math.round(alpha * 255);
            }
            if (this.visible(t)) visibles.push(t * 3, t * 3 + 1, t * 3 + 2);
        }
        this.surface.setColors32(this.couleursSurface);
        this.surface.setIndices(new Uint32Array(visibles));
        this.surface.update(PRIMITIVE_TRIANGLES);

        // Arêtes : couleur de la catégorie sur les arêtes seules, foncées sur
        // des faces pleines, jaune pour l'élément choisi.
        const ns = m.positions.length / 3;
        const na = m.aretes.length / 2;
        const indices: number[] = [];
        for (let a = 0; a < na; a++) {
            const s0 = m.aretes[a * 2];
            const s1 = m.aretes[a * 2 + 1];
            const el = m.areteElement[a];
            const cle = m.cles[m.areteCategorie[a]];
            let rgb: Rgb;
            if (el === selection) rgb = COULEUR_SELECTION;
            else if (affichage === 'pleine') rgb = [24, 24, 27];
            else rgb = this.couleurElement(el, cle);
            for (const s of [s0, s1]) {
                if (s >= ns) continue;
                this.couleursLignes[s * 4] = rgb[0];
                this.couleursLignes[s * 4 + 1] = rgb[1];
                this.couleursLignes[s * 4 + 2] = rgb[2];
                this.couleursLignes[s * 4 + 3] = 255;
            }
            const niveau = m.meta.elements[el]?.niveau;
            const cachee = CATEGORIES_CACHEES.has(cle) || this.reglages.categoriesMasquees.has(cle) ||
                (niveau !== null && niveau !== undefined && this.reglages.niveauxMasques.has(niveau));
            if (!cachee) indices.push(s0, s1);
        }
        this.lignes.setColors32(this.couleursLignes);
        this.lignes.setIndices(new Uint32Array(indices));
        this.lignes.update(PRIMITIVE_LINES);
        this.app.renderNextFrame = true;
    }

    destroy() {
        this.entity.destroy();
        for (const m of this.materiaux) m.destroy();
        this.materiaux.length = 0;
        this.app.scene.layers.remove(this.layer);
        this.camera.camera.layers = this.camera.camera.layers.filter(id => id !== this.layer.id);
    }
}

export { CATEGORIES_CACHEES, COULEURS_CATEGORIE, COULEURS_ORIGINE, COULEUR_SANS_ECART, CoucheMaquette, couleurCategorie };
export type { Affichage, Couleurs, Rgb };
