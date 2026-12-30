import * as THREE from "three/webgpu";
import { LineSegments2 } from "three/addons/lines/webgpu/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import {
  cameraPosition,
  clamp,
  dot,
  mix,
  normalWorld,
  normalize,
  positionWorld,
  pow,
  smoothstep,
  sRGBTransferEOTF,
  sRGBTransferOETF,
  uniform,
  vec4,
  viewportOpaqueMipTexture,
} from "three/tsl";
import {
  createEarthSurfaceJob,
  type EarthSurfaceJob,
  type EarthSurfaceSet,
} from "./earthTexture";
import type { SatelliteBackend } from "./protocol";
import {
  createSatelliteState,
  satelliteStateAt,
  type SatelliteState,
} from "./trajectory";
import type { ResolvedSettings } from "./types";

// ---------------------------------------------------------------------------
// Satellite engine: Earth as seen from a satellite flying a configurable
// orbit, rendered with WebGPURenderer (which falls back to its WebGL 2
// backend on its own when WebGPU is unavailable). The engine runs inside the
// satellite worker and owns everything about the scene: it renders into the
// transferred OffscreenCanvas, and the main thread only sends settings,
// size, device pixel ratio and the reduced-motion flag (see protocol.ts).
//
// The engine is fully controlled: every settings message is applied to the
// live scene (no rebuild on config change). The satellite pose is a pure
// function of the trajectory config and simulated time, and all orientation
// work (orbit plane, attitude, spin, view offset) is done with quaternions.
// ---------------------------------------------------------------------------

const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

// Framing note: the satellite flies a LOW Earth orbit (~1.2 Earth radii), so
// the planet subtends over 100 degrees of view and can never be a small ball
// in the corner. The composition is the one every real LEO photo uses: the
// camera pitches up from nadir toward the horizon, Earth's curved limb arcs
// across the frame with land and sea below it, and deep space fills the rest.
// A perspective camera only projects a sphere as a circle when the sphere is
// centered on the view axis; the horizon composition never presents a full
// disk, so the globe reads naturally at any viewport aspect: no letterboxing
// or projection tricks. The camera therefore renders full-bleed at the
// container's true aspect ratio.

// Additive fresnel shell slightly larger than Earth: a thin blue glow hugging
// the limb, bright on the sun side and fading to nothing on the night side.
// Space itself stays flat black (see scene.background); no stars.
// WebGPURenderer does not compile custom GLSL, so the shell is a node
// material whose color and opacity are TSL nodes.
function createAtmosphere() {
  const color = uniform(new THREE.Color("#4a90ff"));
  const lightDir = uniform(new THREE.Vector3(1, 0, 0));
  const power = uniform(3.0);
  const strength = uniform(1.0);
  const edge = uniform(0.3);

  const normal = normalize(normalWorld);
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const ndv = clamp(dot(normal, viewDir), 0.0, 1.0);
  const rim = pow(ndv.oneMinus(), power);
  // Dissolve the glow toward the shell silhouette so the atmosphere's
  // outer outline blurs into space instead of ending on a hard edge.
  const dissolve = smoothstep(0.0, edge, ndv);
  const sun = clamp(dot(normal, normalize(lightDir)), 0.0, 1.0);
  const glow = rim.mul(dissolve).mul(strength).mul(mix(0.12, 1.0, sun));

  // The classic shader added the glow in display space: raw linear values
  // into the sRGB framebuffer, additive blending, no output encoding.
  // WebGPURenderer blends in linear space and encodes on output, where the
  // same numbers haze the dark ocean and vanish over bright land. Rebuild
  // the display-space sum from the scene underneath instead: the output is
  // decode(encode(under) + glow), added on top of what is already there.
  // Transparent materials read what is behind them through this node.
  const under = viewportOpaqueMipTexture() as THREE.Node<"vec4">;
  // @types/three types the transfer functions as returning an untyped Node.
  const display = sRGBTransferOETF(under) as THREE.Node<"vec4">;
  const summed = sRGBTransferEOTF(
    vec4(display.rgb.add(color.mul(glow)), 1.0),
  ) as THREE.Node<"vec4">;

  const material = new THREE.MeshBasicNodeMaterial({
    colorNode: summed.rgb.sub(under.rgb),
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
  });

  return { material, color, lightDir };
}

type Atmosphere = ReturnType<typeof createAtmosphere>;

