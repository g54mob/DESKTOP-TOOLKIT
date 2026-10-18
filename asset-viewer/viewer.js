/* global BABYLON */

/**
 * viewer.js -- the Babylon half of the app.
 *
 * Two things in here are load-bearing and should not be "tidied up":
 *
 * 1. The scene stays LEFT-HANDED (Babylon's default), because Unity is
 *    left-handed. The glTF loader compensates by parenting everything under a
 *    "__root__" node carrying rotation [0,1,0,0] and scale [1,1,-1] -- which
 *    is algebraically the same X-flip Unity's own importer applies. So what
 *    you see here is what Unity will show. NEVER write to __root__'s
 *    rotation/rotationQuaternion/scaling: doing so silently destroys the
 *    handedness conversion. Framing therefore moves the CAMERA, never the root.
 *
 * 2. Rendering is on demand. A frame is drawn only when something actually
 *    changed, so an idle window costs essentially no GPU -- the same feel as
 *    the stock Windows 3D viewer rather than a game loop pinning a core.
 */

/* The ONE way renderer-side code reads theme colours: the palette lives in
   theme.json, applied to :root by theme-bootstrap.js before either script
   runs, so getComputedStyle answers every token. A missing token is logged
   once and falls back to neutral grey rather than silently going black. */
const __themeMissing = new Set();
function themeVar(name) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!v) {
    if (!__themeMissing.has(name)) {
      __themeMissing.add(name);
      console.error("[AssetViewer] theme token missing: " + name);
    }
    return "#808080";
  }
  return v;
}

/* "#rrggbb" -> "r,g,b" for canvas rgba() concatenation. Babylon callers use
   Color3.FromHexString on the raw token instead. */
function themeRgb(name) {
  const hex = themeVar(name);
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return "128,128,128";
  return parseInt(m[1], 16) + "," + parseInt(m[2], 16) + "," + parseInt(m[3], 16);
}

