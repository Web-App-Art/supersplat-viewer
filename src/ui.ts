import { EventHandler, platform } from 'playcanvas';

import { version as appVersion } from '../package.json';
import { DEFAULT_FOV, FOV_MAX, FOV_MIN } from './fov'; // ARTLIGHT (TKT-271)
import { localize } from './localization';
import { SPEED_LEVELS } from './move-speed';
import { XRAY_INTENSITY_DEFAULT, XRAY_INTENSITY_MAX, XRAY_INTENSITY_MIN } from './point-xray'; // ARTLIGHT (TKT-288)
import { AUTO_STANDARD_STEP, effectiveQuality } from './quality'; // ARTLIGHT (TKT-273)
import type { Annotation } from './settings';
import { translator } from './tool-panel';
import { isToolActive } from './tool-utils';
import { aimSettings, onAimSettingsChange, setLoupe, setSnapping } from './tools/aim';
import { initToolContext, TOOL_MODES } from './tools/context';
import type { ToolMode } from './tools/context';
import { getLengthUnit, onLengthUnitChange, setLengthUnit } from './tools/unit-setting';
import { LENGTH_UNITS } from './tools/units';
import type { LengthUnit } from './tools/units';
import { Tooltip } from './tooltip';
import { Global } from './types';

// Initialize the touch joystick for fly mode camera control
const initJoystick = (
    dom: Record<string, HTMLElement>,
    events: EventHandler,
    state: { cameraMode: string; inputMode: string; gamingControls: boolean }
) => {
    // Joystick dimensions (matches SCSS: base height=100, stick size=40)
    const joystickHeight = 100;
    const stickSize = 40;
    const stickCenterY = (joystickHeight - stickSize) / 2; // 30px - top position when centered
    const stickCenterX = (joystickHeight - stickSize) / 2; // 30px - left position when centered (for 2D mode)
    const maxStickTravel = stickCenterY; // can travel 30px up or down from center

    // Fixed joystick position (bottom-left corner with safe area)
    // ARTLIGHT (outils v2, lot E) : téléphone en paysage, les outils forment
    // un rail à gauche ; le joystick se pose à sa droite, sans le couvrir.
    const joystickFixedX = () => (window.innerHeight < 500 && window.innerWidth >= 720 ? 124 : 70);
    const joystickFixedY = () => window.innerHeight - 140;

    // Joystick touch state
    let joystickPointerId: number | null = null;
    let joystickValueX = 0; // -1 to 1, negative = left, positive = right
    let joystickValueY = 0; // -1 to 1, negative = forward, positive = backward

    // Joystick mode: '1d' for vertical only, '2d' for full directional
    let joystickMode: '1d' | '2d' = '2d';

    // Double-tap detection for mode toggle
    let lastTapTime = 0;

    // Update joystick visibility based on camera mode and input mode
    // ARTLIGHT: comme avant la fusion 1.28, le joystick s'affiche dès qu'on
    // est en drone sur tactile, sans exiger l'option « contrôles de jeu ».
    const updateJoystickVisibility = () => {
        if ((state.cameraMode === 'fly' || state.cameraMode === 'walk') && state.inputMode === 'touch') {
            dom.joystickBase.classList.remove('hidden');
            dom.joystickBase.classList.toggle('mode-2d', joystickMode === '2d');
            dom.joystickBase.style.left = `${joystickFixedX()}px`;
            dom.joystickBase.style.top = `${joystickFixedY()}px`;
            // Center the stick
            dom.joystick.style.top = `${stickCenterY}px`;
            if (joystickMode === '2d') {
                dom.joystick.style.left = `${stickCenterX}px`;
            } else {
                dom.joystick.style.left = '8px'; // Reset to 1D centered position
            }
        } else {
            dom.joystickBase.classList.add('hidden');
        }
    };

    events.on('cameraMode:changed', updateJoystickVisibility);
    events.on('inputMode:changed', updateJoystickVisibility);
    events.on('gamingControls:changed', updateJoystickVisibility);
    window.addEventListener('resize', updateJoystickVisibility);

    // Handle joystick touch input directly on the joystick element
    const updateJoystickStick = (clientX: number, clientY: number) => {
        const baseY = joystickFixedY();
        // Calculate Y offset from joystick center (positive = down/backward)
        const offsetY = clientY - baseY;
        // Clamp to max travel and normalize to -1 to 1
        const clampedOffsetY = Math.max(-maxStickTravel, Math.min(maxStickTravel, offsetY));
        joystickValueY = clampedOffsetY / maxStickTravel;

        // Update stick visual Y position
        dom.joystick.style.top = `${stickCenterY + clampedOffsetY}px`;

        // Handle X axis in 2D mode
        if (joystickMode === '2d') {
            const baseX = joystickFixedX();
            const offsetX = clientX - baseX;
            const clampedOffsetX = Math.max(-maxStickTravel, Math.min(maxStickTravel, offsetX));
            joystickValueX = clampedOffsetX / maxStickTravel;

            // Update stick visual X position
            dom.joystick.style.left = `${stickCenterX + clampedOffsetX}px`;
        } else {
            joystickValueX = 0;
        }

        // Fire input event for the input controller
        events.fire('joystickInput', { x: joystickValueX, y: joystickValueY });
    };

    dom.joystickBase.addEventListener('pointerdown', (event: PointerEvent) => {
        // Double-tap detection for mode toggle
        const now = Date.now();
        if (now - lastTapTime < 300) {
            joystickMode = joystickMode === '1d' ? '2d' : '1d';
            updateJoystickVisibility();
            lastTapTime = 0;
        } else {
            lastTapTime = now;
        }

        if (joystickPointerId !== null) return; // Already tracking a touch

        joystickPointerId = event.pointerId;
        dom.joystickBase.setPointerCapture(event.pointerId);

        updateJoystickStick(event.clientX, event.clientY);
        event.preventDefault();
        event.stopPropagation();
    });

    dom.joystickBase.addEventListener('pointermove', (event: PointerEvent) => {
        if (event.pointerId !== joystickPointerId) return;

        updateJoystickStick(event.clientX, event.clientY);
        event.preventDefault();
    });

    const endJoystickTouch = (event: PointerEvent) => {
        if (event.pointerId !== joystickPointerId) return;

        joystickPointerId = null;
        joystickValueX = 0;
        joystickValueY = 0;

        // Reset stick to center
        dom.joystick.style.top = `${stickCenterY}px`;
        if (joystickMode === '2d') {
            dom.joystick.style.left = `${stickCenterX}px`;
        }

        // Fire input event with zero values
        events.fire('joystickInput', { x: 0, y: 0 });

        dom.joystickBase.releasePointerCapture(event.pointerId);
    };

    dom.joystickBase.addEventListener('pointerup', endJoystickTouch);
    dom.joystickBase.addEventListener('pointercancel', endJoystickTouch);
};