interface Engine {
  renderer: THREE.WebGPURenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  earthGroup: THREE.Group;
  earthMesh: THREE.Mesh;
  oceanMaterial: THREE.MeshPhongNodeMaterial;
  landMesh: THREE.Mesh;
  landMaterial: THREE.MeshLambertNodeMaterial;
  iceMesh: THREE.Mesh;
  iceMaterial: THREE.MeshLambertNodeMaterial;
  cloudMesh: THREE.Mesh;
  cloudMaterial: THREE.MeshLambertNodeMaterial;
  coast: LineSegments2 | null;
  coastMaterial: THREE.Line2NodeMaterial;
  atmosphereMesh: THREE.Mesh;
  atmosphere: Atmosphere;
  sun: THREE.DirectionalLight;
  ambient: THREE.AmbientLight;

  settings: ResolvedSettings;
  devicePixelRatio: number;
  surface: EarthSurfaceSet | null;
  surfaceKey: string;
  surfaceJob: EarthSurfaceJob | null;
  surfaceToken: number;

  // Simulation state.
  simTime: number;
  earthSpin: THREE.Quaternion;
  cloudSpin: THREE.Quaternion;
  spinDelta: THREE.Quaternion;
  attitude: THREE.Quaternion;
  attitudeReady: boolean;
  viewOffset: THREE.Quaternion;
  state: SatelliteState;

  reducedMotion: boolean;
  dirty: boolean;
}

function surfaceKeyOf(settings: ResolvedSettings): string {
  const e = settings.earth;
  return `${e.textureSeed}|${e.textureWidth}|${e.clouds}`;
}

// Bumped on every job start so in-flight deliveries from a superseded job
// can recognize they are stale.
let surfaceTokenSeq = 0;

function pixelRatioOf(engine: Engine): number {
  return Math.min(engine.devicePixelRatio || 1, engine.settings.maxPixelRatio);
}

/** Replace a surface mesh's geometry from flat triangle positions (radial normals). */
function setSurfaceGeometry(
  mesh: THREE.Mesh,
  positions: Float32Array | null,
): void {
  const old = mesh.geometry;
  if (!positions || positions.length < 9) {
    mesh.visible = false;
    return;
  }
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    const len = Math.hypot(x, y, z) || 1;
    normals[i] = x / len;
    normals[i + 1] = y / len;
    normals[i + 2] = z / len;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  mesh.geometry = geometry;
  mesh.visible = true;
  old.dispose();
}

/** Swap a freshly generated surface set into the scene. Owns disposal of the set it replaces. */
function applySurfaceSet(engine: Engine, surface: EarthSurfaceSet): void {
  engine.surface?.dispose();
  engine.surface = surface;

  if (surface.clouds) {
    engine.cloudMaterial.map = surface.clouds;
    engine.cloudMaterial.needsUpdate = true;
  }

  // Continents and ice caps are flat-color polygon meshes; coastline strokes
  // are vector lines. All rebuilt per set so layers stay aligned.
  setSurfaceGeometry(engine.landMesh, surface.land);
  setSurfaceGeometry(engine.iceMesh, surface.ice);
  syncLayerVisibility(engine);

  if (engine.coast) {
    engine.earthMesh.remove(engine.coast);
    engine.coast.geometry.dispose();
    engine.coast = null;
  }
  if (surface.coastline && surface.coastline.length >= 6) {
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(surface.coastline);
    engine.coast = new LineSegments2(geometry, engine.coastMaterial);
    // Segment bounding volumes hug the unit sphere; culling gains nothing.
    engine.coast.frustumCulled = false;
    engine.earthMesh.add(engine.coast);
  }
  engine.dirty = true;
}

/**
 * Kick off procedural surface generation: a coarse preview lands in the scene
 * immediately, then the full-resolution set streams in band-by-band between
 * frames (see earthTexture.ts). All of it runs here in the worker, so none of
 * it touches the main thread.
 */
function startSurfaceJob(engine: Engine): void {
  engine.surfaceJob?.dispose();
  const token = ++surfaceTokenSeq;
  engine.surfaceToken = token;

  const settings = engine.settings;
  const anisotropy = Math.min(4, engine.renderer.getMaxAnisotropy());
  const job = createEarthSurfaceJob(
    settings.earth.textureSeed,
    settings.earth.textureWidth,
    settings.earth.clouds,
    anisotropy,
    (surface) => {
      // The job was superseded (regeneration) between scheduling and delivery.
      if (engine.surfaceToken !== token) {
        surface.dispose();
        return;
      }
      applySurfaceSet(engine, surface);
    },
  );
  engine.surfaceJob = job;
  if (job.done) {
    // Small grids are generated synchronously and already delivered.
    engine.surfaceJob = null;
    return;
  }

  const scheduleStep = () => {
    setTimeout(() => {
      if (engine.surfaceToken !== token) return;
      if (engine.surfaceJob !== job) return;
      if (job.step()) {
        engine.surfaceJob = null;
      } else {
        scheduleStep();
      }
    }, 0);
  };
  scheduleStep();
}