// Wrapped in an IIFE because these are classic <script> tags sharing one
// global scope: a bare `class Viewer` here would collide with renderer.js
// pulling the same name off window.AssetViewer3D.
(function () {
"use strict";

const WIRE_COLOR = BABYLON.Color3.FromHexString(themeVar("--wire"));
// Mid-grey rather than near-white. A bright clay blows out against the dark
// viewport and flattens the shading that makes form readable -- roughly the
// 0.8 neutral Blender's Workbench uses, brought down for this darker theme.
const CLAY_COLOR = BABYLON.Color3.FromHexString(themeVar("--clay"));
// Blender's Face Orientation convention: cool = front, hot = back.
const FACE_FRONT = BABYLON.Color3.FromHexString(themeVar("--face-front"));
const FACE_BACK = BABYLON.Color3.FromHexString(themeVar("--face-back"));

// Above this, building a wireframe twin of every mesh costs more than it is
// worth up front, so the twins are created lazily only when a wire mode is
// actually selected.
const HEAVY_TRIANGLES = 300000;

// Fly speed is derived from the asset rather than fixed, because this corpus
// spans an 8 cm espresso disc and a 12 m level in the same folder. A single
// m/s figure cannot serve both: it either rockets past the small part or
// crawls through the big one. Scaling so that crossing the LONGEST dimension
// takes a constant few seconds makes every asset feel the same to fly.
const FLY_CROSS_SECONDS = 4;

// Single-pass face-orientation shader. Two draw passes with flipped culling
// would double the cost on an 800k-triangle scene; one pass gives the same
// picture, and re-flipping the normal for back faces keeps the shading
// readable instead of black.
BABYLON.Effect.ShadersStore.faceOrientVertexShader = [
  "precision highp float;",
  "attribute vec3 position;",
  "attribute vec3 normal;",
  "uniform mat4 world;",
  "uniform mat4 worldViewProjection;",
  "varying vec3 vNormalW;",
  "varying vec3 vPositionW;",
  "void main(void) {",
  "  vec4 wp = world * vec4(position, 1.0);",
  "  vPositionW = wp.xyz;",
  "  vNormalW = normalize(mat3(world) * normal);",
  "  gl_Position = worldViewProjection * vec4(position, 1.0);",
  "}",
].join("\n");

// Front/back is decided by the SHADING NORMAL against the view vector, not by
// gl_FrontFacing. Winding is unreliable here: the glTF loader mirrors the scene
// with a -1 Z scale on __root__, which reverses triangle winding, and Babylon
// compensates through material sideOrientation -- a compensation that is lost
// the moment we swap in our own material. Normal-vs-view is immune to all of
// that, and it answers the question actually being asked: is this surface's
// normal pointing at me, or am I looking at its back?
BABYLON.Effect.ShadersStore.faceOrientFragmentShader = [
  "precision highp float;",
  "varying vec3 vNormalW;",
  "varying vec3 vPositionW;",
  "uniform vec3 frontColor;",
  "uniform vec3 backColor;",
  "uniform vec3 lightDir;",
  "uniform vec3 cameraPosition;",
  "void main(void) {",
  "  vec3 n = normalize(vNormalW);",
  "  vec3 v = normalize(cameraPosition - vPositionW);",
  "  bool front = dot(n, v) > 0.0;",
  "  vec3 shadeN = front ? n : -n;",
  "  float d = max(dot(shadeN, -normalize(lightDir)), 0.0);",
  "  vec3 base = front ? frontColor : backColor;",
  "  gl_FragColor = vec4(base * (0.35 + 0.65 * d), 1.0);",
  "}",
].join("\n");

class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.engine = new BABYLON.Engine(canvas, true, {
      preserveDrawingBuffer: true,
      stencil: true,
      antialias: true,
    });

    this.scene = new BABYLON.Scene(this.engine);
    // Left-handed on purpose -- see the header note.
    this.scene.useRightHandedSystem = false;
    this.scene.clearColor = BABYLON.Color4.FromHexString(themeVar("--viewport") + "ff");
    this.buildBackdrop();

    this.camera = new BABYLON.ArcRotateCamera(
      "cam",
      -Math.PI / 4,
      Math.PI / 3,
      4,
      BABYLON.Vector3.Zero(),
      this.scene
    );
    this.camera.attachControl(canvas, true);
    // The arrow keys walk the library (renderer.js). Left attached, Babylon's
    // keyboard input would also orbit the camera whenever the canvas had focus,
    // so one key press did two unrelated things.
    this.camera.inputs.removeByType("ArcRotateCameraKeyboardMoveInput");
    this.camera.wheelDeltaPercentage = 0.02;
    this.camera.pinchDeltaPercentage = 0.02;
    this.camera.panningSensibility = 400;
    // Unity's SceneView mapping: middle-drag pans, right-drag is flythrough.
    // Babylon defaults panning to the RIGHT button, which would fight the fly
    // controls for the same gesture, so panning is moved to middle.
    if (this.camera.inputs.attached.pointers) {
      this.camera.inputs.attached.pointers.panningMouseButton = 1;
      // Babylon's pointer input claims buttons [0,1,2] for orbiting. Left
      // unchanged, right-drag would orbit the camera at the same time as the
      // fly controls translate it -- measured as the camera covering 5.3 m in
      // a second at 3 m/s, along a path only 67% aligned with forward. Right
      // belongs to flythrough alone.
      this.camera.inputs.attached.pointers.buttons = [0, 1];
    }
    this.camera.lowerRadiusLimit = 0.001;
    this.camera.minZ = 0.001;
    this.camera.useBouncingBehavior = false;

    // Studio lighting, Workbench-style: the lights are NOT part of the scene
    // being inspected and they FOLLOW THE CAMERA (Blender's default). A fixed
    // world-space rig leaves whole faces of an asset in blackness depending on
    // which way you orbit, which on a dark background is indistinguishable
    // from missing geometry -- the exact confusion this viewer exists to avoid.
    // Ambient is deliberately LOW. A strong hemispheric term lights every
    // surface towards the same value, and that is what made a clay render of a
    // mechanical part read as a flat grey blob with a silhouette: a top face, a
    // front face and a shaft all landed within a few percent luminance. Form is
    // carried by the directional rig below; ambient only stops the shadow side
    // going black.
    this.hemi = new BABYLON.HemisphericLight("hemi", new BABYLON.Vector3(0.2, 1, 0.1), this.scene);
    this.hemi.intensity = 0.34;
    this.hemi.groundColor = BABYLON.Color3.FromHexString(themeVar("--hemi-ground"));

    // Three-point rig, all of it camera-relative (see updateStudioLights).
    // Key high and well off to one side so faces at different angles get
    // genuinely different values; fill from the opposite side at a third of the
    // key so the dark side stays readable without flattening; rim from behind
    // to separate the silhouette from the backdrop.
    this.keyLight = new BABYLON.DirectionalLight("key", new BABYLON.Vector3(-0.6, -1, 0.7), this.scene);
    this.keyLight.intensity = 1.0;
    this.fillLight = new BABYLON.DirectionalLight("fill", new BABYLON.Vector3(0.7, -0.4, 0.6), this.scene);
    this.fillLight.intensity = 0.32;
    this.rimLight = new BABYLON.DirectionalLight("rim", new BABYLON.Vector3(0.8, -0.3, -0.6), this.scene);
    this.rimLight.intensity = 0.5;

    // Shared materials -- flagged so the per-asset teardown leaves them alone.
    this.wireMat = new BABYLON.StandardMaterial("wireMat", this.scene);
    this.wireMat.wireframe = true;
    this.wireMat.disableLighting = true;
    this.wireMat.emissiveColor = WIRE_COLOR;
    this.wireMat.diffuseColor = BABYLON.Color3.Black();
    this.wireMat.specularColor = BABYLON.Color3.Black();
    // Pull the overlay a hair toward the camera so it does not z-fight the
    // shaded surface it sits on.
    this.wireMat.zOffset = -2;
    this.wireMat.zOffsetUnits = -4;
    // MUST be two-sided. StandardMaterial defaults backFaceCulling to true, so
    // a wireframe twin silently drops every back-facing edge while the shaded
    // surface beneath it (which is two-sided) keeps drawing -- the overlay then
    // looks torn and patchy on exactly the geometry that renders fine. The glTF
    // loader also parents everything under a __root__ scaled -1 on Z, so the
    // winding is mirrored and the culled half is the half you wanted.
    this.wireMat.backFaceCulling = false;
    this.wireMat.__shared = true;

    this.clayMat = new BABYLON.StandardMaterial("clayMat", this.scene);
    this.clayMat.diffuseColor = CLAY_COLOR;
    // A little more specular than a matte clay would have: a moving highlight
    // is what tells you a surface is curved rather than faceted, and on a
    // mechanical part that is half the reason to look at it in clay at all.
    this.clayMat.specularColor = BABYLON.Color3.FromHexString(themeVar("--clay-spec"));
    this.clayMat.specularPower = 44;
    this.clayMat.backFaceCulling = false;
    this.clayMat.twoSidedLighting = true;
    this.clayMat.__shared = true;

    this.faceMat = new BABYLON.ShaderMaterial(
      "faceOrient",
      this.scene,
      "faceOrient",
      {
        attributes: ["position", "normal"],
        uniforms: [
          "world", "worldViewProjection", "frontColor", "backColor",
          "lightDir", "cameraPosition",
        ],
      }
    );
    this.faceMat.backFaceCulling = false;
    this.faceMat.setColor3("frontColor", FACE_FRONT);
    this.faceMat.setColor3("backColor", FACE_BACK);
    this.faceMat.setVector3("lightDir", new BABYLON.Vector3(-0.6, -1, 0.7));
    this.faceMat.__shared = true;

    this.container = null;
    this.shadedMeshes = [];
    this.wireMeshes = [];
    this.originalMaterials = new Map();
    this.originalVertexColor = new Map();
    this.helpers = [];

    this.mode = "shadedWire"; // shaded | wireframe | shadedWire
    // Blender's Workbench engine models this as a "color_type" selector
    // (MATERIAL / OBJECT / RANDOM / VERTEX / SINGLE) that is independent of
    // the file's own materials. That separation is the whole reason its Solid
    // mode never fails to show geometry, so it is copied here:
    //   single | material | attribute | random | orientation
    this.colorMode = "single";
    this.randomMaterials = new Map();

    // -- Unity SceneView flythrough state ------------------------------------
    this.flySpeed = 3;      // metres per second, constant (not acceleration)
    this.flying = false;
    this.onFlyChange = null;
    this._keys = new Set();
    this._flyLastTime = 0;
    this.showGrid = true;
    this.showBounds = false;
    this.bounds = null;

    // -- Projection ----------------------------------------------------------
    // Orthographic is not decoration: a perspective view cannot be measured
    // off, because two equal lengths at different depths cover different
    // numbers of pixels. Ortho is what makes the scale bar and the front/top
    // views honest, which is why every DCC tool offers it.
    this.projection = "perspective";

    // -- Measuring -----------------------------------------------------------
    this.measureMode = false;
    this.measureSnap = true;
    this.measurements = [];   // [{ a, b }] in world space
    this.pendingPoint = null; // first click of the pair
    this.hoverPoint = null;   // live cursor point while a pair is open
    this.measureHelpers = [];
    this.onMeasureChange = null;
    this.onGridChange = null;

    // -- On-demand rendering -------------------------------------------------
    this._framesLeft = 0;
    this.engine.runRenderLoop(() => {
      // Shader effects compile asynchronously, and a mesh whose effect is not
      // ready yet is silently SKIPPED for that frame. A naive on-demand loop
      // therefore has a race it always loses on a big asset: assign a new
      // material, draw the two requested frames while the effect is still
      // compiling, stop -- and leave a permanently half-drawn scene on screen,
      // which looks exactly like missing geometry. Keep pumping frames until
      // the scene reports everything is ready.
      if (!this.scene.isReady()) {
        this._framesLeft = Math.max(this._framesLeft, 2);
      }
      // Flying is continuous motion, so it opts out of on-demand rendering
      // for as long as the right button is held.
      if (this.flying) {
        this.updateFly();
        this._framesLeft = Math.max(this._framesLeft, 2);
      }
      if (this._framesLeft <= 0) return;
      this._framesLeft--;
      this.scene.render();
    });

    // Anything that wants to draw a 2D annotation over the viewport (measure
    // labels, the axis gizmo, the scale bar) has to redraw exactly when the
    // scene does, or the overlay lags the geometry it is labelling by a frame.
    this.onAfterRender = null;
    this.scene.onAfterRenderObservable.add(() => {
      if (this.onAfterRender) this.onAfterRender();
    });

    const nudge = () => {
      // The depth range has to track the camera, not the model -- see
      // updateDepthRange for why a model-derived near plane is a trap.
      this.updateDepthRange();
      this.updateOrtho();
      this.updateStudioLights();
      this.scheduleGridRefresh();
      this.requestRender(2);
    };
    this.camera.onViewMatrixChangedObservable.add(nudge);
    for (const evt of ["pointerdown", "pointermove", "pointerup", "wheel"]) {
      canvas.addEventListener(evt, nudge, { passive: true });
    }

    this._onResize = () => {
      this.engine.resize();
      this.updateOrtho();
      this.scheduleGridRefresh();
      this.requestRender(2);
    };
    window.addEventListener("resize", this._onResize);

    // CRITICAL: the canvas box changes without the WINDOW changing.
    //
    // The HUD under the viewport is content-sized, so selecting an asset with
    // more warning rows makes it taller and the canvas shorter -- no resize
    // event, no engine.resize(). Babylon then keeps rendering into a backing
    // store with the OLD aspect ratio, and the browser stretches that buffer
    // into the new box: measured at 1203x620 drawn into 1203x522, an 18.8%
    // horizontal stretch. A 75 cm gear renders 89 cm wide, circular flanges
    // become ellipses, and the scale bar -- derived from the vertical field --
    // under-reads by the same 18.8%, which makes every "measurable" ortho view
    // a lie. Watching the element itself is the only correct trigger.
    if (typeof ResizeObserver === "function") {
      this._resizeObserver = new ResizeObserver(() => this._onResize());
      this._resizeObserver.observe(canvas);
    }

    this.setupFlyControls();
    this.setupMeasureControls();
    this.requestRender(3);
  }

  /**
   * Vertical gradient backdrop.
   *
   * A flat clear colour is the single biggest reason a viewport reads as
   * "programmer art": every silhouette meets the same value, so nothing has a
   * horizon to sit against. A 4x256 DynamicTexture on a background Layer costs
   * one quad and gives a dark floor rising to a lighter sky, which separates
   * the model from the void and makes the fading grid land somewhere.
   */
  buildBackdrop() {
    const tex = new BABYLON.DynamicTexture("bg", { width: 4, height: 256 }, this.scene, false);
    const ctx = tex.getContext();
    const grad = ctx.createLinearGradient(0, 0, 0, 256);
    // Top (sky) to bottom (floor). Cool and desaturated so asset colour, not
    // the backdrop, is what the eye grades.
    grad.addColorStop(0, themeVar("--backdrop-1"));
    grad.addColorStop(0.55, themeVar("--backdrop-2"));
    grad.addColorStop(1, themeVar("--backdrop-3"));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4, 256);
    tex.update();
    tex.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;

    const layer = new BABYLON.Layer("backdrop", null, this.scene, true);
    layer.texture = tex;
    this.backdrop = layer;
  }

  // -- Projection --------------------------------------------------------------

  setProjection(mode) {
    this.projection = mode === "ortho" ? "ortho" : "perspective";
    this.camera.mode =
      this.projection === "ortho"
        ? BABYLON.Camera.ORTHOGRAPHIC_CAMERA
        : BABYLON.Camera.PERSPECTIVE_CAMERA;
    this.updateOrtho();
    this.updateDepthRange();
    this.requestRender(2);
    return this.projection;
  }

  /**
   * Orthographic has no FOV, so "zoom" has to be re-expressed as a half-height
   * in world units -- derived from the orbit radius so the wheel, the view
   * presets and Frame all keep working unchanged. Aspect comes from the render
   * size, not the CSS size, so a resize cannot stretch the picture.
   */
  updateOrtho() {
    if (this.projection !== "ortho") return;
    const cam = this.camera;
    const w = this.engine.getRenderWidth() || 1;
    const h = this.engine.getRenderHeight() || 1;
    // tan(fov/2) * radius is exactly the perspective camera's visible
    // half-height at the pivot, so toggling projection keeps the subject the
    // same size instead of jumping -- and Frame needs no separate ortho path.
    const halfH = Math.max((cam.radius || 1) * Math.tan((cam.fov || 0.8) / 2), 1e-4);
    const halfW = halfH * (w / h);
    cam.orthoTop = halfH;
    cam.orthoBottom = -halfH;
    cam.orthoLeft = -halfW;
    cam.orthoRight = halfW;
  }

  // -- Measuring ---------------------------------------------------------------
  //
  // Click a surface point, click a second one, read the distance. The pair is
  // kept in WORLD space so the readout is in the same metres the HUD and the
  // exporter talk about, and every measurement stays valid while you orbit.
  //
  // Left-drag still orbits: a measurement point is placed on a CLICK (down and
  // up within a few pixels), which is the convention every DCC tool uses. Any
  // other rule would either steal orbiting or drop points while you look
  // around the thing you are trying to measure.

  setupMeasureControls() {
    const canvas = this.canvas;
    let downX = 0;
    let downY = 0;
    let downButton = -1;

    canvas.addEventListener("pointerdown", (e) => {
      downX = e.clientX;
      downY = e.clientY;
      downButton = e.button;
    });

    canvas.addEventListener("pointerup", (e) => {
      if (!this.measureMode || downButton !== 0 || e.button !== 0) return;
      if (Math.abs(e.clientX - downX) > 4 || Math.abs(e.clientY - downY) > 4) return;
      this.placeMeasurePoint(e.offsetX, e.offsetY);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!this.measureMode || !this.pendingPoint) return;
      const hit = this.pickPoint(e.offsetX, e.offsetY);
      this.hoverPoint = hit ? hit.point : null;
      this.rebuildMeasureVisuals();
      if (this.onMeasureChange) this.onMeasureChange();
    });
  }

  setMeasureMode(on) {
    this.measureMode = !!on;
    if (!this.measureMode) {
      this.pendingPoint = null;
      this.hoverPoint = null;
    }
    // In pure wireframe the shaded meshes are disabled, and Babylon will not
    // pick a disabled mesh -- so the twins have to become pickable or the
    // ruler silently stops working in exactly the mode you reach for when you
    // want to see the edges you are measuring to.
    this.syncPickability();
    this.rebuildMeasureVisuals();
    this.canvas.style.cursor = this.measureMode ? "crosshair" : "";
    if (this.onMeasureChange) this.onMeasureChange();
    return this.measureMode;
  }

  setMeasureSnap(on) {
    this.measureSnap = !!on;
    if (this.onMeasureChange) this.onMeasureChange();
    return this.measureSnap;
  }

  syncPickability() {
    const wireOnly = this.mode === "wireframe";
    for (const m of this.wireMeshes) m.isPickable = this.measureMode && wireOnly;
  }

  /** Surface point under the cursor, snapped to the nearest vertex if asked. */
  pickPoint(x, y) {
    const hit = this.scene.pick(x, y, (m) => m.isPickable && m.isEnabled());
    if (!hit || !hit.hit || !hit.pickedPoint) return null;
    const point = hit.pickedPoint.clone();
    if (!this.measureSnap) return { point, snapped: false };

    const snapped = this.snapToVertex(hit);
    return snapped ? { point: snapped, snapped: true } : { point, snapped: false };
  }

  /**
   * Snap to the nearest corner of the picked triangle.
   *
   * Measuring a part by eye off a shaded surface is worthless -- you want the
   * edge, the bolt hole, the corner. The picked facet already tells us which
   * three vertices are candidates, so this is three distance tests, not a
   * spatial search over the whole mesh.
   */
  snapToVertex(hit) {
    const mesh = hit.pickedMesh;
    if (!mesh || hit.faceId === undefined || hit.faceId < 0) return null;
    const indices = mesh.getIndices();
    const positions = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind);
    if (!indices || !positions) return null;

    const world = mesh.getWorldMatrix();
    let best = null;
    let bestDist = Infinity;
    for (let k = 0; k < 3; k++) {
      const vi = indices[hit.faceId * 3 + k];
      if (vi === undefined) continue;
      const local = new BABYLON.Vector3(
        positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]
      );
      const p = BABYLON.Vector3.TransformCoordinates(local, world);
      const d = BABYLON.Vector3.DistanceSquared(p, hit.pickedPoint);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  placeMeasurePoint(x, y) {
    const hit = this.pickPoint(x, y);
    if (!hit) return null;
    if (!this.pendingPoint) {
      this.pendingPoint = hit.point;
      this.hoverPoint = hit.point.clone();
    } else {
      this.measurements.push({ a: this.pendingPoint, b: hit.point });
      this.pendingPoint = null;
      this.hoverPoint = null;
    }
    this.rebuildMeasureVisuals();
    if (this.onMeasureChange) this.onMeasureChange();
    return hit.point;
  }

  clearMeasurements() {
    this.measurements = [];
    this.pendingPoint = null;
    this.hoverPoint = null;
    this.rebuildMeasureVisuals();
    if (this.onMeasureChange) this.onMeasureChange();
  }

  undoMeasurement() {
    if (this.pendingPoint) this.pendingPoint = null;
    else this.measurements.pop();
    this.hoverPoint = null;
    this.rebuildMeasureVisuals();
    if (this.onMeasureChange) this.onMeasureChange();
  }

  /**
   * Rebuild the 3D part of the annotation: the direct span plus an axis-aligned
   * staircase from a to b, drawn in the X/Y/Z axis colours so the per-axis
   * deltas are readable as geometry instead of only as numbers.
   *
   * Everything goes in rendering group 1, which Babylon clears the depth buffer
   * for, so the ruler is never buried inside the surface it measures.
   */
  rebuildMeasureVisuals() {
    for (const h of this.measureHelpers) h.dispose(false, true);
    this.measureHelpers = [];

    const pairs = this.measurements.slice();
    if (this.pendingPoint && this.hoverPoint) {
      pairs.push({ a: this.pendingPoint, b: this.hoverPoint, live: true });
    }
    if (!pairs.length) {
      this.requestRender(2);
      return;
    }

    const spans = [];
    const legsX = [];
    const legsY = [];
    const legsZ = [];
    for (const p of pairs) {
      spans.push([p.a, p.b]);
      const c1 = new BABYLON.Vector3(p.b.x, p.a.y, p.a.z);
      const c2 = new BABYLON.Vector3(p.b.x, p.b.y, p.a.z);
      legsX.push([p.a, c1]);
      legsY.push([c1, c2]);
      legsZ.push([c2, p.b]);
    }

    const add = (lines, color, alpha) => {
      const mesh = BABYLON.MeshBuilder.CreateLineSystem("measure", { lines }, this.scene);
      mesh.color = color;
      mesh.alpha = alpha;
      mesh.isPickable = false;
      mesh.renderingGroupId = 1;
      this.measureHelpers.push(mesh);
    };

    add(legsX, BABYLON.Color3.FromHexString(themeVar("--measure-x")), 0.55);
    add(legsY, BABYLON.Color3.FromHexString(themeVar("--measure-y")), 0.55);
    add(legsZ, BABYLON.Color3.FromHexString(themeVar("--measure-z")), 0.55);
    add(spans, BABYLON.Color3.FromHexString(themeVar("--measure-span")), 1);

    this.requestRender(2);
  }

  /** Measurement readouts, worst-to-best ordered by nothing -- newest last. */
  measurementList() {
    return this.measurements.map((m) => ({
      a: m.a,
      b: m.b,
      distance: BABYLON.Vector3.Distance(m.a, m.b),
      dx: Math.abs(m.b.x - m.a.x),
      dy: Math.abs(m.b.y - m.a.y),
      dz: Math.abs(m.b.z - m.a.z),
    }));
  }

  // -- Screen-space helpers ----------------------------------------------------

  /**
   * World width the viewport currently covers at the pivot depth. The grid's
   * spacing and the scale bar are both derived from this, so they can never
   * disagree about how big a metre is on screen.
   */
  visibleWorldWidth() {
    const w = this.canvas.clientWidth || this.engine.getRenderWidth() || 1;
    return Math.max(this.worldPerPixel(this.camera.target) * w, 1e-6);
  }

  /** World units per device-independent pixel, at a given world point. */
  worldPerPixel(atPoint) {
    const h = this.canvas.clientHeight || this.engine.getRenderHeight() || 1;
    if (this.projection === "ortho") {
      return ((this.camera.orthoTop || 1) * 2) / h;
    }
    const dist = atPoint
      ? BABYLON.Vector3.Distance(this.camera.position, atPoint)
      : this.camera.radius || 1;
    return (2 * Math.tan((this.camera.fov || 0.8) / 2) * dist) / h;
  }

  /**
   * World point to CSS pixels inside the canvas, or null when it is behind the
   * camera. Behind-camera points MUST be rejected: Project happily returns a
   * mirrored on-screen position for them, which puts a measurement label on
   * the opposite side of the viewport from the thing it belongs to.
   */
  projectToScreen(v) {
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const toward = v.subtract(this.camera.position);
    const fwd = this.camera.target.subtract(this.camera.position);
    if (fwd.lengthSquared() > 1e-12 && BABYLON.Vector3.Dot(toward, fwd) <= 0) return null;

    const p = BABYLON.Vector3.Project(
      v,
      BABYLON.Matrix.Identity(),
      this.scene.getTransformMatrix(),
      new BABYLON.Viewport(0, 0, w, h)
    );
    return { x: p.x, y: p.y };
  }

  /** Camera basis in screen terms, for the corner axis gizmo. */
  gizmoAxes() {
    const view = this.scene.getViewMatrix();
    const out = {};
    const axes = {
      x: new BABYLON.Vector3(1, 0, 0),
      y: new BABYLON.Vector3(0, 1, 0),
      z: new BABYLON.Vector3(0, 0, 1),
    };
    for (const key of Object.keys(axes)) {
      const v = BABYLON.Vector3.TransformNormal(axes[key], view);
      // Screen Y grows downward, view-space Y grows up.
      out[key] = { x: v.x, y: -v.y, depth: v.z };
    }
    return out;
  }

  // -- Capture -----------------------------------------------------------------

  /**
   * Render one clean frame and hand back a PNG data URL. Used for the viewport
   * capture and the contact sheet; the DOM overlays are deliberately NOT in it,
   * because what a reviewer wants to look at is the asset, not the chrome.
   */
  async capture(size) {
    await this.scene.whenReadyAsync();
    const width = Math.max(64, Math.round((size && size.width) || this.engine.getRenderWidth()));
    const height = Math.max(64, Math.round((size && size.height) || this.engine.getRenderHeight()));
    try {
      const url = await BABYLON.Tools.CreateScreenshotUsingRenderTargetAsync(
        this.engine, this.camera, { width, height }, undefined, "image/png", 1, true
      );
      if (typeof url === "string" && url.startsWith("data:image/png")) return url;
    } catch (err) {
      console.warn("[AssetViewer] render-target capture failed:", err && err.message);
    }
    // Fallback: the live canvas. preserveDrawingBuffer is on, so this is valid
    // outside a render call -- but only after a fresh frame.
    this.scene.render();
    return this.canvas.toDataURL("image/png");
  }

  // -- Unity SceneView flythrough ---------------------------------------------
  //
  // Hold RIGHT MOUSE inside the viewport: the mouse steers and WASD flies, at
  // a constant velocity rather than an accelerating one. Q/E drop and rise,
  // Shift is the usual sprint, and the wheel trims speed while held -- the
  // same muscle memory as Unity's scene view.
  //
  // This drives the existing ArcRotateCamera rather than swapping in a
  // FreeCamera, so framing, the depth-range logic and the view presets all
  // keep working. Two consequences follow from that choice:
  //   - Moving the pivot moves the camera, because ArcRotate derives its
  //     position as target + radius * dir. Translation is therefore applied
  //     to the target.
  //   - Steering must NOT orbit. Changing alpha/beta alone would swing the
  //     camera around the pivot; instead the position is pinned and the
  //     target is re-anchored behind the new view direction, which rotates
  //     the camera in place the way a first-person look does.

  setupFlyControls() {
    const canvas = this.canvas;

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button === 2) this.startFly();
    });
    window.addEventListener("pointerup", (e) => {
      if (e.button === 2) this.stopFly();
    });

    // Pointer lock is an ENHANCEMENT, never a requirement. If the request is
    // refused -- no user activation, a policy block, a platform quirk -- fly
    // mode must still work, just bounded by the window edge. Exiting on every
    // pointerlockchange would abort the flight the instant the request failed
    // and leave right-drag silently doing nothing.
    this._onPointerLockChange = () => {
      if (document.pointerLockElement === canvas) {
        this._lockAcquired = true;
        return;
      }
      // Only a lock we actually held and then lost (Esc) ends the flight.
      if (this.flying && this._lockAcquired) this.stopFly();
    };
    document.addEventListener("pointerlockchange", this._onPointerLockChange);

    this._onMouseMove = (e) => {
      if (!this.flying) return;
      this.applyLook(e.movementX || 0, e.movementY || 0);
    };
    document.addEventListener("mousemove", this._onMouseMove);

    this._onKeyDown = (e) => {
      if (!this.flying) return;
      this._keys.add(e.code);
      // Swallow keys we consume so they cannot also trigger UI shortcuts.
      if (/^(Key[WASDQE]|ShiftLeft|ShiftRight)$/.test(e.code)) e.preventDefault();
    };
    this._onKeyUp = (e) => this._keys.delete(e.code);
    window.addEventListener("keydown", this._onKeyDown);
    window.addEventListener("keyup", this._onKeyUp);

    // Wheel trims fly speed while held, exactly like Unity's scene view.
    canvas.addEventListener(
      "wheel",
      (e) => {
        if (!this.flying) return;
        e.preventDefault();
        e.stopPropagation();
        this.setFlySpeed(this.flySpeed * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
      },
      { passive: false, capture: true }
    );
  }

  startFly() {
    if (this.flying) return;
    this.flying = true;
    this._keys.clear();
    this._lockAcquired = false;
    this._flyLastTime = performance.now();

    // Collapse the orbit pivot onto the camera.
    //
    // ArcRotateCamera always rotates ABOUT ITS TARGET. After framing an asset
    // the target sits a full radius ahead -- measured at 70 m on the merged
    // scenes -- so changing alpha/beta swings the camera along a 70 m arc.
    // Pinning the position per-event hides that for a single event, but any
    // residual inertia or rounding is amplified by the radius, and it reads
    // as orbiting the model instead of turning your head.
    //
    // Moving the pivot to arm's length directly in front of the camera, while
    // leaving the position and view direction untouched, turns the same
    // rotation into a first-person look.
    const cam = this.camera;
    const toTarget = cam.target.subtract(cam.position);
    if (toTarget.lengthSquared() > 1e-12) {
      this._savedRadius = cam.radius;
      const pos = cam.position.clone();
      const fwd = toTarget.normalize();
      const r = Math.max(0.25, (this._depthSpan || 10) * 0.01);
      cam.radius = r;
      // position = target - radius * fwd, so target = position + radius * fwd.
      cam.target.copyFrom(pos.add(fwd.scale(r)));
    }
    // Pointer lock gives unbounded mouse travel; without it a look stops dead
    // at the window edge.
    if (this.canvas.requestPointerLock) {
      const r = this.canvas.requestPointerLock();
      if (r && typeof r.catch === "function") r.catch(() => {});
    }
    if (this.onFlyChange) this.onFlyChange(true);
    this.requestRender(2);
  }

  stopFly() {
    if (!this.flying) return;
    this.flying = false;
    this._keys.clear();

    // Restore the orbit distance so wheel zoom and orbit feel normal again,
    // keeping the camera exactly where the flight left it.
    const cam = this.camera;
    const toTarget = cam.target.subtract(cam.position);
    if (this._savedRadius && toTarget.lengthSquared() > 1e-12) {
      const pos = cam.position.clone();
      const fwd = toTarget.normalize();
      cam.radius = this._savedRadius;
      cam.target.copyFrom(pos.add(fwd.scale(cam.radius)));
      this._savedRadius = 0;
    }

    if (document.pointerLockElement === this.canvas && document.exitPointerLock) {
      document.exitPointerLock();
    }
    if (this.onFlyChange) this.onFlyChange(false);
    this.requestRender(2);
  }

  setFlySpeed(v) {
    // Lower bound is deliberately tiny: a 3 cm prop needs sub-centimetre-per
    // -second travel to be inspectable at all.
    this.flySpeed = Math.min(1000, Math.max(0.01, v));
    if (this.onFlyChange) this.onFlyChange(this.flying);
    return this.flySpeed;
  }

  /**
   * Rescale fly speed to the freshly loaded asset, using the longest bounding
   * dimension so that a traverse takes FLY_CROSS_SECONDS regardless of scale.
   * Called on every load; a manual edit or wheel trim holds until the next one.
   */
  applyAutoFlySpeed() {
    if (!this.bounds) return this.flySpeed;
    const dim = this.bounds.maxDim || this.bounds.diagonal || 0;
    if (!(dim > 0)) return this.flySpeed;
    return this.setFlySpeed(dim / FLY_CROSS_SECONDS);
  }

  /**
   * Camera-space basis: forward, right, up.
   *
   * HANDEDNESS TRAP: the scene is left-handed (Babylon's default, matching
   * Unity), but Vector3.Cross always evaluates the right-handed formula. With
   * fwd=(0,0,1) and up=(0,1,0), Cross(fwd, up) returns (-1,0,0) -- that is
   * LEFT. The operands must be swapped for a left-handed basis:
   *     right = Cross(up, fwd)      up = Cross(fwd, right)
   * Getting this backwards is exactly what made A and D strafe the wrong way.
   */
  viewBasis() {
    const fwd = this.camera.target.subtract(this.camera.position);
    if (fwd.lengthSquared() < 1e-12) fwd.set(0, 0, 1);
    fwd.normalize();
    let right = BABYLON.Vector3.Cross(BABYLON.Vector3.Up(), fwd);
    if (right.lengthSquared() < 1e-8) {
      right = BABYLON.Vector3.Cross(BABYLON.Vector3.Forward(), fwd);
    }
    right.normalize();
    const up = BABYLON.Vector3.Cross(fwd, right).normalize();
    return { fwd, right, up };
  }

  /**
   * Unit vector from the orbit target TOWARD the camera, derived from
   * alpha/beta the same way ArcRotateCamera places itself
   * (position = target + radius * dir). Framing and first-person look both
   * need it, and deriving it twice is how the two drifted apart before.
   */
  orbitDirection() {
    const cam = this.camera;
    const sb = Math.sin(cam.beta);
    return new BABYLON.Vector3(
      Math.cos(cam.alpha) * sb,
      Math.cos(cam.beta),
      Math.sin(cam.alpha) * sb
    );
  }

  /** Rotate in place: pin the position, move the pivot behind the new view. */
  applyLook(dx, dy) {
    if (!dx && !dy) return;
    const cam = this.camera;
    const pos = cam.position.clone();
    const sens = 0.0045;

    // Yaw sign. An earlier "fix" flipped this to "+=" on the strength of a
    // measurement whose reference right-vector was built with the SAME
    // left-handed cross-product bug as viewBasis had -- so the test agreed
    // with the code and both were wrong. Re-measured against a correct
    // right = Cross(up, fwd): "+=" yaws LEFT for a rightward mouse. "-=" is
    // the first-person direction.
    cam.alpha -= dx * sens;
    cam.beta = Math.min(Math.PI - 0.001, Math.max(0.001, cam.beta - dy * sens));

    // ArcRotate places the camera at target + radius * dir(alpha, beta), so
    // holding the position fixed means target = position - radius * dir.
    const dir = this.orbitDirection();
    cam.target.copyFrom(pos.subtract(dir.scale(cam.radius)));
    this.updateDepthRange();
    this.updateStudioLights();
    this.requestRender(2);
  }

  updateFly() {
    const now = performance.now();
    // Clamp dt so a stalled frame (big asset finishing its upload) cannot
    // teleport the camera across the scene.
    const dt = Math.min(0.1, (now - this._flyLastTime) / 1000);
    this._flyLastTime = now;

    // Cancel any inertia left over from a previous orbit or pan. Babylon
    // damps these offsets over many frames inside _checkInputs, and every one
    // of them rotates or slides the camera ABOUT THE TARGET -- i.e. exactly
    // the arbitrary-pivot drift that fly mode must not have.
    const cam = this.camera;
    cam.inertialAlphaOffset = 0;
    cam.inertialBetaOffset = 0;
    cam.inertialRadiusOffset = 0;
    cam.inertialPanningX = 0;
    cam.inertialPanningY = 0;

    const k = this._keys;
    let f = 0;
    let r = 0;
    let u = 0;
    if (k.has("KeyW")) f += 1;
    if (k.has("KeyS")) f -= 1;
    if (k.has("KeyD")) r += 1;
    if (k.has("KeyA")) r -= 1;
    if (k.has("KeyE")) u += 1;
    if (k.has("KeyQ")) u -= 1;
    if (!f && !r && !u) return;

    const sprint = k.has("ShiftLeft") || k.has("ShiftRight") ? 3 : 1;
    const step = this.flySpeed * sprint * dt;
    const b = this.viewBasis();
    // Q/E use world up, not camera up -- rising stays vertical when looking
    // down, which is what Unity does and what feels right when inspecting.
    const delta = b.fwd
      .scale(f * step)
      .add(b.right.scale(r * step))
      .add(BABYLON.Vector3.Up().scale(u * step));

    this.camera.target.addInPlace(delta);
    this.updateStudioLights();
  }

  /** Ask for N more frames. Anything that changes the picture calls this. */
  requestRender(frames) {
    this._framesLeft = Math.max(this._framesLeft, frames || 1);
  }

  /**
   * Keep the depth buffer usable.
   *
   * Deriving the near plane from model size (diagonal * 0.0005) looks
   * harmless on a single gear, but on a 15 m scene it yields near=0.0076 and
   * far=1513 -- a 200,000:1 ratio. A 24-bit depth buffer spends almost all of
   * its precision in the first centimetre of that range, so everything at
   * actual viewing distance collapses into a handful of distinguishable depth
   * values. Co-planar and closely stacked surfaces in a dense merged interior
   * then win the depth test at random, which reads on screen as large patches
   * of missing faces.
   *
   * Anchoring near/far to the CURRENT camera radius instead keeps the ratio
   * near 1000:1 at every zoom level, and re-running on each view change means
   * it stays correct as you dolly in.
   */
  updateDepthRange() {
    const span = this._depthSpan || 10;
    const r = this.camera.radius || span;
    this.camera.minZ = Math.max(r * 0.01, 1e-4);
    this.camera.maxZ = r * 4 + span * 4;
  }

  /**
   * Re-aim the studio rig along the current view direction, the way Blender's
   * Workbench studio lights track the viewport camera. Guards the degenerate
   * case where the view is straight up/down and the cross product collapses.
   */
  updateStudioLights() {
    const cam = this.camera;
    if (cam.target.subtract(cam.position).lengthSquared() < 1e-12) return;
    const { fwd, right, up } = this.viewBasis();

    // A directional light travels along `direction`, so it comes FROM minus
    // that vector -- getting this backwards is how a "rim light" ends up
    // lighting only faces the camera cannot see.
    //
    // Key comes from above-right of the camera, and is pushed further off-axis
    // than a portrait rig would be (0.8 across, 0.85 up) precisely so that two
    // faces meeting at a right angle cannot receive the same amount of light.
    const keyDir = fwd.add(right.scale(-0.8)).add(up.scale(-0.85)).normalize();
    this.keyLight.direction = keyDir;
    // Fill comes from below-left, at a third of the key: it opens up the dark
    // side without closing the tonal gap the key just created.
    if (this.fillLight) {
      this.fillLight.direction = fwd.add(right.scale(0.6)).add(up.scale(0.4)).normalize();
    }
    // Rim comes from behind and to the right of the SUBJECT, so it catches
    // surfaces turning away from the camera and draws a bright edge along the
    // silhouette -- the cheapest separation from the backdrop there is.
    this.rimLight.direction = fwd
      .scale(-0.8)
      .add(right.scale(-0.6))
      .add(up.scale(-0.2))
      .normalize();
    // Keep the orientation overlay lit by the same key light.
    if (this.faceMat) this.faceMat.setVector3("lightDir", keyDir);
  }

  // -- Asset lifecycle -------------------------------------------------------

  clear() {
    for (const m of this.wireMeshes) m.dispose(false, false);
    this.wireMeshes = [];

    for (const [mesh, mat] of this.originalMaterials) {
      if (!mesh.isDisposed()) mesh.material = mat;
    }
    this.originalMaterials.clear();
    this.originalVertexColor.clear();
    for (const mat of this.randomMaterials.values()) mat.dispose();
    this.randomMaterials.clear();
    this.shadedMeshes = [];

    if (this.container) {
      this.container.dispose();
      this.container = null;
    }
    this.clearHelpers();
    // Measurements belong to the asset that was on screen. Carrying them over
    // would leave a ruler floating in space, dimensioned against geometry that
    // is no longer there.
    this.clearMeasurements();
    this.bounds = null;
    this.requestRender(2);
  }

  clearHelpers() {
    // LinesMesh owns its material, so let dispose() take both -- disposing the
    // material by hand first would double-free it.
    for (const h of this.helpers) h.dispose(false, true);
    this.helpers = [];
  }

  /**
   * Load a .glb/.gltf from raw bytes. Bytes rather than a path on purpose:
   * these filenames carry leading dots, spaces and double dots, and building a
   * file:// URL out of them is a reliable way to produce load failures.
   */
  async load(bytes, ext) {
    this.clear();

    const blob = new Blob([bytes], { type: "model/gltf-binary" });
    const url = URL.createObjectURL(blob);
    try {
      this.container = await BABYLON.SceneLoader.LoadAssetContainerAsync(
        "",
        url,
        this.scene,
        null,
        ext || ".glb"
      );
    } finally {
      URL.revokeObjectURL(url);
    }

    this.container.addAllToScene();
    return this.adoptContainer();
  }

  /**
   * Load plain geometry that something OTHER than a Babylon loader produced --
   * today the OBJ and FBX readers in the main process, which hand over typed
   * arrays rather than a file.
   *
   * The meshes are parented under a "__root__" carrying the same 180-degree Y
   * rotation and -1 Z scale the glTF loader applies. That is not decoration:
   * without it a model loaded as .fbx would be MIRRORED against the same model
   * loaded as .glb, and the app's promise that the viewport shows what Unity
   * will show would hold for one format and not the other.
   */
  async loadGeometry(data) {
    this.clear();
    this.container = containerFromGeometry(data, this.scene, (part, scene) => {
      const mat = new BABYLON.StandardMaterial("mat_" + (part.name || "part"), scene);
      const color = part.material && part.material.color;
      mat.diffuseColor = color
        ? new BABYLON.Color3(color[0], color[1], color[2])
        : CLAY_COLOR.clone();
      mat.specularColor = BABYLON.Color3.FromHexString(themeVar("--mesh-spec"));
      mat.backFaceCulling = false;
      mat.twoSidedLighting = true;
      return mat;
    });
    this.container.addAllToScene();
    return this.adoptContainer();
  }

  /**
   * Everything that happens to a freshly loaded asset regardless of where its
   * meshes came from: remember the file's own materials, force two-sided
   * drawing, count triangles, measure, frame.
   */
  adoptContainer() {
    this.shadedMeshes = this.container.meshes.filter(
      (m) => m.getTotalVertices && m.getTotalVertices() > 0
    );
    this.singleSidedMaterials = 0;
    this.zeroAlphaMeshes = 0;
    const seen = new Set();
    for (const mesh of this.shadedMeshes) {
      this.originalMaterials.set(mesh, mesh.material);
      this.originalVertexColor.set(mesh, {
        useVertexColors: mesh.useVertexColors,
        hasVertexAlpha: mesh.hasVertexAlpha,
      });
      // SPEC COMPLIANCE, not a workaround. glTF 2.0: COLOR_0 is "an additional
      // linear multiplier to baseColor", but alphaMode (default OPAQUE)
      // decides whether alpha means anything at all -- under OPAQUE the alpha
      // value MUST be ignored and output is fully opaque. Babylon instead sets
      // hasVertexAlpha purely because the accessor is VEC4, which forces
      // alpha blending on an OPAQUE material and makes zero-alpha vertices
      // invisible. Blender and the Windows 3D viewer honour alphaMode, which
      // is exactly why they show these files correctly. So: honour alphaMode.
      if (mesh.hasVertexAlpha) {
        this.zeroAlphaMeshes++;
        if (this.materialIsOpaque(mesh.material)) mesh.hasVertexAlpha = false;
      }
      // glTF defaults materials to doubleSided:false, and a merged scene
      // exported from Unity is full of surfaces authored to be seen from one
      // side only. Culling them here would show holes that a DCC viewer does
      // not show, so the viewport is two-sided everywhere and the Faces mode
      // is what reports orientation. The count is kept so the HUD can say so
      // rather than quietly changing what the file asked for.
      const mat = mesh.material;
      if (mat && !seen.has(mat)) {
        seen.add(mat);
        if (mat.backFaceCulling) this.singleSidedMaterials++;
        mat.backFaceCulling = false;
        if ("twoSidedLighting" in mat) mat.twoSidedLighting = true;
      }
    }

    this.triangleCount = this.shadedMeshes.reduce(
      (a, m) => a + Math.floor((m.getTotalIndices ? m.getTotalIndices() : 0) / 3),
      0
    );
    this.heavy = this.triangleCount > HEAVY_TRIANGLES;

    this.bounds = this.computeBounds();
    this._depthSpan = this.bounds ? this.bounds.diagonal : 10;
    this.applyAutoFlySpeed();
    this.applyShading();
    this.applyMode();
    // frame() rebuilds the helpers for the new viewing distance, so there is
    // no separate rebuildHelpers() call here.
    this.frame();
    return this.bounds;
  }

  /**
   * Wireframe twins are built on demand. Cloning every mesh up front doubles
   * the scene node count before the user has even asked for a wire mode, and
   * on an 800k-triangle merged scene that is a visible stall for nothing.
   * Geometry is shared by clone(), so the twins cost nodes, not vertex memory.
   */
  ensureWireMeshes() {
    if (this.wireMeshes.length || !this.shadedMeshes.length) return;
    for (const mesh of this.shadedMeshes) {
      const wire = mesh.clone(mesh.name + "__wire", mesh.parent, true);
      if (!wire) continue;
      wire.material = this.wireMat;
      wire.isPickable = false;
      this.wireMeshes.push(wire);
    }
  }

  /**
   * True when the source material declares glTF alphaMode OPAQUE -- including
   * by omission, since OPAQUE is the default. Babylon's loader maps alphaMode
   * onto transparencyMode, so an unset value means the material never asked
   * for transparency.
   */
  materialIsOpaque(mat) {
    if (!mat) return true;
    const mode = mat.transparencyMode;
    if (mode === undefined || mode === null) return true;
    return mode === BABYLON.Material.MATERIAL_OPAQUE;
  }

  /** Stable per-mesh colour, so the same sub-mesh keeps its hue across loads. */
  randomMaterialFor(mesh) {
    let mat = this.randomMaterials.get(mesh);
    if (mat) return mat;
    let h = 0;
    for (let i = 0; i < mesh.name.length; i++) h = (h * 31 + mesh.name.charCodeAt(i)) >>> 0;
    const hue = (h % 360) / 360;
    mat = new BABYLON.StandardMaterial("rnd_" + mesh.name, this.scene);
    mat.diffuseColor = BABYLON.Color3.FromHSV(hue * 360, 0.45, 0.85);
    mat.specularColor = BABYLON.Color3.FromHexString(themeVar("--mesh-spec"));
    mat.backFaceCulling = false;
    mat.twoSidedLighting = true;
    this.randomMaterials.set(mesh, mat);
    return mat;
  }

  computeBounds() {
    if (!this.shadedMeshes.length) return null;
    let min = null;
    let max = null;
    for (const mesh of this.shadedMeshes) {
      mesh.computeWorldMatrix(true);
      const bi = mesh.getBoundingInfo();
      const bmin = bi.boundingBox.minimumWorld;
      const bmax = bi.boundingBox.maximumWorld;
      min = min ? BABYLON.Vector3.Minimize(min, bmin) : bmin.clone();
      max = max ? BABYLON.Vector3.Maximize(max, bmax) : bmax.clone();
    }
    if (!min) return null;
    const size = max.subtract(min);
    return {
      min,
      max,
      size,
      center: min.add(max).scale(0.5),
      diagonal: size.length(),
      maxDim: Math.max(size.x, size.y, size.z),
    };
  }

  // -- Display modes ---------------------------------------------------------

  applyMode() {
    // A wireframe twin of a 700k-triangle merged level carries no information:
    // at any sane zoom the edges cover every pixel and the shaded surface
    // underneath disappears behind a cyan fog. Above HEAVY_TRIANGLES the
    // overlay is suppressed and the UI is TOLD so it can say so -- silently
    // drawing something unreadable is the worse of the two failures.
    const wireWanted = this.mode !== "shaded";
    this.wireSuppressed = wireWanted && !!this.heavy;
    const showWire = wireWanted && !this.wireSuppressed;
    const showShaded = this.mode !== "wireframe" || this.wireSuppressed;
    if (showWire) this.ensureWireMeshes();
    for (const m of this.shadedMeshes) m.setEnabled(showShaded);
    for (const m of this.wireMeshes) m.setEnabled(showWire);
    this.syncPickability();
    this.requestRender(2);
  }

  setMode(mode) {
    this.mode = mode;
    this.applyMode();
  }

  /**
   * Blender's Workbench colour_type, applied per mesh.
   *
   * Vertex colour is controlled on the MESH, not the material -- there is no
   * StandardMaterial.disableVertexColor. Only the "attribute" mode asks for
   * vertex colours at all; every other mode explicitly switches them off, so
   * a zero-filled COLOR_0 from Mesh.CombineMeshes cannot black out or hide
   * geometry that the user asked to see in a neutral colour.
   */
  applyShading() {
    const showAttr = this.colorMode === "attribute";
    for (const mesh of this.shadedMeshes) {
      switch (this.colorMode) {
        case "material":
          mesh.material = this.originalMaterials.get(mesh) || this.clayMat;
          break;
        case "attribute":
          mesh.material = this.clayMat;
          break;
        case "random":
          mesh.material = this.randomMaterialFor(mesh);
          break;
        case "orientation":
          mesh.material = this.faceMat;
          break;
        default:
          mesh.material = this.clayMat;
          break;
      }

      mesh.useVertexColors = showAttr;
      // Even in attribute mode, alpha obeys alphaMode -- an OPAQUE material
      // must never be made see-through by its vertex colours.
      const orig = this.originalVertexColor.get(mesh);
      mesh.hasVertexAlpha =
        showAttr && orig ? orig.hasVertexAlpha && !this.materialIsOpaque(mesh.material) : false;
    }
    this.requestRender(2);
  }

  setColorMode(mode) {
    this.colorMode = mode;
    this.applyShading();
  }

  setGrid(on) {
    this.showGrid = on;
    // Force the next refresh check to rebuild: the grid that was torn down may
    // have been built for a completely different viewing distance.
    this._gridRadius = 0;
    this._gridWidth = 0;
    this.rebuildHelpers();
  }

  setBounds(on) {
    this.showBounds = on;
    this.rebuildHelpers();
  }

  // -- Grid, axes, bounding box ---------------------------------------------

  /**
   * Rebuild only when the view has actually moved far enough to matter.
   *
   * The grid has to follow the camera -- a grid sized to the model alone
   * disappears the moment you dolly out past it, and one sized for the far
   * view is a solid grey sheet when you get close to a bolt. But rebuilding a
   * line system on every mouse move is the sort of thing that turns a
   * 60-frame orbit into a slideshow, so a rebuild is only triggered when the
   * orbit radius has roughly halved or doubled, and even then it is debounced.
   */
  scheduleGridRefresh() {
    if (!this.showGrid) return;
    // Gate on the VISIBLE width, because that is what the spacing is derived
    // from -- a window resize changes it just as much as a zoom does.
    const vw = this.visibleWorldWidth();
    const base = this._gridWidth || 0;
    if (base && vw > base * 0.6 && vw < base * 1.7) return;
    if (this._gridTimer) return;
    this._gridTimer = setTimeout(() => {
      this._gridTimer = null;
      this.rebuildHelpers();
    }, 120);
  }

  /**
   * Per-point colours that fade a line system out with distance from the
   * origin.
   *
   * A grid drawn at constant alpha ends in a hard square edge that reads as a
   * table the model is sitting on, and the eye is drawn to that rectangle
   * instead of the asset. Fading radially to nothing gives an infinite ground
   * plane, which is what every DCC viewport does and the single cheapest thing
   * that makes a viewport look considered.
   */
  fadeColors(lines, color, maxAlpha, half) {
    return lines.map((pts) =>
      pts.map((p) => {
        // Hold full strength across the inner third, then fall away. A pure
        // 1 - t^2 curve starts dimming immediately, which robs contrast from
        // the part of the grid that is actually under the model.
        const t = Math.min(1, p.length() / half);
        const f = t < 0.33 ? 1 : 1 - Math.pow((t - 0.33) / 0.67, 1.7);
        return new BABYLON.Color4(color.r, color.g, color.b, maxAlpha * Math.max(0, f));
      })
    );
  }

  addFadedLines(name, lines, color, maxAlpha, half) {
    if (!lines.length) return;
    const mesh = BABYLON.MeshBuilder.CreateLineSystem(
      name,
      { lines, colors: this.fadeColors(lines, color, maxAlpha, half), useVertexAlpha: true },
      this.scene
    );
    mesh.isPickable = false;
    this.helpers.push(mesh);
  }

  rebuildHelpers() {
    this.clearHelpers();

    // Size the helpers to BOTH the asset and the current viewing distance, so
    // a 3 cm part and a 12 m level each get a readable grid.
    const radius = this.camera.radius || 1;
    const modelExtent = this.bounds
      ? Math.max(this.bounds.maxDim, this.bounds.center.length() * 2)
      : 2;

    // SPACING comes from what is actually ON SCREEN, not from the orbit radius.
    //
    // Sizing the step from the orbit distance (or worse, from a multiple of it)
    // gave about two and a half cells across the viewport: on a 30 cm prop the
    // grid was a single 50 cm square with the asset sitting inside it, and in a
    // framed top view NO grid line fell inside the frame at all while the badge
    // still advertised the spacing. A grid is a ruler; a ruler with two ticks
    // is decoration. Target ~10 cells across the visible width instead.
    const visibleWidth = this.visibleWorldWidth();
    const step = niceStep(visibleWidth / 10);

    // EXTENT is a separate question from spacing: the plane has to keep going
    // past the frame edge (and past the model) so it fades out rather than
    // ending, which is why the count is derived and clamped rather than fixed.
    const reach = Math.max(modelExtent * 0.75, radius * 2.5, visibleWidth);
    const majorEvery = 5;
    const halfCount = Math.max(8, Math.min(40, Math.ceil(reach / step)));
    const half = step * halfCount;
    this._gridRadius = radius;
    this._gridWidth = visibleWidth;
    this.gridStep = step;
    this.gridMajorStep = step * majorEvery;

    if (this.showGrid) {
      const minor = [];
      const major = [];
      for (let i = -halfCount; i <= halfCount; i++) {
        if (i === 0) continue; // the axis lines below own the centre cross
        const d = i * step;
        // One polyline per grid line, subdivided at every crossing, so the
        // radial fade is smooth instead of interpolating across the whole span.
        const alongX = [];
        const alongZ = [];
        for (let j = -halfCount; j <= halfCount; j++) {
          alongX.push(new BABYLON.Vector3(j * step, 0, d));
          alongZ.push(new BABYLON.Vector3(d, 0, j * step));
        }
        const bucket = i % majorEvery === 0 ? major : minor;
        bucket.push(alongX, alongZ);
      }
      this.addFadedLines("gridMinor", minor, BABYLON.Color3.FromHexString(themeVar("--grid-minor")), 0.5, half);
      this.addFadedLines("gridMajor", major, BABYLON.Color3.FromHexString(themeVar("--grid-major")), 0.85, half);
    }

    // World origin axes. The pivot warning in the HUD is a number; this is the
    // picture of it -- if the mesh floats away from this cross, the pivot is off.
    const seg = (from, to, count) => {
      const pts = [];
      for (let i = 0; i <= count; i++) {
        pts.push(BABYLON.Vector3.Lerp(from, to, i / count));
      }
      return pts;
    };
    const V = BABYLON.Vector3;
    this.addFadedLines("axisX", [seg(new V(-half, 0, 0), new V(half, 0, 0), 24)],
      BABYLON.Color3.FromHexString(themeVar("--line-axis-x")), 0.95, half);
    this.addFadedLines("axisZ", [seg(new V(0, 0, -half), new V(0, 0, half), 24)],
      BABYLON.Color3.FromHexString(themeVar("--line-axis-z")), 0.95, half);
    // Y is drawn shorter and upward only: it is a plumb line off the origin,
    // not a fourth grid direction, and a full-length one clutters every view.
    this.addFadedLines("axisY", [seg(new V(0, 0, 0), new V(0, half * 0.5, 0), 16)],
      BABYLON.Color3.FromHexString(themeVar("--line-axis-y")), 0.85, half);

    if (this.showBounds && this.bounds) {
      const { min, max } = this.bounds;
      const c = [
        new BABYLON.Vector3(min.x, min.y, min.z), new BABYLON.Vector3(max.x, min.y, min.z),
        new BABYLON.Vector3(max.x, min.y, max.z), new BABYLON.Vector3(min.x, min.y, max.z),
        new BABYLON.Vector3(min.x, max.y, min.z), new BABYLON.Vector3(max.x, max.y, min.z),
        new BABYLON.Vector3(max.x, max.y, max.z), new BABYLON.Vector3(min.x, max.y, max.z),
      ];
      const edges = [
        [0, 1], [1, 2], [2, 3], [3, 0],
        [4, 5], [5, 6], [6, 7], [7, 4],
        [0, 4], [1, 5], [2, 6], [3, 7],
      ].map((e) => [c[e[0]], c[e[1]]]);
      const box = BABYLON.MeshBuilder.CreateLineSystem("bounds", { lines: edges }, this.scene);
      box.color = BABYLON.Color3.FromHexString(themeVar("--bbox"));
      box.isPickable = false;
      this.helpers.push(box);
    }

    // The badge quotes the grid spacing, and the grid is rebuilt from the
    // camera -- so whoever draws the badge has to be told, or it goes stale the
    // first time you zoom and then lies about the scale of everything.
    if (this.onGridChange) this.onGridChange();
    this.requestRender(2);
  }

  // -- Camera ----------------------------------------------------------------

  frame(fill) {
    const b = this.bounds;
    if (!b) {
      this.camera.setTarget(BABYLON.Vector3.Zero());
      this.camera.radius = 4;
      this.rebuildHelpers();
      this.requestRender(2);
      return;
    }
    // Frame to the PROJECTED extents of the box in the current view, not to its
    // bounding sphere. A sphere-based fit is correct but timid: on a 75 x 29 cm
    // part seen from the front it leaves the subject at a fifth of the frame,
    // because the sphere is sized by the diagonal that runs away from the
    // camera. Measuring the box against the actual screen axes is what makes
    // Frame fill the viewport the way View Selected does in a DCC tool.
    // fill < 1 pushes the camera back (more margin), > 1 pulls it in. The
    // contact sheet and the critic harness use it to get a consistent framing
    // at several zoom levels without hand-tuning a radius per asset.
    // 7% of breathing room, not 25%: the subject is the point of the viewport,
    // and the grid behind it does not need a display case.
    const margin = 1.07 / (fill && fill > 0 ? fill : 1);
    const aspect =
      (this.engine.getRenderWidth() || 1) / (this.engine.getRenderHeight() || 1);
    const radius = fitRadius(
      b.min, b.max, b.center, this.orbitDirection(), this.camera.fov, aspect, margin
    );
    this.camera.setTarget(b.center.clone());
    this.camera.radius = Math.max(radius, 0.01);
    this.camera.lowerRadiusLimit = b.diagonal * 0.005;
    this.camera.upperRadiusLimit = b.diagonal * 40;
    this._depthSpan = b.diagonal;
    this.updateDepthRange();
    this.updateOrtho();
    // A fresh framing is a new viewing distance, so the grid density it was
    // built for is stale by definition -- rebuild now rather than waiting for
    // the debounce to notice.
    this.rebuildHelpers();
    this.requestRender(2);
  }

  /** Dolly by a factor, respecting the radius limits. Used by zoom buttons. */
  zoomBy(factor) {
    const cam = this.camera;
    const lo = cam.lowerRadiusLimit || 1e-3;
    const hi = cam.upperRadiusLimit || Infinity;
    cam.radius = Math.min(hi, Math.max(lo, (cam.radius || 1) * (factor || 1)));
    this.updateDepthRange();
    this.updateOrtho();
    this.scheduleGridRefresh();
    this.requestRender(2);
    return cam.radius;
  }

  setView(preset) {
    const map = {
      front: [-Math.PI / 2, Math.PI / 2],
      back: [Math.PI / 2, Math.PI / 2],
      left: [Math.PI, Math.PI / 2],
      right: [0, Math.PI / 2],
      top: [-Math.PI / 2, 0.001],
      bottom: [-Math.PI / 2, Math.PI - 0.001],
      iso: [-Math.PI / 4, Math.PI / 3],
      iso2: [(-Math.PI * 3) / 4, Math.PI / 3],
      low: [-Math.PI / 3, (Math.PI * 2) / 3],
    };
    const v = map[preset] || map.iso;
    this.camera.alpha = v[0];
    this.camera.beta = v[1];
    this.updateStudioLights();
    this.requestRender(2);
  }

  dispose() {
    window.removeEventListener("resize", this._onResize);
    if (this._resizeObserver) this._resizeObserver.disconnect();
    document.removeEventListener("pointerlockchange", this._onPointerLockChange);
    document.removeEventListener("mousemove", this._onMouseMove);
    window.removeEventListener("keydown", this._onKeyDown);
    window.removeEventListener("keyup", this._onKeyUp);
    if (this._gridTimer) clearTimeout(this._gridTimer);
    this.stopFly();
    this.clear();
    this.scene.dispose();
    this.engine.dispose();
  }
}

