import {
    AppBase,
    AppOptions,
    CameraComponentSystem,
    LightComponentSystem,
    RenderComponentSystem,
    GSplatComponentSystem,
    ScriptComponentSystem,
    ContainerHandler,
    TextureHandler,
    GSplatHandler,
    BinaryHandler,
    XrManager,
    type GraphicsDevice,
    type Keyboard,
    type Mouse,
    type TouchDevice
} from 'playcanvas';
import { SpzParser } from 'playcanvas/scripts/esm/parsers/spz-parser.mjs';

interface AppConstructorOptions {
    graphicsDevice: GraphicsDevice;
    mouse: Mouse;
    touch: TouchDevice;
    keyboard: Keyboard;
}

class App extends AppBase {
    constructor(canvas: HTMLCanvasElement, options: AppConstructorOptions) {
        super(canvas);

        const appOptions = new AppOptions();

        appOptions.graphicsDevice = options.graphicsDevice;

        appOptions.componentSystems = [
            CameraComponentSystem,
            LightComponentSystem,
            RenderComponentSystem,
            GSplatComponentSystem,
            ScriptComponentSystem
        ];

        appOptions.resourceHandlers = [
            ContainerHandler,
            TextureHandler,
            GSplatHandler,
            BinaryHandler
        ];

        appOptions.mouse = options.mouse;
        appOptions.touch = options.touch;
        appOptions.keyboard = options.keyboard;

        appOptions.xr = XrManager;

        this.init(appOptions);

        // ARTLIGHT : amont #361. Fichiers .spz, et morceaux spz des scènes
        // .lcc2 de XGRIDS. La version 3 est compressée en gzip ; la version 4
        // demande le décodeur ZSTD (src/zstd-decoder.ts).
        this.loader.getHandler('gsplat').addParser(new SpzParser(this));
    }
}

export { App };