/** Apply palette-driven layer visibility (filled, stroke-only, or hidden). */
function syncLayerVisibility(engine: Engine): void {
  const palette = engine.settings.palette;
  const surface = engine.surface;
  engine.landMesh.visible = palette.land !== null && surface?.land != null;
  engine.iceMesh.visible = palette.ice !== null && surface?.ice != null;
  engine.cloudMesh.visible =
    palette.clouds !== null &&
    engine.settings.earth.clouds &&
    surface?.clouds != null;
  engine.atmosphereMesh.visible =
    palette.atmosphere !== null && engine.settings.earth.atmosphere;
}

/** Push resolved settings into the live scene. Cheap enough to run on every message. */
function applySettings(engine: Engine, settings: ResolvedSettings): void {
  engine.settings = settings;
  engine.dirty = true;

  // Camera: FOV, local view offset (quaternion in the satellite frame) and a
  // far plane that tracks the orbit size.
  const camera = engine.camera;
  const { fovDeg, offsetDeg } = settings.camera;
  let projectionChanged = false;
  if (camera.fov !== fovDeg) {
    camera.fov = fovDeg;
    projectionChanged = true;
  }
  const far =
    settings.trajectory.radius * (1 + settings.trajectory.eccentricity) * 3 +
    10;
  if (Math.abs(camera.far - far) > 1e-3) {
    camera.far = far;
    projectionChanged = true;
  }
  if (projectionChanged) camera.updateProjectionMatrix();
  engine.viewOffset.setFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(offsetDeg.pitch),
      THREE.MathUtils.degToRad(offsetDeg.yaw),
      THREE.MathUtils.degToRad(offsetDeg.roll),
      "XYZ",
    ),
  );

  // Deep space: a flat color in the dark scheme; transparent in the bright
  // scheme so the page background shows through (the renderer has alpha).
  const background = settings.palette.background;
  if (background === null) {
    engine.scene.background = null;
    engine.renderer.setClearAlpha(0);
  } else {
    let bgColor = engine.scene.background as THREE.Color | null;
    if (!bgColor) {
      bgColor = new THREE.Color();
      engine.scene.background = bgColor;
    }
    bgColor.set(background);
    engine.renderer.setClearAlpha(1);
  }

  // Palette: layer colors, then which layers render at all.
  const palette = settings.palette;
  engine.oceanMaterial.color.set(palette.ocean);
  engine.oceanMaterial.specular.set(palette.oceanSpecular);
  engine.landMaterial.color.set(palette.land ?? palette.coastline);
  engine.iceMaterial.color.set(palette.ice ?? palette.coastline);
  engine.coastMaterial.color.set(palette.coastline);
  engine.cloudMaterial.color.set(palette.clouds ?? "#ffffff");
  engine.atmosphere.color.value.set(palette.atmosphere ?? "#000000");

  // Sun + ambient.
  const sunDir = new THREE.Vector3(...settings.lighting.sunDirection);
  if (sunDir.lengthSq() < 1e-9) sunDir.set(1, 0, 0);
  sunDir.normalize();
  engine.sun.position.copy(sunDir).multiplyScalar(10);
  engine.sun.color.set(settings.lighting.sunColor);
  engine.sun.intensity = settings.lighting.sunIntensity;
  engine.ambient.color.set(settings.lighting.ambientColor);
  engine.ambient.intensity = settings.lighting.ambientIntensity;

  // Atmosphere shell tracks the sun direction.
  engine.atmosphere.lightDir.value.copy(sunDir);

  // Axial tilt as a quaternion about world Z, wrapping the spinning meshes.
  engine.earthGroup.quaternion.setFromAxisAngle(
    AXIS_Z,
    THREE.MathUtils.degToRad(settings.earth.axialTiltDeg),
  );
  syncLayerVisibility(engine);

  const pixelRatio = pixelRatioOf(engine);
  if (engine.renderer.getPixelRatio() !== pixelRatio) {
    engine.renderer.setPixelRatio(pixelRatio);
  }

  if (surfaceKeyOf(settings) !== engine.surfaceKey) {
    engine.surfaceKey = surfaceKeyOf(settings);
    startSurfaceJob(engine);
  }
}