/**
 * An AssetContainer built from plain typed-array geometry.
 *
 * Shared by the viewport and the thumbnail renderer so that a card tile and
 * the big preview of the same .obj / .fbx are built from the same vertices,
 * with the same handedness conversion -- the one the glTF loader applies, and
 * therefore the one Unity applies. `makeMaterial` is the only difference
 * between the two callers: the viewport wants the file's own colours, a
 * thumbnail wants clay.
 */
function containerFromGeometry(data, scene, makeMaterial) {
  const container = new BABYLON.AssetContainer(scene);
  const root = new BABYLON.TransformNode("__root__", scene);
  root.rotationQuaternion = new BABYLON.Quaternion(0, 1, 0, 0);
  root.scaling = new BABYLON.Vector3(1, 1, -1);
  scene.removeTransformNode(root);
  container.transformNodes.push(root);

  for (const part of (data && data.parts) || []) {
    if (!part.positions || !part.positions.length) continue;
    const mesh = new BABYLON.Mesh(part.name || "part", scene);
    const vertexData = new BABYLON.VertexData();
    vertexData.positions = part.positions;
    // The readers de-index deliberately -- one vertex per polygon corner, so
    // that a hard edge keeps both of its normals -- which leaves the index
    // buffer a plain run. Babylon still needs it: picking, the wireframe
    // twin and normal computation all go through indices.
    const count = part.positions.length / 3;
    const indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
    vertexData.indices = indices;
    if (part.normals && part.normals.length === part.positions.length) {
      vertexData.normals = part.normals;
    }
    if (part.uvs && part.uvs.length === count * 2) vertexData.uvs = part.uvs;
    vertexData.applyToMesh(mesh, false);
    // A file with no normals at all (an OBJ with no vn lines) gets flat ones
    // computed from the triangles, which is what that surface actually is.
    if (!vertexData.normals) mesh.createNormals(false);

    const mat = makeMaterial(part, scene);
    if (mat) {
      mesh.material = mat;
      scene.removeMaterial(mat);
      container.materials.push(mat);
    }
    mesh.parent = root;
    scene.removeMesh(mesh);
    container.meshes.push(mesh);
  }
  return container;
}

