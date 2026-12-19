import {
    Asset,
    Color,
    createGraphicsDevice,
    Entity,
    EventHandler,
    Keyboard,
    Mouse,
    platform,
    TouchDevice,
    type Texture,
    type TextureHandler,
    type AppBase,
    revision as engineRevision,
    version as engineVersion
} from 'playcanvas';

import { App } from './app';
import { MeshCollision, loadVoxelCollision } from './collision';
import type { Collision } from './collision';
import { VIEW_PARAM, applyViewParam } from './content-mode'; // ARTLIGHT (TKT-228)
import { CoordinateSystem } from './coordinates'; // ARTLIGHT (TKT-226)
import { nearlyEquals } from './core/math';
import { observe } from './core/observe';
import { DEFAULT_FOV, loadFov, parseFov, saveFov } from './fov'; // ARTLIGHT (TKT-271)
import { volumeSignedDistance } from './interior'; // ARTLIGHT (TKT-272)
import { initLocalization } from './localization';
import { loadSpeedLevel, saveSpeedLevel } from './move-speed'; // ARTLIGHT (TKT-241)
import { XRAY_INTENSITY_DEFAULT } from './point-xray'; // ARTLIGHT (TKT-288)
import { applyArrivalPose } from './portals';
import { FrameRateWatch, isReducedQuality, loadQualityChoice, saveQualityChoice } from './quality'; // ARTLIGHT (TKT-270, TKT-273)
import { importSettings } from './settings';
import { initReleves } from './tools/releves-init';
import type { Config, Global } from './types';
import { initPoster, initUI } from './ui';
import { Viewer } from './viewer';
import type { InteriorLoad } from './viewer';
import { initXr } from './xr';
import { registerZstdDecoder } from './zstd-decoder'; // ARTLIGHT : amont #361
import { version as appVersion } from '../package.json';

// ARTLIGHT (TKT-278) : collision du drone coupée ou rétablie. Le choix vaut
// pour la session (bascule splats / nuage, portails) ; la visite suivante
// repart avec la collision.
const COLLISION_STORAGE_KEY = 'artlight.collision';

const loadCollisionEnabled = () => {
    try {
        return sessionStorage.getItem(COLLISION_STORAGE_KEY) !== 'off';
    } catch {
        return true;
    }
};