// Initialize the annotation navigator for stepping between annotations
const initAnnotationNav = (
    dom: Record<string, HTMLElement>,
    events: EventHandler,
    state: { loaded: boolean; inputMode: string; controlsHidden: boolean; showAnnotations: boolean },
    annotations: Annotation[]
) => {
    // Only show navigator when there are at least 2 annotations
    if (annotations.length < 2) return;

    let currentIndex = 0;

    const updateDisplay = () => {
        dom.annotationNavTitle.textContent = annotations[currentIndex].title || '';
    };

    const updateMode = () => {
        if (!state.loaded) return;
        if (!state.showAnnotations) {
            dom.annotationNav.classList.add('hidden');
            return;
        }
        dom.annotationNav.classList.remove('desktop', 'touch', 'hidden');
        dom.annotationNav.classList.add(state.inputMode);
    };

    const updateFade = () => {
        if (!state.loaded) return;
        dom.annotationNav.classList.toggle('faded-in', !state.controlsHidden);
        dom.annotationNav.classList.toggle('faded-out', state.controlsHidden);
    };

    const goTo = (index: number) => {
        currentIndex = index;
        updateDisplay();
        events.fire('annotation.navigate', annotations[currentIndex]);
    };

    // Prev / Next
    dom.annotationPrev.addEventListener('click', (e) => {
        e.stopPropagation();
        goTo((currentIndex - 1 + annotations.length) % annotations.length);
    });

    dom.annotationNext.addEventListener('click', (e) => {
        e.stopPropagation();
        goTo((currentIndex + 1) % annotations.length);
    });

    // Sync when an annotation is activated externally (e.g. hotspot click)
    events.on('annotation.activate', (annotation: Annotation) => {
        const idx = annotations.indexOf(annotation);
        if (idx !== -1) {
            currentIndex = idx;
            updateDisplay();
        }
    });

    // React to state changes
    events.on('loaded:changed', () => {
        updateMode();
        updateFade();
    });
    events.on('inputMode:changed', updateMode);
    events.on('controlsHidden:changed', updateFade);
    events.on('showAnnotations:changed', () => {
        updateMode();
        updateFade();
    });

    // Initial state
    updateDisplay();
};

// update the poster image to start blurry and then resolve to sharp during loading
const initPoster = (events: EventHandler) => {
    const poster = document.getElementById('poster');

    events.on('loaded:changed', () => {
        poster.style.display = 'none';
        document.documentElement.style.setProperty('--canvas-opacity', '1');
    });

    const blur = (progress: number) => {
        poster.style.filter = `blur(${Math.floor((100 - progress) * 0.4)}px)`;
    };

    events.on('progress:changed', blur);
};