/**
 * Orbit radius that fits an axis-aligned box into the frame for one view
 * direction.
 *
 * Shared by the viewport's Frame and by the thumbnail renderer, so a card and
 * the big preview agree about how tightly an asset is framed. dir points from
 * the subject TOWARD the camera.
 *
 * DEPTH IS PART OF THE FIT. A perspective camera sees a corner that is closer
 * to it as larger, so the distance a corner demands is how far it sticks out
 * toward the camera PLUS what its lateral offset needs:
 *
 *     d >= dot(p, dir) + max(|p.up| / tan, |p.right| / (tan * aspect))
 *
 * evaluated over all eight corners. Fitting only the lateral extent -- which
 * this did -- assumes every corner sits at the centre's depth. For an oblique
 * view that is nearly true and nothing changes; but looking down the long axis
 * of a 75 cm gear shaft it put the camera 1 cm from the end cap, INSIDE the
 * geometry, and the Right view came out as a grey blur. Found by rendering the
 * six-view sheet from asset-report.js, which is exactly what that tool is for.
 */
function fitRadius(min, max, center, dir, fov, aspect, margin) {
  const fwd = dir.scale(-1);
  let right = BABYLON.Vector3.Cross(BABYLON.Vector3.Up(), fwd);
  if (right.lengthSquared() < 1e-8) {
    right = BABYLON.Vector3.Cross(BABYLON.Vector3.Forward(), fwd);
  }
  right.normalize();
  const up = BABYLON.Vector3.Cross(fwd, right).normalize();
  const tan = Math.tan((fov || 0.8) / 2) || 0.42;
  const tanX = tan * (aspect || 1);

  let need = 0;
  for (let corner = 0; corner < 8; corner++) {
    const p = new BABYLON.Vector3(
      corner & 1 ? max.x : min.x,
      corner & 2 ? max.y : min.y,
      corner & 4 ? max.z : min.z
    ).subtract(center);
    const toward = BABYLON.Vector3.Dot(p, dir);
    const lateral = Math.max(
      Math.abs(BABYLON.Vector3.Dot(p, up)) / tan,
      Math.abs(BABYLON.Vector3.Dot(p, right)) / tanX
    );
    need = Math.max(need, toward + lateral);
  }

  const diag = max.subtract(min).length() || 1;
  return Math.max(need * (margin || 1.14), diag * 0.01);
}