const saveCollisionEnabled = (enabled: boolean) => {
    try {
        sessionStorage.setItem(COLLISION_STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
        // stockage indisponible : le choix vaut jusqu'au rechargement
    }
};

// ARTLIGHT (TKT-287) : contours du nuage de points (EDL), choix gardé d'une
// visite à l'autre. Sans choix, affichés sur ordinateur seulement : sur
// téléphone, au budget de 2 M, ils ajoutent environ 3 % au temps d'image.
const POINT_EDGES_STORAGE_KEY = 'artlight.pointEdges';

const loadPointEdges = (mobile: boolean) => {
    try {
        const value = localStorage.getItem(POINT_EDGES_STORAGE_KEY);
        return value === null ? !mobile : value !== 'off';
    } catch {
        return !mobile;
    }
};

const savePointEdges = (enabled: boolean) => {
    try {
        localStorage.setItem(POINT_EDGES_STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
        // stockage indisponible : le choix vaut jusqu'au rechargement
    }
};

// ARTLIGHT (TKT-288) : intensité de la vision X, gardée d'une visite à
// l'autre (elle dépend surtout de la densité des nuages, proche d'une scène à
// l'autre). La vision X elle-même repart éteinte.
const POINT_XRAY_INTENSITY_STORAGE_KEY = 'artlight.pointXrayIntensity';

const loadPointXrayIntensity = () => {
    try {
        const value = Number(localStorage.getItem(POINT_XRAY_INTENSITY_STORAGE_KEY) ?? NaN);
        return Number.isFinite(value) && value > 0 ? value : XRAY_INTENSITY_DEFAULT;
    } catch {
        return XRAY_INTENSITY_DEFAULT;
    }
};

const savePointXrayIntensity = (intensity: number) => {
    try {
        localStorage.setItem(POINT_XRAY_INTENSITY_STORAGE_KEY, String(intensity));
    } catch {
        // stockage indisponible : le choix vaut jusqu'au rechargement
    }
};

const contentName = (contentUrl: string) => new URL(contentUrl, location.href).pathname.split('/').pop() ?? '';

// ARTLIGHT (TKT-283) : amont #306. Le moteur télécharge lui-même
// lod-meta.json et ignore `asset.file.contents` : le précharger le ferait
// télécharger deux fois (la production interdit le cache, la deuxième
// requête repart sur le réseau). index.html applique la même règle au
// contenu principal.
// Amont #361 : les lecteurs .lcc2 et .spz du moteur téléchargent eux aussi
// leur fichier (le lecteur spz ne lit pas une réponse préchargée).
const isPrefetchable = (contentUrl: string) => {
    const name = contentName(contentUrl).toLowerCase();
    return name !== 'lod-meta.json' && !name.endsWith('.lcc2') && !name.endsWith('.spz');
};
const prefetchContent = (contentUrl: string) => (isPrefetchable(contentUrl) ? fetch(contentUrl) : null);

// ARTLIGHT (TKT-272) : URL et contenu en paramètres, pour charger aussi le
// modèle intérieur d'une scène.
// TKT-284 : sous la racine de la scène, que la saisie à deux mains déplace en AR.
const loadGsplat = async (app: AppBase, parent: Entity, contentUrl: string, contents: Promise<Response> | null, progressCallback: (progress: number) => void) => {
    const filename = contentName(contentUrl);
    const name = filename.toLowerCase();
    const data = name === 'meta.json' ? await (await contents).json() : undefined;
    // Amont #361 : le lecteur spz ne lit `contents` qu'en ArrayBuffer.
    const c = (name.endsWith('.spz') && contents ?
        await (await contents).arrayBuffer() :
        contents) as unknown as ArrayBuffer;
    const asset = new Asset(filename, 'gsplat', { url: contentUrl, filename, contents: c }, data);

    return new Promise<Entity>((resolve, reject) => {
        asset.on('load', () => {
            const entity = new Entity('gsplat');
            // Amont #361 : une scène .lcc2 est rangée Z en haut, un .spz Y en
            // haut, les autres formats -Y en haut.
            if (name.endsWith('.lcc2')) {
                entity.setLocalEulerAngles(270, 0, 0);
            } else if (!name.endsWith('.spz')) {
                entity.setLocalEulerAngles(0, 0, 180);
            }
            entity.addComponent('gsplat', {
                unified: true,
                asset
            });
            parent.addChild(entity);
            resolve(entity);
        });

        let watermark = 0;
        asset.on('progress', (received, length) => {
            const progress = Math.min(1, received / length) * 100;
            if (progress > watermark) {
                watermark = progress;
                progressCallback(Math.trunc(watermark));
            }
        });

        asset.on('error', (err) => {
            console.log(err);
            reject(err);
        });

        app.assets.add(asset);
        app.assets.load(asset);
    });
};

const loadCollision = (app: AppBase, url: string): Promise<Collision | null> => {
    const ext = new URL(url, location.href).pathname.split('.').pop()?.toLowerCase();
    if (ext === 'glb') {
        return MeshCollision.fromGlb(app, url).catch((err: Error): null => {
            console.warn('Failed to load mesh collision:', err);
            return null;
        });
    }
    return loadVoxelCollision(url).catch((err: Error): null => {
        console.warn('Failed to load voxel data:', err);
        return null;
    });
};

const loadSkybox = (app: AppBase, url: string) => {
    return new Promise<Asset>((resolve, reject) => {
        const asset = new Asset('skybox', 'texture', {
            url
        }, {
            type: 'rgbp',
            mipmaps: false,
            addressu: 'repeat',
            addressv: 'clamp'
        });

        asset.on('load', () => {
            resolve(asset);
        });

        asset.on('error', (err) => {
            console.log(err);
            reject(err);
        });

        app.assets.add(asset);
        app.assets.load(asset);
    });
};

const createApp = async (canvas: HTMLCanvasElement, config: Config) => {
    const useWebGPU = config.renderer === 'webgpu';

    // Create the graphics device. The engine auto-appends WebGL2/null fallbacks
    // when WebGPU isn't supported. Request xrCompatible so the device — WebGPU
    // (via XRGPUBinding) or the WebGL fallback — is usable for AR/VR.
    const device = await createGraphicsDevice(canvas, {
        deviceTypes: useWebGPU ? ['webgpu'] : [],
        antialias: false,
        depth: true,
        stencil: false,
        xrCompatible: true,
        powerPreference: 'high-performance'
    });

    console.log(`Renderer: ${device.deviceType}`);

    // The engine may have fallen back from WebGPU to WebGL2; downstream code
    // (voxel overlay, XR, gsplat renderer selection) needs the *actual* renderer.
    const renderer: 'webgl' | 'webgpu' = device.deviceType === 'webgpu' ? 'webgpu' : 'webgl';

    // Set maxPixelRatio so the XR framebuffer scale factor is computed correctly.
    // Regular rendering bypasses maxPixelRatio via the custom initCanvas sizing.
    device.maxPixelRatio = window.devicePixelRatio;

    // Create the application
    const app = new App(canvas, {
        graphicsDevice: device,
        mouse: new Mouse(canvas),
        touch: new TouchDevice(canvas),
        keyboard: new Keyboard(window)
    });

    // Amont #361 : décodeur ZSTD des .spz de version 4, chargé à la demande.
    registerZstdDecoder();

    // enable anonymous CORS for image loading in safari (must be set before any
    // texture asset starts loading, otherwise the <img> is fetched without the
    // crossorigin attribute and WebGL rejects it with SecurityError)
    (app.loader.getHandler('texture') as TextureHandler).imgParser.crossOrigin = 'anonymous';

    // Create entity hierarchy
    const cameraRoot = new Entity('camera root');
    app.root.addChild(cameraRoot);

    const camera = new Entity('camera');
    cameraRoot.addChild(camera);

    // ARTLIGHT (TKT-284) : racine commune des modèles (extérieur et intérieur
    // de la bascule). En AR, la saisie à deux mains la déplace, la tourne et
    // la réduit ; hors session AR, elle reste à l'origine.
    const sceneRoot = new Entity('scene');
    app.root.addChild(sceneRoot);

    const light = new Entity('light');
    light.setEulerAngles(35, 45, 0);
    light.addComponent('light', {
        color: new Color(1.0, 0.98, 0.957),
        intensity: 1
    });
    app.root.addChild(light);

    app.scene.ambientLight.set(0.51, 0.55, 0.65);

    return { app, camera, sceneRoot, renderer };
};

// measure the canvas's css size. a hidden canvas (e.g. inside a display:none
// iframe) measures 0×0 — resizeCanvas skips those, keeping the current backing
// size until the resize observer reports a real layout
const measureCanvas = (canvas: HTMLCanvasElement) => ({
    width: canvas.clientWidth,
    height: canvas.clientHeight
});

// size the canvas backbuffer from a css size: scaled by the pixel ratio (capped to
// limit resolution on high-DPI devices), then by `scale` (quality and motion). a zero
// css size (hidden canvas) is skipped — the canvas keeps its previous size, as a
// zero-sized swap chain is invalid in webgpu.
// ARTLIGHT (TKT-283) : amont #294, avec notre échelle de mouvement et notre
// plafond mobile (720 au lieu de 1080).
const resizeCanvas = (
    canvas: HTMLCanvasElement,
    cssSize: { width: number; height: number },
    scale: number
) => {
    if (!cssSize.width || !cssSize.height) return;

    // maximum pixel dimension we will allow along the shortest screen dimension based on platform
    const maxPixelDim = platform.mobile ? 720 : 2160;
    const pixelRatio = Math.min(maxPixelDim / Math.min(screen.width, screen.height), window.devicePixelRatio);

    const width = Math.ceil(cssSize.width * pixelRatio * scale);
    const height = Math.ceil(cssSize.height * pixelRatio * scale);
    if (width !== canvas.width || height !== canvas.height) {
        canvas.width = width;
        canvas.height = height;
    }
};

// initialize canvas size and resizing
const initCanvas = (global: Global) => {
    const { app, events, state } = global;
    const { canvas } = app.graphicsDevice;

    // the canvas css size, kept current by the resize observer. measured directly at
    // startup so the first frames are sized before the observer's first delivery.
    const cssSize = measureCanvas(canvas);

    // Adaptive resolution: reduce during camera movement, restore when idle
    const MOVE_SCALE = platform.mobile ? 0.55 : 0.75;
    const IDLE_FRAMES = 10;  // frames of no movement before restoring full resolution
    let motionScale = 1.0;
    let idleFrameCount = IDLE_FRAMES;
    let isMoving = false;
    const prevWorldData = new Float32Array(16);

    const apply = () => {
        if (app.xr?.active) return;

        // ARTLIGHT: `* motionScale` = résolution adaptative pendant les
        // déplacements de caméra. `hqMode` est devenu `performanceMode` en
        // amont, avec le sens inversé.
        resizeCanvas(canvas, cssSize, (state.performanceMode ? 0.5 : 1.0) * motionScale);
    };

    const resizeObserver = new ResizeObserver((entries: ResizeObserverEntry[]) => {
        const e = entries[0]?.contentBoxSize?.[0];
        // ignore hidden deliveries (0×0), keeping the last real size
        if (e && e.inlineSize && e.blockSize) {
            cssSize.width = e.inlineSize;
            cssSize.height = e.blockSize;
            app.renderNextFrame = true;
        }
    });
    resizeObserver.observe(canvas);

    events.on('performanceMode:changed', () => {
        app.renderNextFrame = true;
    });

    // Track camera movement to adapt resolution by comparing world matrices directly.
    // This must be registered BEFORE apply so that motionScale is updated before the canvas is resized.
    app.on('framerender', () => {
        // ARTLIGHT: `state.readyToRender` a disparu en amont ; `state.loaded`
        // (« true once first frame is rendered ») porte désormais le même signal.
        if (!state.loaded) return;

        const world = global.camera.getWorldTransform();
        const worldData = world.data as Float32Array;

        // Check if camera has actually moved by comparing matrices
        let cameraMoved = false;
        for (let i = 0; i < 16; i++) {
            if (Math.abs(worldData[i] - prevWorldData[i]) > 1e-6) {
                cameraMoved = true;
                break;
            }
        }
        prevWorldData.set(worldData);

        if (cameraMoved && !isMoving) {
            // Camera just started moving
            isMoving = true;
            motionScale = MOVE_SCALE;
            idleFrameCount = 0;
        } else if (cameraMoved) {
            // Still moving
            idleFrameCount = 0;
        } else if (isMoving) {
            // Camera stopped — count idle frames
            idleFrameCount++;
            if (idleFrameCount >= IDLE_FRAMES) {
                isMoving = false;
                motionScale = 1.0;
                app.renderNextFrame = true;
            }
        }
    });

    // Resize canvas before render() so the swap chain texture is acquired at the correct size.
    // Registered AFTER motion tracking so motionScale is already up-to-date.
    app.on('framerender', apply);

    // Disable the engine's built-in canvas resize — we handle it via ResizeObserver
    // @ts-ignore
    app._allowResize = false;
    apply();
};

const main = async (canvas: HTMLCanvasElement, settingsJson: any, config: Config) => {
    // ARTLIGHT (TKT-270) : l'ancien interrupteur « Mode performance » est
    // remplacé par le choix de qualité Auto / Standard / Haute.
    const qualityChoice = loadQualityChoice(platform.mobile, config.quality);
    const performanceMode = isReducedQuality(qualityChoice, 0, platform.mobile);

    // size the canvas backbuffer before the graphics device is created, so the swap
    // chain and any backbuffer-sized resources start at the correct resolution instead
    // of being recreated on the first frame's resize. a hidden embed keeps the default
    // canvas size here; the resize observer sizes it on reveal
    resizeCanvas(canvas, measureCanvas(canvas), performanceMode ? 0.5 : 1.0);

    const { app, camera, sceneRoot, renderer } = await createApp(canvas, config);

    // create events
    const events = new EventHandler();

    const sceneUrl = config.splatsUrl ?? config.contentUrl;
    const sceneKey = sceneUrl ? new URL(sceneUrl, location.href).href : undefined;

    // ARTLIGHT: quand on arrive par un portail, sa pose d'arrivée remplace la
    // caméra initiale de la scène. Appliqué ici, sur les réglages déjà migrés,
    // pour que le CameraManager la lise sans savoir que les portails existent.
    const projectContext = (window as any).sse?.project;
    const settings = importSettings(settingsJson);

    // ARTLIGHT (TKT-271) : le champ de vision par défaut est celui de la
    // scène, lu avant qu'un portail ou la bascule n'impose le leur.
    config.defaultFov = parseFov(settings.cameras[0]?.initial?.fov) ?? DEFAULT_FOV;

    if (projectContext) {
        applyArrivalPose(settings, projectContext, new URL(location.href).searchParams.get('arrive'));
    }

    // ARTLIGHT (TKT-228): après une bascule splats / nuage, la caméra reprend
    // la pose transmise dans l'URL (l'intro est coupée dans index.html).
    applyViewParam(settings, new URL(location.href).searchParams.get(VIEW_PARAM));

    const state = observe(events, {
        loaded: false,
        performanceMode,
        qualityChoice,
        qualityStep: 0,
        progress: 0,
        inputMode: platform.mobile ? 'touch' : 'desktop',
        cameraMode: 'orbit',
        hasAnimation: false,
        animationDuration: 0,
        animationTime: 0,
        animationPaused: true,
        hasAR: false,
        hasVR: false,
        xrMode: null,
        hasCollision: false,
        hasCollisionOverlay: false,
        walkAllowed: false,
        collisionOverlayEnabled: false,
        // ARTLIGHT
        collisionEnabled: loadCollisionEnabled(),
        collisionLocked: config.collisionLock === true,
        hasPointEdges: false,
        pointEdges: loadPointEdges(platform.mobile),
        hasPointXray: false,
        pointXray: false,
        pointXrayIntensity: loadPointXrayIntensity(),
        measureMode: false,
        areaMeasureMode: false,
        flatnessMeasureMode: false,
        volumeMeasureMode: false,
        pointMode: false,
        sectionMode: false,
        relevesMode: false,
        maquetteMode: false,
        insideBuilding: false,
        speedLevel: loadSpeedLevel(sceneKey, config.speed),
        fov: loadFov(sceneKey, parseFov(settings.cameras[0]?.initial?.fov) ?? config.defaultFov),
        isFullscreen: false,
        controlsHidden: false,
        showAnnotations: localStorage.getItem('showAnnotations') !== 'false',
        gamingControls: localStorage.getItem('gamingControls') === 'true'
    });

    // ARTLIGHT (TKT-241) : le niveau choisi reste celui de la scène pour la
    // session (même clé que le zéro, pour que le nuage de points la partage).
    events.on('speedLevel:changed', (level: number) => saveSpeedLevel(sceneKey, level));

    // ARTLIGHT (TKT-271) : de même pour le champ de vision.
    events.on('fov:changed', (fov: number) => saveFov(sceneKey, fov, config.defaultFov));

    // ARTLIGHT (TKT-278) : collision coupée ou rétablie pour la session.
    events.on('collisionEnabled:changed', (enabled: boolean) => saveCollisionEnabled(enabled));

    // ARTLIGHT (TKT-287) : contours du nuage de points.
    events.on('pointEdges:changed', (enabled: boolean) => savePointEdges(enabled));

    // ARTLIGHT (TKT-288) : intensité de la vision X.
    events.on('pointXrayIntensity:changed', (intensity: number) => savePointXrayIntensity(intensity));

    // ARTLIGHT (TKT-270) : qualité d'affichage. Choisir Auto redonne sa chance
    // à la haute qualité ; en Auto sur ordinateur, des saccades pendant les
    // déplacements font descendre d'un palier (TKT-273), jusqu'à Standard,
    // pour le reste de la visite.
    const updateQuality = () => {
        state.performanceMode = isReducedQuality(state.qualityChoice, state.qualityStep, platform.mobile);
    };
    events.on('qualityChoice:changed', (choice) => {
        saveQualityChoice(choice);
        state.qualityStep = 0;
        updateQuality();
    });
    events.on('qualityStep:changed', updateQuality);

    // Après chaque changement de palier, la mesure attend que les niveaux de
    // détail se chargent.
    const frameRateWatch = new FrameRateWatch();
    events.on('qualityStep:changed', () => frameRateWatch.reset());
    app.on('prerender', () => frameRateWatch.markRendered());
    app.systems.gsplat.on('frame:ready', (camera: unknown, layer: unknown, ready: boolean, loading: number) => {
        frameRateWatch.loading = loading > 0;
    });
    // ARTLIGHT (TKT-282) : avec le rendu stochastique, les images rendues
    // caméra immobile (affinage après un arrêt) ne comptent pas.
    const prevCameraWorld = new Float32Array(16);
    const prevCameraProj = new Float32Array(16);
    const cameraStill = () => {
        const world = camera.getWorldTransform().data;
        const proj = camera.camera?.projectionMatrix.data;
        const still = nearlyEquals(world, prevCameraWorld) && (!proj || nearlyEquals(proj, prevCameraProj));
        prevCameraWorld.set(world);
        if (proj) prevCameraProj.set(proj);
        return still;
    };
    app.on('framerender', () => {
        if (!state.loaded || state.performanceMode || state.qualityChoice !== 'auto' || app.xr?.active) {
            frameRateWatch.reset();
        } else if (config.stochastic && renderer === 'webgpu' && cameraStill()) {
            frameRateWatch.still(performance.now());
        } else if (frameRateWatch.feed(performance.now())) {
            state.qualityStep++;
        }
    });

    const global: Global = {
        app,
        settings,
        config,
        state,
        events,
        camera,
        renderer,
        // ARTLIGHT (TKT-226) : le zéro est mémorisé par scène, clé = URL du contenu.
        // TKT-228 : l'URL des splats, pour que le nuage de points partage le zéro.
        coords: new CoordinateSystem(settings.coordinates, events, sceneKey)
    };

    initCanvas(global);

    // start the application
    app.start();

    // Initialize the load-time poster
    if (config.poster) {
        initPoster(events);
    }

    camera.addComponent('camera');

    // Initialize XR support (any backend; when the current device can't host a
    // session the UI can offer a reload into WebGL instead)
    initXr(global, sceneRoot);

    // Initialize user interface
    initLocalization(config.lang);
    initUI(global);
    initReleves(global, sceneKey); // ARTLIGHT (outils v2, lot C) : carnet de relevés

    // Load model
    const gsplatLoad = loadGsplat(
        app,
        sceneRoot,
        config.contentUrl,
        config.contents,
        (progress: number) => {
            state.progress = progress;
        }
    );

    // Load skybox (continue without if it fails — e.g. CORS, 404)
    const skyboxLoad = config.skyboxUrl &&
        loadSkybox(app, config.skyboxUrl).then((asset) => {
            app.scene.envAtlas = asset.resource as Texture;
        }).catch((err: Error) => {
            console.warn('Failed to load skybox:', err);
        });

    // Load collision data (type determined by file extension)
    // ARTLIGHT (TKT-283) : la collision ne sert pas au premier affichage, qui
    // ne l'attend plus (amont #306). Elle n'est demandée qu'après lui : lancée
    // en même temps, elle prenait la moitié du débit aux fichiers du niveau
    // grossier (Saint-Germain : 19 Mo de collisions contre 12 Mo de splats).
    const afterFirstFrame = new Promise<void>((resolve) => {
        events.once('firstFrame', () => resolve());
    });
    const deferredCollision = (url: string) => afterFirstFrame.then(() => loadCollision(app, url));
    const collisionLoad = config.collisionUrl ? deferredCollision(config.collisionUrl) : undefined;

    // ARTLIGHT (TKT-272) : modèle intérieur et sa collision, montrés à la
    // place des précédents quand la caméra entre dans le volume du bâtiment.
    // Le modèle intérieur n'est demandé qu'après le premier affichage, sauf
    // si la vue de départ est déjà dans le bâtiment : il faut alors l'attendre
    // pour ne pas montrer d'abord l'intérieur du modèle extérieur.
    let interiorLoad: InteriorLoad | undefined;
    if (config.interiorVolume && (config.interiorUrl || config.interiorCollisionUrl)) {
        const { interiorUrl } = config;
        const loadInterior = (): Promise<Entity | null> => (interiorUrl ?
            loadGsplat(app, sceneRoot, interiorUrl, prefetchContent(interiorUrl), () => {}).catch((err: Error): null => {
                console.warn('Modèle intérieur indisponible :', err);
                return null;
            }) :
            Promise.resolve(null));
        const start = settings.cameras[0]?.initial?.position;
        const startInside = !!start && volumeSignedDistance(config.interiorVolume, start[0], start[1], start[2]) < 0;
        interiorLoad = {
            volume: config.interiorVolume,
            gsplat: startInside ? loadInterior() : null,
            loadGsplat: startInside || !interiorUrl ? null : loadInterior,
            collision: config.interiorCollisionUrl ? deferredCollision(config.interiorCollisionUrl) : undefined
        };
    }

    // Load and play sound
    if (global.settings.soundUrl) {
        const sound = new Audio(global.settings.soundUrl);
        sound.crossOrigin = 'anonymous';
        document.body.addEventListener('click', () => {
            if (sound) {
                sound.play();
            }
        }, {
            capture: true,
            once: true
        });
    }

    // Create the viewer
    return new Viewer(global, gsplatLoad, skyboxLoad, collisionLoad, interiorLoad);
};

console.log(`SuperSplat Viewer v${appVersion} | Engine v${engineVersion} (${engineRevision})`);

export { main };