/** Match the drawing buffer and the projection to the container's CSS size. */
function resize(
  engine: Engine,
  width: number,
  height: number,
  devicePixelRatio: number,
): void {
  engine.devicePixelRatio = devicePixelRatio;
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const pixelRatio = pixelRatioOf(engine);
  if (engine.renderer.getPixelRatio() !== pixelRatio) {
    engine.renderer.setPixelRatio(pixelRatio);
  }
  engine.renderer.setSize(w, h, false);
  // The projection tracks the true container aspect; the horizon
  // composition stays natural at any window shape (see the framing note).
  engine.camera.aspect = w / h;
  engine.camera.updateProjectionMatrix();
  engine.dirty = true;
}

/** One animation frame: advance the sim, pose the camera, render. */
function frame(engine: Engine, timer: THREE.Timer): void {
  const s = engine.settings;
  const frozen = s.paused || (s.pauseOnReducedMotion && engine.reducedMotion);

  // Always consume the timer delta (clamped so a backgrounded tab doesn't
  // teleport the satellite on return).
  timer.update();
  const dt = Math.min(timer.getDelta(), 0.1);

  // While frozen, only re-render if settings changed since the last frame.
  if (frozen && !engine.dirty) return;

  const sdt = frozen ? 0 : dt * s.speed;
  engine.simTime += sdt;

  // Earth + cloud self-rotation, accumulated as quaternions about the local
  // (tilted) spin axis.
  if (s.earth.rotationPeriodSeconds > 0 && sdt !== 0) {
    const omega = (Math.PI * 2) / s.earth.rotationPeriodSeconds;
    engine.spinDelta.setFromAxisAngle(AXIS_Y, omega * sdt);
    engine.earthSpin.multiply(engine.spinDelta);
    engine.earthMesh.quaternion.copy(engine.earthSpin);
    engine.spinDelta.setFromAxisAngle(
      AXIS_Y,
      omega * sdt * s.earth.cloudSpeedFactor,
    );
    engine.cloudSpin.multiply(engine.spinDelta);
    engine.cloudMesh.quaternion.copy(engine.cloudSpin);
  }

  // Satellite pose: pure function of trajectory + simulated time.
  const state = satelliteStateAt(
    s.trajectory,
    s.orientation,
    engine.simTime,
    engine.state,
  );

  // Attitude: snap on first frame or while frozen (settings edits), otherwise
  // damped slerp toward the target (frame-rate independent).
  if (!engine.attitudeReady || frozen) {
    engine.attitude.copy(state.attitude);
    engine.attitudeReady = true;
  } else {
    const k = 1 - Math.exp(-s.attitudeResponsiveness * dt);
    engine.attitude.slerp(state.attitude, k);
  }

  engine.camera.position.copy(state.position);
  engine.camera.quaternion.copy(engine.attitude).multiply(engine.viewOffset);

  engine.renderer.render(engine.scene, engine.camera);
  engine.dirty = false;
}

export interface SatelliteEngineInit {
  /** The canvas transferred from the main thread; the engine renders into it. */
  canvas: OffscreenCanvas;
  settings: ResolvedSettings;
  /** Container size in CSS pixels. */
  width: number;
  height: number;
  devicePixelRatio: number;
  reducedMotion: boolean;
}

export interface SatelliteEngine {
  /** The backend WebGPURenderer actually initialized. */
  readonly backend: SatelliteBackend;
  /** Push resolved settings into the live scene. */
  applySettings(settings: ResolvedSettings): void;
  /** Match the drawing buffer and the projection to the container's CSS size. */
  resize(width: number, height: number, devicePixelRatio: number): void;
  /** Honor (or stop honoring) the OS reduced-motion preference. */
  setReducedMotion(reducedMotion: boolean): void;
}

/**
 * Build the scene on the transferred canvas and start rendering. Resolves
 * once the renderer is initialized, with the WebGPU backend or with the
 * WebGL 2 fallback WebGPURenderer switches to on its own.
 */