/** Round a raw spacing up to a friendly 1/2/5 x 10^n value. */
function niceStep(raw) {
  if (!isFinite(raw) || raw <= 0) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const norm = raw / base;
  let mult = 1;
  if (norm > 5) mult = 10;
  else if (norm > 2) mult = 5;
  else if (norm > 1) mult = 2;
  return mult * base;
}

/**
 * Offscreen thumbnail renderer.
 *
 * Kept on its own small engine so thumbnail work can never disturb the main
 * viewport's camera or materials. ONE stage (scene, lights, clay, camera,
 * backdrop) is built once and reused: only the asset's container comes and
 * goes. A throwaway scene per tile meant a fresh material whose readiness
 * Babylon re-checks on a 100 ms timer, so every tile waited ~120 ms for a
 * 4 ms frame (measured on 1,163 .glb files). The stage is rebuilt every
 * STAGE_REUSE tiles so anything a loader leaves behind cannot accumulate.
 */
const STAGE_REUSE = 250;
// A scene that is still not ready after this long renders anyway, rather
// than stalling the whole queue behind one asset.
const THUMB_READY_TIMEOUT_MS = 10000;

class ThumbRenderer {
  constructor(size) {
    this.size = size || 160;
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.size;
    this.canvas.height = this.size;
    this.engine = new BABYLON.Engine(this.canvas, true, {
      preserveDrawingBuffer: true,
      antialias: true,
    });
    this.stage = null;
    this.uses = 0;
  }