const initUI = (global: Global) => {
    const { config, events, state } = global;

    // ARTLIGHT (outils v2) : historique, consigne et panneau communs, créés
    // avant les outils (viewer.ts les crée au chargement de la scène).
    const tools = initToolContext(global);

    // Acquire Elements
    const dom = [
        'ui',
        'controlsWrap',
        'arMode', 'vrMode',
        // 'enterFullscreen', 'exitFullscreen',
        'info', 'infoPanel', 'desktopTab', 'touchTab', 'desktopInfoPanel', 'touchInfoPanel',
        'timelineContainer', 'handle', 'time',
        'buttonsContainer',
        'play', 'pause',
        'settings', 'settingsPanel',
        'annotationsRow', 'annotationsOption', 'annotationsCheck',
        'orbitCamera', 'flyCamera', 'fpsCamera',
        'gamingControlsRow', 'gamingControlsCheck', 'gamingControlsOption',
        'desktopFlyClickToFly', 'desktopFlyGamingControls', 'desktopClickToWalk', 'desktopGamingControls',
        'touchFlyClickToWalk', 'touchFlyGamingControls',
        'touchClickToWalk', 'touchGamingControls',
        'walkHint',
        'speedName', 'speedLevels', 'speedHint',
        'reset', 'frame',
        'loadingText', 'loadingBar',
        'joystickBase', 'joystick',
        'desktopShowCollisionHelp',
        // ARTLIGHT
        'navMenu', 'navBar', 'sideGroups', 'toolDock', 'toolUndo', 'phoneTop', 'phoneUndo', 'phoneMenu', 'phoneHelp', 'unitsChoices', 'loupeRow', 'loupeCheck', 'snapRow', 'snapCheck',
        'qualityMenu', 'qualityBadge', 'qualityBar', 'qualityStatus', 'qualityChoices', 'qualityHelp', 'qualityHint',
        'collisionRow', 'collisionCheck',
        'pointEdgesRow', 'pointEdgesCheck',
        'collisionSetting', 'collisionToggle', 'desktopCollisionHelp',
        'fovLabel', 'fovValue', 'fovRange', 'fovReset',
        'equipements', 'pointXray', 'pointXraySetting', 'pointXrayLabel', 'pointXrayValue', 'pointXrayRange', 'pointXrayReset',
        'measure',
        'areaMeasure',
        'flatnessMeasure',
        'volumeMeasure',
        'pointXYZ', 'maquette',
        'releves', 'relevesCount',
        'section',
        'contentMode',
        'tooltip',
        'annotationNav', 'annotationPrev', 'annotationNext', 'annotationInfo', 'annotationNavTitle',
        'viewerTitle', 'appVersionLabel',
        'xrModal', 'xrModalOk', 'xrModalCancel'
    ].reduce((acc: Record<string, HTMLElement>, id) => {
        acc[id] = document.getElementById(id) ?? document.createElement('div');
        return acc;
    }, {});

    // populate the info-panel title with the app version
    dom.appVersionLabel.textContent = appVersion;

    // Remove focus from buttons after click so keyboard input isn't captured by the UI
    // ARTLIGHT (TKT-236) : sauf le clic qui entre dans un champ de saisie. Le
    // champ recevait le focus puis le perdait aussitôt : impossible d'y taper.
    const textFields = 'input:not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="submit"]), textarea, select, [contenteditable]';
    dom.ui.addEventListener('click', (event: MouseEvent) => {
        const active = document.activeElement as HTMLElement | null;
        const target = event.target as HTMLElement | null;
        const editing = active?.matches?.(textFields) &&
            (active.contains(target) || !!target?.closest?.('label')?.contains(active));
        if (editing) return;
        active?.blur();
    });

    // ARTLIGHT (TKT-236) : élément entre la cible et #ui qui défile lui-même
    // (panneau d'outil plus haut que l'écran).
    const scrollsItself = (target: HTMLElement | null) => {
        for (let node = target; node && node !== dom.ui; node = node.parentElement) {
            const { overflowY } = getComputedStyle(node);
            if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
                return true;
            }
        }
        return false;
    };

    // Forward wheel events from UI overlays to the canvas so the camera zooms
    // instead of the page scrolling (e.g. annotation nav, tooltips, hotspots).
    // The non-standard wheelDelta{X,Y} properties aren't part of WheelEventInit,
    // so they get dropped by `new WheelEvent(type, init)`. We re-attach them so
    // the trackpad-vs-mouse classifier in input-controller.ts behaves the same
    // whether the event originated on the canvas or was forwarded from the UI.
    const canvas = global.app.graphicsDevice.canvas as HTMLCanvasElement;
    dom.ui.addEventListener('wheel', (event: WheelEvent) => {
        // ARTLIGHT (TKT-236) : au-dessus d'un panneau qui défile, la molette
        // fait défiler le panneau au lieu de zoomer la caméra.
        if (scrollsItself(event.target as HTMLElement)) return;
        // ARTLIGHT (TKT-268, lot 3) : la carte garde sa molette (zoom de la
        // vue agrandie), voir src/minimap.ts.
        if ((event.target as HTMLElement | null)?.closest?.('#minimap')) return;
        event.preventDefault();
        const forwarded = new WheelEvent(event.type, event);
        const src = event as WheelEvent & {
            wheelDelta?: number, wheelDeltaX?: number, wheelDeltaY?: number
        };
        for (const key of ['wheelDelta', 'wheelDeltaX', 'wheelDeltaY'] as const) {
            if (typeof src[key] === 'number') {
                Object.defineProperty(forwarded, key, { value: src[key], configurable: true });
            }
        }
        canvas.dispatchEvent(forwarded);
    }, { passive: false });

    // Tailwind lime palette (hex) for loading bar styling
    const lime500 = '#84CC16';
    const lime100 = '#ECFCCB';

    // Handle loading progress updates
    events.on('progress:changed', (progress) => {
        dom.loadingText.textContent = `${progress}%`;
        if (progress < 100) {
            dom.loadingBar.style.backgroundImage = `linear-gradient(90deg, ${lime500} 0%, ${lime500} ${progress}%, ${lime100} ${progress}%, ${lime100} 100%)`;
        } else {
            dom.loadingBar.style.backgroundImage = `linear-gradient(90deg, ${lime500} 0%, ${lime500} 100%)`;
        }
    });

    // ARTLIGHT : scène trop lourde pour un téléphone (voir viewer.ts),
    // plutôt qu'un onglet tué par le système et rechargé en boucle.
    // Toute l'interface est masquée (barre de chargement, commandes, joystick) :
    // sans scène, il n'y a rien à piloter.
    events.on('scene:tooHeavy', (count: number) => {
        dom.ui.classList.add('hidden');
        const message = document.createElement('div');
        message.id = 'tooHeavy';
        message.textContent = localize('artlight.scene.too-heavy')
        .replace('{count}', (count / 1000000).toLocaleString(undefined, { maximumFractionDigits: 1 }));
        document.body.appendChild(message);
    });

    // Hide loading bar once loaded
    events.on('loaded:changed', () => {
        document.getElementById('loadingWrap').classList.add('hidden');
    });

    // // Fullscreen support
    // const hasFullscreenAPI = docRoot.requestFullscreen && document.exitFullscreen;
    //
    // const requestFullscreen = () => {
    //     if (hasFullscreenAPI) {
    //         docRoot.requestFullscreen();
    //     } else {
    //         window.parent.postMessage('requestFullscreen', '*');
    //         state.isFullscreen = true;
    //     }
    // };
    //
    // const exitFullscreen = () => {
    //     if (hasFullscreenAPI) {
    //         if (document.fullscreenElement) {
    //             document.exitFullscreen().catch(() => {});
    //         }
    //     } else {
    //         window.parent.postMessage('exitFullscreen', '*');
    //         state.isFullscreen = false;
    //     }
    // };
    //
    // if (hasFullscreenAPI) {
    //     document.addEventListener('fullscreenchange', () => {
    //         state.isFullscreen = !!document.fullscreenElement;
    //     });
    // }
    //
    // dom.enterFullscreen.addEventListener('click', requestFullscreen);
    // dom.exitFullscreen.addEventListener('click', exitFullscreen);
    //
    // // toggle fullscreen when user switches between landscape portrait
    // // orientation
    // screen?.orientation?.addEventListener('change', (event) => {
    //     if (['landscape-primary', 'landscape-secondary'].includes(screen.orientation.type)) {
    //         requestFullscreen();
    //     } else {
    //         exitFullscreen();
    //     }
    // });
    //
    // // update UI when fullscreen state changes
    // events.on('isFullscreen:changed', (value) => {
    //     dom.enterFullscreen.classList[value ? 'add' : 'remove']('hidden');
    //     dom.exitFullscreen.classList[value ? 'remove' : 'add']('hidden');
    // });

    // ARTLIGHT (TKT-270) : qualité d'affichage Auto / Standard / Moyenne /
    // Haute. Le bouton affiche SD, MD ou HD selon la qualité effective ; en
    // Auto, la ligne d'état dit ce qu'Auto a retenu et pourquoi.
    const trQuality = translator('artlight.quality');
    const qualityButtons = Array.from(dom.qualityChoices.querySelectorAll<HTMLButtonElement>('button'));
    qualityButtons.forEach((button) => {
        // TKT-273 : sur mobile, Moyenne vaudrait Haute (voir quality.ts)
        if (button.dataset.quality === 'medium' && platform.mobile) {
            button.classList.add('hidden');
        }
        button.addEventListener('click', () => {
            state.qualityChoice = button.dataset.quality as typeof state.qualityChoice;
            // TKT-273 : choisir Auto à nouveau le fait repartir du premier palier
            state.qualityStep = 0;
        });
    });

    const updateQuality = () => {
        qualityButtons.forEach((button) => {
            const active = button.dataset.quality === state.qualityChoice;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        const effective = effectiveQuality(state.qualityChoice, state.qualityStep, platform.mobile);
        dom.qualityBadge.textContent = trQuality(`badge-${effective}`);
        dom.qualityMenu.classList.toggle('reduced', effective === 'standard');
        let status = trQuality(`status-${effective}`);
        if (state.qualityChoice === 'auto') {
            // en Auto, Standard vient soit des saccades, soit d'un appareil
            // mobile ; les paliers intermédiaires (TKT-273) valent Moyenne
            let reason: string | null = null;
            if (state.qualityStep > 0) {
                reason = 'slow';
            } else if (effective === 'standard') {
                reason = 'mobile';
            }
            status = trQuality('auto-status', { quality: status }) + (reason ? ` (${trQuality(`reason-${reason}`)})` : '');
        } else {
            status = status.charAt(0).toUpperCase() + status.slice(1);
        }
        dom.qualityStatus.textContent = status;
        dom.qualityHelp.textContent = trQuality(`help-${state.qualityChoice}`);
    };
    events.on('qualityChoice:changed', updateQuality);
    events.on('qualityStep:changed', updateQuality);
    events.on('performanceMode:changed', updateQuality);
    updateQuality();

    // Auto passe en Standard : un bandeau le signale quelques secondes. Les
    // paliers intermédiaires restent discrets (ligne d'état seulement).
    let qualityHintTimeout: ReturnType<typeof setTimeout> | null = null;
    events.on('qualityStep:changed', (step: number) => {
        if (step !== AUTO_STANDARD_STEP) return;
        dom.qualityHint.textContent = trQuality('hint-reduced');
        dom.qualityHint.classList.remove('hidden');
        clearTimeout(qualityHintTimeout);
        qualityHintTimeout = setTimeout(() => dom.qualityHint.classList.add('hidden'), 5000);
    });

    // ARTLIGHT (TKT-241): vitesse de déplacement, 5 niveaux
    const trSpeed = translator('artlight.speed');
    const speedName = (level: number) => trSpeed(`level-${level}`);
    const speedButtons = Array.from(dom.speedLevels.querySelectorAll<HTMLButtonElement>('button'));
    speedButtons.forEach((button) => {
        const level = Number(button.dataset.level);
        button.title = speedName(level);
        button.addEventListener('click', () => {
            state.speedLevel = level;
        });
    });

    const updateSpeedLevel = () => {
        speedButtons.forEach((button) => {
            const active = Number(button.dataset.level) === state.speedLevel;
            button.classList.toggle('active', active);
            button.setAttribute('aria-pressed', String(active));
        });
        dom.speedName.textContent = speedName(state.speedLevel);
    };
    events.on('speedLevel:changed', updateSpeedLevel);
    updateSpeedLevel();

    // Raccourcis + et − : en vol la souris est souvent capturée et le panneau
    // fermé, un bandeau confirme le niveau quelques instants.
    let speedHintTimeout: ReturnType<typeof setTimeout> | null = null;
    const showNavHint = (text: string, duration: number) => {
        dom.speedHint.textContent = text;
        dom.speedHint.classList.remove('hidden');
        clearTimeout(speedHintTimeout);
        speedHintTimeout = setTimeout(() => dom.speedHint.classList.add('hidden'), duration);
    };
    events.on('inputEvent', (type: string) => {
        if (type !== 'speedUp' && type !== 'speedDown') return;
        const step = type === 'speedUp' ? 1 : -1;
        state.speedLevel = Math.min(SPEED_LEVELS, Math.max(1, state.speedLevel + step));
        showNavHint(trSpeed('hint', {
            name: speedName(state.speedLevel),
            level: state.speedLevel,
            max: SPEED_LEVELS
        }), 1500);
    });

    // ARTLIGHT (TKT-278) : collision du drone, désactivable dans le menu
    // Navigation (scènes qui ont une collision) ou par la touche C, que le
    // même bandeau confirme.
    const trCollision = translator('artlight.collision');
    // Scène verrouillée (collisionLock) : ni interrupteur, ni touche C.
    const updateCollision = () => {
        const switchable = state.hasCollision && !state.collisionLocked;
        dom.collisionSetting.classList.toggle('hidden', !switchable);
        dom.desktopCollisionHelp.classList.toggle('hidden', !switchable);
        dom.collisionToggle.setAttribute('aria-checked', String(state.collisionEnabled));
        dom.collisionToggle.setAttribute('aria-label', trCollision('label'));
        dom.collisionToggle.title = trCollision(state.collisionEnabled ? 'on' : 'off');
    };
    dom.collisionToggle.addEventListener('click', () => {
        state.collisionEnabled = !state.collisionEnabled;
    });
    events.on('inputEvent', (type: string) => {
        if (type !== 'toggleCollision' || !state.hasCollision || state.collisionLocked) return;
        state.collisionEnabled = !state.collisionEnabled;
        showNavHint(trCollision(state.collisionEnabled ? 'on' : 'off'), 2500);
    });
    events.on('collisionEnabled:changed', updateCollision);
    events.on('hasCollision:changed', updateCollision);
    updateCollision();

    // ARTLIGHT (TKT-271) : champ de vision, dans le panneau Paramètres.
    // Appliqué pendant le glissé ; le bouton revient au défaut de la scène.
    const trFov = translator('artlight.fov');
    const fovRange = dom.fovRange as HTMLInputElement;
    const defaultFov = config.defaultFov ?? DEFAULT_FOV;
    fovRange.min = String(FOV_MIN);
    fovRange.max = String(FOV_MAX);
    dom.fovLabel.title = trFov('help');
    dom.fovReset.title = trFov('reset', { value: Math.round(defaultFov) });
    dom.fovReset.setAttribute('aria-label', dom.fovReset.title);
    const updateFov = () => {
        const fov = Math.round(state.fov);
        fovRange.value = String(fov);
        const fill = (Math.min(FOV_MAX, Math.max(FOV_MIN, fov)) - FOV_MIN) / (FOV_MAX - FOV_MIN);
        fovRange.style.setProperty('--fill', `${fill * 100}%`);
        dom.fovValue.textContent = `${fov}°`;
        (dom.fovReset as HTMLButtonElement).disabled = state.fov === defaultFov;
    };
    fovRange.addEventListener('input', () => {
        state.fov = Number(fovRange.value);
    });
    dom.fovReset.addEventListener('click', () => {
        state.fov = defaultFov;
    });
    events.on('fov:changed', updateFov);
    updateFov();

    // ARTLIGHT (TKT-288) : vision X, bouton de la barre en mode nuage et
    // intensité dans le panneau Paramètres. Le curseur est en échelle
    // logarithmique (quatre crans par doublement) ; la valeur affichée est
    // relative à l'intensité par défaut.
    const trXray = translator('artlight.xray');
    const xrayRange = dom.pointXrayRange as HTMLInputElement;
    const XRAY_STEPS_PER_OCTAVE = 4;
    const xrayStep = (intensity: number) => Math.round(Math.log2(intensity / XRAY_INTENSITY_MIN) * XRAY_STEPS_PER_OCTAVE);
    xrayRange.min = '0';
    xrayRange.max = String(xrayStep(XRAY_INTENSITY_MAX));
    dom.pointXrayLabel.title = trXray('help');
    dom.pointXrayReset.title = trXray('reset');
    dom.pointXrayReset.setAttribute('aria-label', dom.pointXrayReset.title);
    const updatePointXray = () => {
        dom.pointXray.classList.toggle('hidden', !state.hasPointXray);
        dom.pointXray.classList.toggle('active', state.pointXray);
        dom.pointXraySetting.classList.toggle('hidden', !state.hasPointXray);
        const step = xrayStep(state.pointXrayIntensity);
        xrayRange.value = String(step);
        xrayRange.style.setProperty('--fill', `${step / Number(xrayRange.max) * 100}%`);
        dom.pointXrayValue.textContent = trXray('value', { value: Math.round(state.pointXrayIntensity / XRAY_INTENSITY_DEFAULT * 100) });
        (dom.pointXrayReset as HTMLButtonElement).disabled = state.pointXrayIntensity === XRAY_INTENSITY_DEFAULT;
    };
    dom.pointXray.addEventListener('click', () => {
        state.pointXray = !state.pointXray;
    });
    xrayRange.addEventListener('input', () => {
        state.pointXrayIntensity = XRAY_INTENSITY_MIN * 2 ** (Number(xrayRange.value) / XRAY_STEPS_PER_OCTAVE);
    });
    dom.pointXrayReset.addEventListener('click', () => {
        state.pointXrayIntensity = XRAY_INTENSITY_DEFAULT;
    });
    events.on('hasPointXray:changed', updatePointXray);
    events.on('pointXray:changed', updatePointXray);
    events.on('pointXrayIntensity:changed', updatePointXray);
    updatePointXray();

    // Gaming mode toggle (settings row visible on mobile only)
    dom.gamingControlsRow.addEventListener('click', () => {
        state.gamingControls = !state.gamingControls;
    });

    const updateGamingSettingsVisibility = () => {
        const isDesktop = state.inputMode === 'desktop';
        dom.gamingControlsRow.classList.toggle('hidden', isDesktop);
    };
    events.on('inputMode:changed', updateGamingSettingsVisibility);
    updateGamingSettingsVisibility();

    const updateGamingControls = () => {
        dom.gamingControlsCheck.classList.toggle('active', state.gamingControls);
        dom.desktopFlyClickToFly.classList.toggle('hidden', state.gamingControls);
        dom.desktopFlyGamingControls.classList.toggle('hidden', !state.gamingControls);
        dom.desktopClickToWalk.classList.toggle('hidden', state.gamingControls);
        dom.desktopGamingControls.classList.toggle('hidden', !state.gamingControls);
        dom.touchFlyClickToWalk.classList.toggle('hidden', state.gamingControls);
        dom.touchFlyGamingControls.classList.toggle('hidden', !state.gamingControls);
        dom.touchClickToWalk.classList.toggle('hidden', state.gamingControls);
        dom.touchGamingControls.classList.toggle('hidden', !state.gamingControls);
    };

    events.on('gamingControls:changed', updateGamingControls);
    events.on('inputMode:changed', updateGamingControls);
    updateGamingControls();

    // Annotation visibility toggle
    const updateAnnotationsVisibility = () => {
        dom.annotationsRow.classList.toggle('hidden', global.settings.annotations.length === 0);
        dom.annotationsCheck.classList.toggle('active', state.showAnnotations);
        global.app.renderNextFrame = true;
    };

    dom.annotationsRow.addEventListener('click', () => {
        state.showAnnotations = !state.showAnnotations;
    });

    events.on('showAnnotations:changed', updateAnnotationsVisibility);
    updateAnnotationsVisibility();

    // persist user preferences on change (never at startup, so defaults are not written into storage)
    events.on('gamingControls:changed', (value: boolean) => localStorage.setItem('gamingControls', String(value)));
    events.on('showAnnotations:changed', (value: boolean) => localStorage.setItem('showAnnotations', String(value)));

    // AR/VR
    const arChanged = () => dom.arMode.classList[state.hasAR ? 'remove' : 'add']('hidden');
    const vrChanged = () => dom.vrMode.classList[state.hasVR ? 'remove' : 'add']('hidden');

    // When a session can't start on the current (WebGPU) device but would work on
    // WebGL, prompt the user to reload the viewer with the WebGL renderer before
    // starting AR/VR. Use replace() so the renderer-switch reload doesn't add a
    // back-button entry — important because the viewer often runs inside an
    // iframe (e.g. superspl.at /scene).
    const reloadWithWebgl = () => {
        const reloadUrl = new URL(location.href);
        reloadUrl.searchParams.set('webgl', '');
        location.replace(reloadUrl.toString());
    };

    const showXrModal = () => dom.xrModal.classList.remove('hidden');
    const hideXrModal = () => dom.xrModal.classList.add('hidden');

    dom.xrModalOk.addEventListener('click', reloadWithWebgl);
    dom.xrModalCancel.addEventListener('click', hideXrModal);
    dom.xrModal.addEventListener('pointerdown', hideXrModal);

    const handleXrClick = (type: 'AR' | 'VR') => {
        // Availability is backend-aware: when the session can start on the current
        // device (WebGPU included), start it directly. Otherwise the button is only
        // visible because the session would work on WebGL, so offer the reload.
        if (global.app.xr.isAvailable(type === 'AR' ? 'immersive-ar' : 'immersive-vr')) {
            events.fire(type === 'AR' ? 'startAR' : 'startVR');
        } else {
            showXrModal();
        }
    };

    dom.arMode.addEventListener('click', () => handleXrClick('AR'));
    dom.vrMode.addEventListener('click', () => handleXrClick('VR'));

    events.on('hasAR:changed', arChanged);
    events.on('hasVR:changed', vrChanged);

    arChanged();
    vrChanged();

    // Info panel
    const updateInfoTab = (tab: 'desktop' | 'touch') => {
        if (tab === 'desktop') {
            dom.desktopTab.classList.add('active');
            dom.touchTab.classList.remove('active');
            dom.desktopInfoPanel.classList.remove('hidden');
            dom.touchInfoPanel.classList.add('hidden');
        } else {
            dom.desktopTab.classList.remove('active');
            dom.touchTab.classList.add('active');
            dom.desktopInfoPanel.classList.add('hidden');
            dom.touchInfoPanel.classList.remove('hidden');
        }
    };

    dom.desktopTab.addEventListener('click', () => {
        updateInfoTab('desktop');
    });

    dom.touchTab.addEventListener('click', () => {
        updateInfoTab('touch');
    });

    // ARTLIGHT (outils v2, lot E) : sur un téléphone en portrait, Navigation,
    // Qualité, Réglages, Aide et les boutons propres à la scène passent dans
    // le menu du bouton en haut à droite.
    const setPhoneMenu = (open: boolean) => {
        dom.controlsWrap.classList.toggle('phone-menu-open', open);
        dom.phoneMenu.classList.toggle('active', open);
        dom.phoneMenu.setAttribute('aria-expanded', String(open));
    };
    dom.phoneMenu.addEventListener('click', () => {
        setPhoneMenu(!dom.controlsWrap.classList.contains('phone-menu-open'));
    });

    const toggleHelp = () => {
        updateInfoTab(state.inputMode);
        dom.infoPanel.classList.toggle('hidden');
    };

    dom.info.addEventListener('click', toggleHelp);
    dom.phoneHelp.addEventListener('click', () => {
        setPhoneMenu(false);
        toggleHelp();
    });

    dom.infoPanel.addEventListener('pointerdown', () => {
        dom.infoPanel.classList.add('hidden');
    });

    // ARTLIGHT (TKT-242, outils v2) : Navigation et Qualité ouvrent chacun
    // leur barre au-dessus ; les outils, eux, sont toujours dans la barre. Un seul
    // menu, ou le panneau Paramètres, ouvert à la fois ; un clic ailleurs ou
    // Échap le referme.
    type Menu = { button: HTMLElement, bar: HTMLElement };
    const menus: Menu[] = [
        { button: dom.navMenu, bar: dom.navBar },
        { button: dom.qualityMenu, bar: dom.qualityBar } // ARTLIGHT (TKT-270)
    ];
    let openMenu: Menu | null = null;

    // Centrée sur son bouton, sans déborder de la barre principale. La largeur
    // est mesurée calée à gauche puis figée : décalée, la barre perdrait la
    // fraction de pixel qui garde ses boutons sur une ligne.
    const placeMenuBar = ({ button, bar }: Menu) => {
        bar.style.left = '0px';
        bar.style.width = '';
        const width = Math.ceil(bar.getBoundingClientRect().width);
        const container = dom.buttonsContainer.getBoundingClientRect();
        const anchor = button.getBoundingClientRect();
        const center = anchor.left + anchor.width / 2 - container.left;
        const left = Math.max(0, Math.min(center - width / 2, container.width - width));
        bar.style.width = `${width}px`;
        bar.style.left = `${left}px`;
        bar.style.setProperty('--caret-x', `${center - left}px`);
    };

    const closeMenus = () => {
        if (!openMenu) return;
        openMenu.bar.classList.add('hidden');
        openMenu.button.classList.remove('open');
        openMenu.button.setAttribute('aria-expanded', 'false');
        openMenu = null;
    };

    const toggleMenu = (menu: Menu) => {
        const wasOpen = openMenu === menu;
        closeMenus();
        if (wasOpen) return;
        dom.settingsPanel.classList.add('hidden');
        menu.bar.classList.remove('hidden');
        menu.button.classList.add('open');
        menu.button.setAttribute('aria-expanded', 'true');
        placeMenuBar(menu);
        openMenu = menu;
    };

    menus.forEach((menu) => {
        menu.button.addEventListener('click', () => toggleMenu(menu));
    });

    // Clic hors du menu ouvert : scène, panneau d'outil ou autre bouton.
    document.addEventListener('pointerdown', (event: PointerEvent) => {
        const target = event.target as Node;
        if (openMenu && !openMenu.bar.contains(target) && !openMenu.button.contains(target)) {
            closeMenus();
        }
    }, true);

    window.addEventListener('resize', () => {
        if (openMenu) placeMenuBar(openMenu);
    });

    events.on('inputEvent', (event) => {
        if (event === 'toggleHelp') {
            toggleHelp();
        } else if (event === 'cancel') {
            // close info panel on cancel
            dom.infoPanel.classList.add('hidden');
            dom.settingsPanel.classList.add('hidden');
            closeMenus(); // ARTLIGHT (TKT-242)

            // // close fullscreen on cancel
            // if (state.isFullscreen) {
            //     exitFullscreen();
            // }
        } else if (event === 'interrupt') {
            dom.settingsPanel.classList.add('hidden');
            closeMenus();
            setPhoneMenu(false);
        }
    });

    // fade ui controls after 5 seconds of inactivity
    events.on('controlsHidden:changed', (value) => {
        dom.controlsWrap.classList.toggle('faded-out', value);
        dom.controlsWrap.classList.toggle('faded-in', !value);
    });

    // show the ui and start a timer to hide it again
    let uiTimeout: ReturnType<typeof setTimeout> | null = null;
    let annotationVisible = false;

    const isPointerCapturedMode = () => (
        state.inputMode === 'desktop' &&
        state.gamingControls &&
        (state.cameraMode === 'walk' || state.cameraMode === 'fly')
    );

    const hideUI = () => {
        if (uiTimeout) {
            clearTimeout(uiTimeout);
            uiTimeout = null;
        }
        dom.infoPanel.classList.add('hidden');
        dom.settingsPanel.classList.add('hidden');
        closeMenus();
        setPhoneMenu(false);
        dom.walkHint.classList.add('hidden');
        state.controlsHidden = true;
    };

    const showUI = () => {
        if (isPointerCapturedMode()) {
            hideUI();
            return;
        }
        if (uiTimeout) {
            clearTimeout(uiTimeout);
        }
        state.controlsHidden = false;
        uiTimeout = setTimeout(() => {
            uiTimeout = null;
            if (!annotationVisible && !isToolActive(state) && !openMenu) {
                state.controlsHidden = true;
            }
        }, 4000);
    };

    // Show controls once loaded
    events.on('loaded:changed', () => {
        dom.controlsWrap.classList.remove('hidden');
        showUI();
    });

    events.on('inputEvent', showUI);

    const updateCapturedUI = () => {
        if (isPointerCapturedMode()) {
            hideUI();
        } else {
            showUI();
        }
    };

    events.on('cameraMode:changed', updateCapturedUI);
    events.on('inputMode:changed', updateCapturedUI);
    events.on('gamingControls:changed', updateCapturedUI);

    // keep UI visible while an annotation tooltip is shown
    events.on('annotation.activate', () => {
        annotationVisible = true;
        showUI();
    });

    events.on('annotation.deactivate', () => {
        annotationVisible = false;
        showUI();
    });

    // Animation controls
    events.on('hasAnimation:changed', (value, prev) => {
        // Start and Stop animation
        dom.play.addEventListener('click', () => {
            state.cameraMode = 'anim';
            state.animationPaused = false;
        });

        dom.pause.addEventListener('click', () => {
            state.cameraMode = 'anim';
            state.animationPaused = true;
        });

        const updatePlayPause = () => {
            if (state.cameraMode !== 'anim' || state.animationPaused) {
                dom.play.classList.remove('hidden');
                dom.pause.classList.add('hidden');
            } else {
                dom.play.classList.add('hidden');
                dom.pause.classList.remove('hidden');
            }

            if (state.cameraMode === 'anim') {
                dom.timelineContainer.classList.remove('hidden');
            } else {
                dom.timelineContainer.classList.add('hidden');
            }
        };

        // Update UI on animation changes
        events.on('cameraMode:changed', updatePlayPause);
        events.on('animationPaused:changed', updatePlayPause);

        const updateSlider = () => {
            dom.handle.style.left = `${state.animationTime / state.animationDuration * 100}%`;
            dom.time.style.left = `${state.animationTime / state.animationDuration * 100}%`;
            dom.time.innerText = `${state.animationTime.toFixed(1)}s`;
        };

        events.on('animationTime:changed', updateSlider);
        events.on('animationLength:changed', updateSlider);

        const handleScrub = (event: PointerEvent) => {
            const rect = dom.timelineContainer.getBoundingClientRect();
            const t = Math.max(0, Math.min(rect.width - 1, event.clientX - rect.left)) / rect.width;
            events.fire('scrubAnim', state.animationDuration * t);
            showUI();
        };

        let paused = false;
        let captured = false;

        dom.timelineContainer.addEventListener('pointerdown', (event: PointerEvent) => {
            if (!captured) {
                handleScrub(event);
                dom.timelineContainer.setPointerCapture(event.pointerId);
                dom.time.classList.remove('hidden');
                paused = state.animationPaused;
                state.animationPaused = true;
                captured = true;
            }
        });

        dom.timelineContainer.addEventListener('pointermove', (event: PointerEvent) => {
            if (captured) {
                handleScrub(event);
            }
        });

        dom.timelineContainer.addEventListener('pointerup', (event) => {
            if (captured) {
                dom.timelineContainer.releasePointerCapture(event.pointerId);
                dom.time.classList.add('hidden');
                state.animationPaused = paused;
                captured = false;
            }
        });
    });

    // Camera mode UI
    // ARTLIGHT (TKT-242) : le bouton Navigation montre le mode en cours ; il
    // garde le précédent pendant une animation de caméra.
    const navIcons: Record<string, string> = { orbit: '#orbitIcon', fly: '#flyIcon', walk: '#walkIcon' };
    const updateCameraModeUI = () => {
        dom.orbitCamera.classList.toggle('active', state.cameraMode === 'orbit');
        dom.flyCamera.classList.toggle('active', state.cameraMode === 'fly');
        dom.fpsCamera.classList.toggle('active', state.cameraMode === 'walk');
        const icon = navIcons[state.cameraMode];
        if (icon) {
            dom.navMenu.querySelectorAll('use').forEach(use => use.setAttribute('href', icon));
        }
    };

    events.on('cameraMode:changed', updateCameraModeUI);
    updateCameraModeUI();

    // Walk mode hint banner (shown once per session on first FPS entry)
    let walkHintShown = false;

    const getWalkHintText = () => {
        if (state.inputMode === 'desktop') {
            return localize('walk-hint.desktop');
        }
        return localize(state.gamingControls ? 'walk-hint.touch-gaming' : 'walk-hint.touch-tap');
    };

    events.on('cameraMode:changed', (value: string) => {
        if (value === 'walk' && !walkHintShown && !isPointerCapturedMode()) {
            walkHintShown = true;
            dom.walkHint.textContent = getWalkHintText();
            dom.walkHint.classList.remove('hidden');
        } else if (value !== 'walk') {
            dom.walkHint.classList.add('hidden');
        }
    });

    const dismissWalkHint = () => dom.walkHint.classList.add('hidden');

    dom.walkHint.addEventListener('click', dismissWalkHint);
    events.on('inputEvent', (type: string) => {
        if (type === 'interrupt') dismissWalkHint();
    });

    // show/hide the FPS button based on whether walk mode is offered
    // (collision data exists AND scene is large enough to walk around in)
    events.on('walkAllowed:changed', (value: boolean) => {
        dom.fpsCamera.classList.toggle('hidden', !value);
        // adjust fly button shape: middle when FPS is visible, right when hidden
        dom.flyCamera.classList.toggle('middle', value);
        dom.flyCamera.classList.toggle('right', !value);
    });

    // Collision overlay toggle + matching help-panel row (only visible when overlay is available)
    // ARTLIGHT (TKT-242) : l'interrupteur est dans Paramètres, plus dans la barre.
    events.on('hasCollisionOverlay:changed', (value: boolean) => {
        dom.collisionRow.classList.toggle('hidden', !value);
        dom.desktopShowCollisionHelp.classList.toggle('hidden', !value);
    });

    dom.collisionRow.addEventListener('click', () => {
        state.collisionOverlayEnabled = !state.collisionOverlayEnabled;
    });

    events.on('collisionOverlayEnabled:changed', (value: boolean) => {
        dom.collisionCheck.classList.toggle('active', value);
    });

    // ARTLIGHT (TKT-287) : contours du nuage de points (EDL), en mode nuage
    // quand le GPU sait les calculer.
    const updatePointEdges = () => {
        dom.pointEdgesRow.classList.toggle('hidden', !state.hasPointEdges);
        dom.pointEdgesCheck.classList.toggle('active', state.pointEdges);
    };
    dom.pointEdgesRow.addEventListener('click', () => {
        state.pointEdges = !state.pointEdges;
    });
    events.on('hasPointEdges:changed', updatePointEdges);
    events.on('pointEdges:changed', updatePointEdges);
    updatePointEdges();

    // ARTLIGHT: outils de mesure, un seul ouvert à la fois. L'outil quitté se
    // referme avant que le nouveau s'ouvre : chacun rend le curseur qu'il a
    // trouvé en s'ouvrant. Outils v2 (lot A) : les six sont toujours dans la
    // barre, l'outil ouvert en vert.
    const toolButtons: Record<ToolMode, HTMLElement> = {
        measureMode: dom.measure,
        areaMeasureMode: dom.areaMeasure,
        flatnessMeasureMode: dom.flatnessMeasure,
        sectionMode: dom.section,
        volumeMeasureMode: dom.volumeMeasure,
        pointMode: dom.pointXYZ,
        maquetteMode: dom.maquette
    };

    const updateToolOpen = () => {
        // sous 720 px, la mini-carte se réduit à son bouton et le joystick
        // s'efface tant qu'un outil est ouvert (index.scss)
        document.body.classList.toggle('tool-open', isToolActive(state));
    };

    // Visite publique réglée sur « essentiels » (lot F, D7) : Mesure seule.
    // Ce n'est pas une protection (l'adresse se modifie), un choix
    // d'ergonomie : les autres outils quittent la barre et ne s'ouvrent pas.
    const essentiels = config.tools === 'essential';
    const permis = (mode: ToolMode) => !essentiels || mode === 'measureMode' || mode === 'maquetteMode';
    document.body.classList.toggle('outils-essentiels', essentiels);

    for (const mode of TOOL_MODES) {
        const button = toolButtons[mode];
        if (!permis(mode)) button.classList.add('hidden');
        const label = button.querySelector('.dockLabel')?.textContent ?? '';
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', () => {
            closeMenus();
            setPhoneMenu(false);
            const open = !state[mode];
            if (open) {
                for (const other of TOOL_MODES) {
                    if (other !== mode) state[other] = false;
                }
                state.relevesMode = false;
            }
            state[mode] = open;
        });
        events.on(`${mode}:changed`, (value: boolean) => {
            if (value && !permis(mode)) {
                state[mode] = false;
                return;
            }
            button.classList.toggle('active', value);
            button.setAttribute('aria-pressed', String(value));
            updateToolOpen();
            if (value) showUI();
        });
    }

    // ARTLIGHT (outils v2, lot C) : le panneau « Relevés », à part des
    // outils (il ne prend pas le clic dans la scène), et le nombre de
    // relevés de l'appareil sur son bouton.
    {
        const button = dom.releves;
        const label = button.querySelector('.dockLabel')?.textContent ?? '';
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', () => {
            closeMenus();
            setPhoneMenu(false);
            if (state.relevesMode) {
                state.relevesMode = false;
            } else {
                tools.openCarnet();
            }
        });
        events.on('relevesMode:changed', (value: boolean) => {
            button.classList.toggle('active', value);
            button.setAttribute('aria-pressed', String(value));
            if (value) showUI();
        });
        const updateCount = () => {
            const n = tools.releves.all().length;
            dom.relevesCount.textContent = n > 99 ? '99+' : String(n);
            dom.relevesCount.classList.toggle('hidden', n === 0);
        };
        tools.releves.on(updateCount);
        updateCount();
    }

    // Annuler : grisé quand il n'y a rien à annuler ; au téléphone, le bouton
    // rond n'apparaît que lorsqu'il sert.
    const updateUndo = () => {
        const last = tools.history.peekUndo();
        const title = last ? tools.say('history.undo-what', { what: last.label }) : tools.say('history.nothing');
        (dom.toolUndo as HTMLButtonElement).disabled = !last;
        dom.toolUndo.title = title;
        dom.phoneUndo.classList.toggle('hidden', !last);
        dom.phoneUndo.title = title;
        dom.phoneUndo.setAttribute('aria-label', title);
    };
    tools.history.onChange(updateUndo);
    dom.toolUndo.addEventListener('click', () => tools.undo());
    dom.phoneUndo.addEventListener('click', () => tools.undo());
    updateUndo();

    // Réglages > Unité des longueurs (mètres par défaut, décision D6)
    const renderUnits = () => {
        const current = getLengthUnit();
        dom.unitsChoices.textContent = '';
        for (const unit of LENGTH_UNITS) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'tool-seg-btn';
            button.textContent = tools.say(`units.${unit}`);
            button.classList.toggle('active', unit === current);
            button.setAttribute('aria-pressed', String(unit === current));
            button.addEventListener('click', () => setLengthUnit(unit as LengthUnit));
            dom.unitsChoices.appendChild(button);
        }
    };
    onLengthUnitChange(() => {
        renderUnits();
        global.app.renderNextFrame = true;
    });
    renderUnits();

    // Réglages > Loupe et Accrochage (lot B), gardés sur l'appareil.
    const renderAim = () => {
        dom.loupeCheck.classList.toggle('active', aimSettings.loupe);
        dom.snapCheck.classList.toggle('active', aimSettings.snapping);
    };
    dom.loupeRow.addEventListener('click', () => setLoupe(!aimSettings.loupe));
    dom.snapRow.addEventListener('click', () => setSnapping(!aimSettings.snapping));
    onAimSettingsChange(renderAim);
    renderAim();

    // ARTLIGHT (TKT-228): bascule Splats / Nuage de points. La page est
    // rechargée avec l'autre contenu (voir content-mode.ts).
    if (config.splatsUrl && config.pointcloudUrl) {
        dom.contentMode.classList.remove('hidden');
        dom.contentMode.classList.toggle('active', config.contentMode === 'pointcloud');
        dom.contentMode.addEventListener('click', () => {
            events.fire('contentMode:switch', config.contentMode === 'pointcloud' ? 'splats' : 'pointcloud');
        });
    }

    dom.settings.addEventListener('click', () => {
        dom.settingsPanel.classList.toggle('hidden');
    });

    dom.orbitCamera.addEventListener('click', () => {
        closeMenus();
        state.cameraMode = 'orbit';
    });

    dom.flyCamera.addEventListener('click', () => {
        closeMenus();
        state.cameraMode = 'fly';
    });

    dom.fpsCamera.addEventListener('click', () => {
        events.fire('inputEvent', 'toggleWalk');
    });

    dom.reset.addEventListener('click', (event) => {
        closeMenus();
        events.fire('inputEvent', 'reset', event);
    });

    dom.frame.addEventListener('click', (event) => {
        closeMenus();
        events.fire('inputEvent', 'frame', event);
    });

    // Initialize touch joystick for fly mode
    initJoystick(dom, events, state);

    // Initialize annotation navigator
    initAnnotationNav(dom, events, state, global.settings.annotations);

    // Hide all UI (poster, loading bar, controls)
    if (config.noui) {
        dom.ui.classList.add('hidden');
    }

    // tooltips
    const tooltip = new Tooltip(dom.tooltip);

    tooltip.register(dom.play, localize('tooltip.play'), 'top');
    tooltip.register(dom.pause, localize('tooltip.pause'), 'top');
    // ARTLIGHT: le fork traduisait les libellés à la main ; l'amont porte
    // désormais une vraie i18n (9 langues), nos outils s'y rangent.
    // ARTLIGHT (TKT-242) : les boutons des barres Navigation et Outils portent
    // leur libellé, sans infobulle.
    tooltip.register(dom.navMenu, localize('tooltip.artlight-navigation'), 'top');
    // Sous 1 100 px, les outils perdent leur libellé : l'infobulle le rend.
    for (const mode of TOOL_MODES) {
        const button = toolButtons[mode];
        tooltip.register(button, button.getAttribute('aria-label') ?? '', 'top');
    }
    tooltip.register(dom.releves, dom.releves.getAttribute('aria-label') ?? '', 'top');
    tooltip.register(dom.contentMode, localize('tooltip.artlight-pointcloud'), 'top');
    tooltip.register(dom.pointXray, localize('tooltip.artlight-xray'), 'top');
    tooltip.register(dom.equipements, localize('tooltip.artlight-equipements'), 'top');
    tooltip.register(dom.qualityMenu, localize('tooltip.artlight-quality'), 'top');
    tooltip.register(dom.settings, localize('tooltip.settings'), 'top');
    tooltip.register(dom.phoneHelp, localize('tooltip.help'), 'top');
    tooltip.register(dom.arMode, localize('tooltip.enter-ar'), 'top');
    tooltip.register(dom.vrMode, localize('tooltip.enter-vr'), 'top');
    // ARTLIGHT: le bouton plein écran est retiré (index.html + liste d'ids
    // ci-dessus), `dom.enterFullscreen` est donc undefined. Réintroduire ces
    // deux lignes fait planter initUI au démarrage, écran gris.
    // tooltip.register(dom.enterFullscreen, localize('tooltip.fullscreen'), 'top');
    // tooltip.register(dom.exitFullscreen, localize('tooltip.fullscreen'), 'top');

    const isThirdPartyEmbedded = () => {
        try {
            return window.location.hostname !== window.parent.location.hostname;
        } catch (e) {
            // cross-origin iframe — parent location is inaccessible
            return true;
        }
    };

    if (window.parent !== window && isThirdPartyEmbedded()) {
        const viewUrl = new URL(window.location.href);
        if (viewUrl.pathname === '/s') {
            viewUrl.pathname = '/view';
        }

        (dom.viewerTitle as HTMLAnchorElement).href = viewUrl.toString();
    }
};

export { initPoster, initUI };