export async function createSatelliteEngine(
  init: SatelliteEngineInit,
): Promise<SatelliteEngine> {
  const renderer = new THREE.WebGPURenderer({
    canvas: init.canvas,
    antialias: true,
    powerPreference: "high-performance",
    // Alpha so the bright scheme can leave deep space transparent.
    alpha: true,
  });
  await renderer.init();

  const width = Math.max(1, init.width);
  const height = Math.max(1, init.height);
  renderer.setPixelRatio(
    Math.min(init.devicePixelRatio || 1, init.settings.maxPixelRatio),
  );
  // The canvas fills the container; the drawing buffer matches it exactly
  // (re-sized by resize()), so pixels are never rescaled. updateStyle stays
  // false: an OffscreenCanvas has no style.
  renderer.setSize(width, height, false);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(
    init.settings.palette.background ?? "#000000",
  );

  const camera = new THREE.PerspectiveCamera(
    init.settings.camera.fovDeg,
    width / height,
    0.01,
    20,
  );

  // Earth: tilt group (quaternion) wrapping the spinning surface + clouds.
  const earthGroup = new THREE.Group();
  scene.add(earthGroup);

  const earthGeometry = new THREE.SphereGeometry(1, 96, 64);
  const oceanMaterial = new THREE.MeshPhongNodeMaterial({
    // GitHub-dark vector palette: blues and darker blues only. The ocean is
    // a pure deep-navy color; continents are polygon meshes layered slightly
    // above (see applySurfaceSet).
    color: 0x0d1b33,
    specular: new THREE.Color(0x2c4a70),
    shininess: 28,
  });
  const earthMesh = new THREE.Mesh(earthGeometry, oceanMaterial);
  earthGroup.add(earthMesh);

  // Flat-color polygon layers: land and ice caps (geometry arrives from the
  // surface job; hidden until then).
  const landMaterial = new THREE.MeshLambertNodeMaterial({ color: 0x2c5d9b });
  const iceMaterial = new THREE.MeshLambertNodeMaterial({ color: 0xa8cdf0 });
  const landMesh = new THREE.Mesh(new THREE.BufferGeometry(), landMaterial);
  const iceMesh = new THREE.Mesh(new THREE.BufferGeometry(), iceMaterial);
  landMesh.visible = false;
  iceMesh.visible = false;
  // Children of the ocean sphere so they inherit its spin quaternion.
  earthMesh.add(landMesh, iceMesh);

  const cloudGeometry = new THREE.SphereGeometry(1.008, 64, 48);
  const cloudMaterial = new THREE.MeshLambertNodeMaterial({
    // Pale blue wisps, kept faint so they never blanket the globe.
    color: 0xb8cfe2,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
  });
  const cloudMesh = new THREE.Mesh(cloudGeometry, cloudMaterial);
  cloudMesh.visible = false;
  earthGroup.add(cloudMesh);

  // Screen-space-wide vector strokes for the coastlines (fat lines, since
  // raw line primitives are stuck at 1px). The node material takes its
  // resolution from the viewport on every render.
  const coastMaterial = new THREE.Line2NodeMaterial({
    // GitHub link blue strokes.
    color: 0x79c0ff,
    linewidth: 1.25,
    // Alpha-to-coverage dithers the round endcap of every segment, which
    // reads as a dotted line; hard caps on the MSAA target stay solid.
    alphaToCoverage: false,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  });

  const atmosphere = createAtmosphere();
  const atmosphereGeometry = new THREE.SphereGeometry(1.03, 64, 48);
  const atmosphereMesh = new THREE.Mesh(
    atmosphereGeometry,
    atmosphere.material,
  );
  scene.add(atmosphereMesh);

  const sun = new THREE.DirectionalLight(0xffffff, 1.35);
  scene.add(sun);
  const ambient = new THREE.AmbientLight(0x30405f, 1.1);
  scene.add(ambient);

  const engine: Engine = {
    renderer,
    scene,
    camera,
    earthGroup,
    earthMesh,
    oceanMaterial,
    landMesh,
    landMaterial,
    iceMesh,
    iceMaterial,
    cloudMesh,
    cloudMaterial,
    coast: null,
    coastMaterial,
    atmosphereMesh,
    atmosphere,
    sun,
    ambient,
    settings: init.settings,
    devicePixelRatio: init.devicePixelRatio,
    surface: null,
    surfaceKey: "",
    surfaceJob: null,
    surfaceToken: 0,
    simTime: 0,
    earthSpin: new THREE.Quaternion(),
    cloudSpin: new THREE.Quaternion(),
    spinDelta: new THREE.Quaternion(),
    attitude: new THREE.Quaternion(),
    attitudeReady: false,
    viewOffset: new THREE.Quaternion(),
    state: createSatelliteState(),
    reducedMotion: init.reducedMotion,
    dirty: true,
  };
  applySettings(engine, init.settings);

  const timer = new THREE.Timer();
  // Frames come from the worker's own requestAnimationFrame through three's
  // loop: they stop while the page is hidden, and frame() clamps the delta.
  void renderer.setAnimationLoop(() => frame(engine, timer));

  return {
    backend:
      (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true
        ? "webgpu"
        : "webgl2",
    applySettings: (settings) => applySettings(engine, settings),
    resize: (nextWidth, nextHeight, devicePixelRatio) =>
      resize(engine, nextWidth, nextHeight, devicePixelRatio),
    setReducedMotion: (reducedMotion) => {
      engine.reducedMotion = reducedMotion;
      engine.dirty = true;
    },
  };
}