  /**
   * A tile for one asset.
   *
   * `source` is either the file's bytes (glTF, which a Babylon loader reads)
   * or the geometry the OBJ/FBX readers produced. Both end up in the same
   * scene with the same clay and the same framing, because a card and the
   * viewport have to be recognisably the same picture whatever the format.
   */
  async render(source, ext) {
    if (this.stage && this.uses >= STAGE_REUSE) this.disposeStage();
    if (!this.stage) this.stage = this.buildStage();
    this.uses++;
    const { scene, clay } = this.stage;
    // The camera is NOT shared: setTarget() rebuilds alpha/beta from where
    // the camera currently is, so a reused one would frame every tile from
    // wherever the previous asset left it. A fresh one per tile frames
    // exactly as before; it costs nothing a shader has to wait for.
    const camera = new BABYLON.ArcRotateCamera(
      "tcam", -Math.PI / 4, Math.PI / 2.6, 4, BABYLON.Vector3.Zero(), scene
    );
    scene.activeCamera = camera;

    const geometry = source && source.parts ? source : null;
    const url = geometry ? null : URL.createObjectURL(
      new Blob([source], { type: "model/gltf-binary" })
    );
    let container = null;
    try {
      // No material per part here: the framing loop below puts the shared
      // clay on every mesh, and handing the same material to the container
      // once per part would queue it for disposal once per part too. For the
      // same reason the glTF loader skips the file's materials entirely --
      // decoding textures a clay tile never shows was most of the load time.
      container = geometry
        ? containerFromGeometry(geometry, scene, () => null)
        : await BABYLON.LoadAssetContainerAsync(url, scene, {
            pluginExtension: ext || ".glb",
            pluginOptions: { gltf: { skipMaterials: true } },
          });
      container.addAllToScene();

      const meshes = container.meshes.filter((m) => m.getTotalVertices && m.getTotalVertices() > 0);
      if (!meshes.length) return null;

      let min = null;
      let max = null;
      for (const mesh of meshes) {
        mesh.material = clay;
        // Same zero-filled COLOR_0 trap as the main viewport -- without this a
        // merged asset thumbnails as an almost empty frame.
        mesh.useVertexColors = false;
        mesh.hasVertexAlpha = false;
        mesh.computeWorldMatrix(true);
        const bi = mesh.getBoundingInfo();
        min = min ? BABYLON.Vector3.Minimize(min, bi.boundingBox.minimumWorld) : bi.boundingBox.minimumWorld.clone();
        max = max ? BABYLON.Vector3.Maximize(max, bi.boundingBox.maximumWorld) : bi.boundingBox.maximumWorld.clone();
      }

      const size = max.subtract(min);
      const diag = size.length() || 1;
      const center = min.add(max).scale(0.5);
      camera.setTarget(center);
      // Same projected-extent fit as the viewport, so a thumbnail fills its
      // tile instead of floating in the middle of it.
      const sb = Math.sin(camera.beta);
      const dir = new BABYLON.Vector3(
        Math.cos(camera.alpha) * sb, Math.cos(camera.beta), Math.sin(camera.alpha) * sb
      );
      camera.radius = fitRadius(min, max, center, dir, camera.fov, 1, 1.1);
      // Same depth-precision rule as the main viewport -- a thumbnail of a
      // dense scene drops faces just as readily.
      camera.minZ = Math.max(camera.radius * 0.01, 1e-4);
      camera.maxZ = camera.radius * 4 + diag * 4;

      // One frame is all a tile gets, and Babylon skips any mesh whose shader
      // variant is still compiling (a new attribute set -- tangents, a second
      // UV, skin weights -- is a new variant). Rendering straight away is what
      // cached empty tiles for the lever and its OBJ twin.
      await this.ready(scene);
      scene.render();
      return this.canvas.toDataURL("image/png");
    } finally {
      if (url) URL.revokeObjectURL(url);
      if (container) container.dispose();
      camera.dispose();
    }
  }

  /**
   * scene.whenReadyAsync() with a short poll. It asks the same question
   * (scene.isReady, bumping the render id between asks, as Babylon's own
   * check does) but every few ms instead of on Babylon's fixed 100 ms timer,
   * which on a reused stage is almost always far longer than the compile.
   */
  async ready(scene) {
    const t0 = performance.now();
    while (!scene.isReady(false)) {
      if (performance.now() - t0 > THUMB_READY_TIMEOUT_MS) {
        console.warn("[AssetViewer] thumbnail scene not ready after " + THUMB_READY_TIMEOUT_MS + " ms; rendering anyway");
        return;
      }
      await new Promise((r) => setTimeout(r, 4));
      scene.incrementRenderId();
    }
  }

  /** The parts every tile shares: built once, reused until STAGE_REUSE. */
  buildStage() {
    const scene = new BABYLON.Scene(this.engine);
    scene.useRightHandedSystem = false;
    scene.clearColor = BABYLON.Color4.FromHexString(themeVar("--thumb-clear") + "ff");

    // The same gradient backdrop the viewport uses, so a card thumbnail and
    // the big preview of the same asset are recognisably the same picture.
    const bgTex = new BABYLON.DynamicTexture("tbg", { width: 4, height: 128 }, scene, false);
    const bgCtx = bgTex.getContext();
    const grad = bgCtx.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0, themeVar("--thumb-grad-1"));
    grad.addColorStop(1, themeVar("--thumb-grad-2"));
    bgCtx.fillStyle = grad;
    bgCtx.fillRect(0, 0, 4, 128);
    bgTex.update();
    const bgLayer = new BABYLON.Layer("tbackdrop", null, scene, true);
    bgLayer.texture = bgTex;

    // Same low-ambient three-point balance as the viewport, so a thumbnail and
    // the big preview describe form the same way.
    const hemi = new BABYLON.HemisphericLight("themi", new BABYLON.Vector3(0.2, 1, 0.1), scene);
    hemi.intensity = 0.45;
    hemi.groundColor = BABYLON.Color3.FromHexString(themeVar("--thumb-hemi"));
    const key = new BABYLON.DirectionalLight("tkey", new BABYLON.Vector3(-0.55, -1, 0.45), scene);
    key.intensity = 1.2;
    const fill = new BABYLON.DirectionalLight("tfill", new BABYLON.Vector3(0.7, 0.35, 0.5), scene);
    fill.intensity = 0.34;
    // A rim light is what stops a clay thumbnail reading as a grey blob: it
    // separates the silhouette from the backdrop on the shadow side.
    const rim = new BABYLON.DirectionalLight("trim", new BABYLON.Vector3(0.6, -0.2, -0.75), scene);
    rim.intensity = 0.45;

    const clay = new BABYLON.StandardMaterial("tclay", scene);
    clay.diffuseColor = CLAY_COLOR;
    clay.specularColor = BABYLON.Color3.FromHexString(themeVar("--mesh-spec"));
    clay.backFaceCulling = false;
    clay.twoSidedLighting = true;
    return { scene, clay };
  }

  disposeStage() {
    if (this.stage) this.stage.scene.dispose();
    this.stage = null;
    this.uses = 0;
  }

  dispose() {
    this.disposeStage();
    this.engine.dispose();
  }
}

window.AssetViewer3D = { Viewer, ThumbRenderer, niceStep };

})();
