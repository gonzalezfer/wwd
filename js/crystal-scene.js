import * as THREE from 'three';
import { FontLoader } from 'three/addons/loaders/FontLoader.js';

const CRYSTAL_COLORS = {
    base: 0xa45cf0,
    primary: 0x9d4edd,
    deep: 0x240046,
    mid: 0x5a189a,
    bright: 0xc77dff,
    edge: 0xe0aaff
};

const SHARD_TINTS = [0x9d4edd, 0xa45cf0, 0xc77dff, 0x7b2cbf, 0xb565f7];
const BASE_COLOR_OBJ = new THREE.Color(CRYSTAL_COLORS.base);

let renderer = null;
let scene = null;
let camera = null;
let envMap = null;
let rootGroup = null;
let wholeGroup = null;
let shardsGroup = null;
let dustPoints = null;
let sweepLight = null;
let shardEntries = [];
let assembledBounds = { width: 1.5, height: 1.0 };

let animFrameId = null;
let resizeObserver = null;
let isInitialized = false;
let currentShatter = 0;
let targetShatter = 0;
let currentSectionProgress = 0;
let targetSectionProgress = 0;
let pointerX = 0;
let pointerY = 0;
let targetPointerX = 0;
let targetPointerY = 0;

function getTargetPixelRatio(width = window.innerWidth || 1280, height = window.innerHeight || 720) {
    const dpr = window.devicePixelRatio || 1;
    const isMobile = width <= 768;
    // Cap internal WebGL buffer near ~720p on mobile and ~1080p on desktop
    const maxPixels = isMobile ? (1280 * 720) : (1920 * 1080);
    const maxDpr = isMobile ? 1.5 : 2;
    const basePixels = Math.max(1, width * height);
    const budgetDpr = Math.sqrt(maxPixels / basePixels);
    return Math.max(0.75, Math.min(dpr, maxDpr, budgetDpr));
}

function createVioletStudioEnv(webglRenderer) {
    const pmrem = new THREE.PMREMGenerator(webglRenderer);
    pmrem.compileEquirectangularShader();

    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x16002b);

    const panelGeo = new THREE.PlaneGeometry(10, 10);
    const panels = [
        { pos: [0, 8, 4], rot: [Math.PI / 2.4, 0, 0], color: 0xf5ebff, scale: [1.5, 0.8, 1] },
        { pos: [-8, 3, 5], rot: [0, Math.PI / 3, 0], color: 0xc77dff, scale: [1.2, 1.5, 1] },
        { pos: [8, 2, 4], rot: [0, -Math.PI / 3, 0], color: 0x9d4edd, scale: [1.2, 1.5, 1] },
        { pos: [0, -6, 6], rot: [-Math.PI / 3, 0, 0], color: 0x5a189a, scale: [1.6, 0.9, 1] },
        { pos: [3, 5, -7], rot: [0, Math.PI, 0], color: 0xe0aaff, scale: [1.1, 1.1, 1] }
    ];

    panels.forEach((cfg) => {
        const mat = new THREE.MeshBasicMaterial({ color: cfg.color, side: THREE.DoubleSide });
        const mesh = new THREE.Mesh(panelGeo, mat);
        mesh.position.set(...cfg.pos);
        mesh.rotation.set(...cfg.rot);
        mesh.scale.set(...cfg.scale);
        envScene.add(mesh);
    });

    const renderTarget = pmrem.fromScene(envScene, 0.01);
    pmrem.dispose();
    return renderTarget.texture;
}

function createCrystalDust() {
    const count = 65;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
        positions[i * 3] = (Math.random() - 0.5) * 18;
        positions[i * 3 + 1] = (Math.random() - 0.5) * 12;
        positions[i * 3 + 2] = (Math.random() - 0.5) * 7 - 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const mat = new THREE.PointsMaterial({
        color: CRYSTAL_COLORS.edge,
        size: 0.04,
        transparent: true,
        opacity: 0.28,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    });

    return new THREE.Points(geo, mat);
}

/* ==========================================================================
   Clean Binary Cleavage Slicing (no concave bridge artifacts)
   ========================================================================== */
function clipPolygonHalfPlane(poly, mx, my, nx, ny) {
    if (poly.length < 3) return [];
    const out = [];
    const eps = 1e-6;

    for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const da = (a.x - mx) * nx + (a.y - my) * ny;
        const db = (b.x - mx) * nx + (b.y - my) * ny;
        const inA = da <= eps;
        const inB = db <= eps;

        if (inA && inB) {
            out.push(b);
        } else if (inA && !inB) {
            const t = da / (da - db);
            out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
        } else if (!inA && inB) {
            const t = da / (da - db);
            out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
            out.push(b);
        }
    }
    return dedupeClosePoints(out);
}

function splitPolygonByLine(poly, mx, my, nx, ny) {
    const left = clipPolygonHalfPlane(poly, mx, my, nx, ny);
    const right = clipPolygonHalfPlane(poly, mx, my, -nx, -ny);
    return [left, right];
}

function polygonArea(pts) {
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        area += a.x * b.y - b.x * a.y;
    }
    return area * 0.5;
}

function polygonCentroid(pts) {
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < pts.length; i++) {
        cx += pts[i].x;
        cy += pts[i].y;
    }
    const n = pts.length || 1;
    return { x: cx / n, y: cy / n };
}

function dedupeClosePoints(pts) {
    const res = [];
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = res[res.length - 1];
        if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-4) {
            res.push(p);
        }
    }
    if (res.length > 2) {
        const first = res[0];
        const last = res[res.length - 1];
        if (Math.hypot(first.x - last.x, first.y - last.y) <= 1e-4) {
            res.pop();
        }
    }
    return res;
}

function getPolyBounds(pts) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    pts.forEach((p) => {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    });
    return { minX, maxX, minY, maxY, w: maxX - minX || 1, h: maxY - minY || 1 };
}

/**
 * Splits "2" along clean single-stroke cleavage planes so every piece is solid with no hanging slivers.
 */
function cleaveDigit2(pts) {
    const b = getPolyBounds(pts);
    const px = (u) => b.minX + u * b.w;
    const py = (v) => b.minY + v * b.h;

    // 1. Separate lower base/diagonal (v < 0.34) from upper arch (v >= 0.34)
    const [lower, upper] = splitPolygonByLine(pts, px(0.5), py(0.34), -0.14, 1);

    // 2. Split upper arch vertically through the empty center so left hook & right curve stay disjoint
    const [upperLeft, upperRight] = splitPolygonByLine(upper, px(0.52), py(0.7), 1, 0.16);
    const [ulBottom, ulTop] = splitPolygonByLine(upperLeft, px(0.28), py(0.74), 0.22, 1);
    const [urBottom, urTop] = splitPolygonByLine(upperRight, px(0.72), py(0.64), -0.25, 1);

    // 3. Split lower base cleanly into 3 chunks
    const [lowLeft, lowMidRight] = splitPolygonByLine(lower, px(0.38), py(0.16), 1, -0.2);
    const [lowMid, lowRight] = splitPolygonByLine(lowMidRight, px(0.68), py(0.15), 1, 0.18);

    return [ulTop, ulBottom, urTop, urBottom, lowLeft, lowMid, lowRight]
        .filter((p) => p.length >= 3 && Math.abs(polygonArea(p)) > 0.002);
}

/**
 * Splits "7" cleanly into 6 faceted crystal pieces (3 on top bar, 3 along diagonal stem).
 */
function cleaveDigit7(pts) {
    const b = getPolyBounds(pts);
    const px = (u) => b.minX + u * b.w;
    const py = (v) => b.minY + v * b.h;

    // 1. Separate top bar from diagonal stem
    const [stem, topBar] = splitPolygonByLine(pts, px(0.5), py(0.74), 0.18, 1);

    // 2. Split top bar into 3 pieces
    const [topLeft, topMidRight] = splitPolygonByLine(topBar, px(0.36), py(0.86), 1, -0.22);
    const [topMid, topRight] = splitPolygonByLine(topMidRight, px(0.68), py(0.86), 1, 0.2);

    // 3. Split diagonal stem into 3 pieces
    const [stemLowMid, stemHigh] = splitPolygonByLine(stem, px(0.6), py(0.5), -0.25, 1);
    const [stemLow, stemMid] = splitPolygonByLine(stemLowMid, px(0.4), py(0.25), 0.22, 1);

    return [topLeft, topMid, topRight, stemHigh, stemMid, stemLow]
        .filter((p) => p.length >= 3 && Math.abs(polygonArea(p)) > 0.002);
}

const IS_MOBILE_DEVICE = typeof window !== 'undefined' && (window.innerWidth <= 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent));

const EXTRUDE_OPTIONS = {
    depth: 0.34,
    bevelEnabled: true,
    bevelThickness: 0.068,
    bevelSize: 0.016,
    bevelSegments: IS_MOBILE_DEVICE ? 1 : 2,
    curveSegments: IS_MOBILE_DEVICE ? 6 : 10
};

function makeSharedPhysicalProps(tintHex) {
    return {
        color: tintHex,
        emissive: CRYSTAL_COLORS.deep,
        roughness: 0.04,
        metalness: 0.08,
        ior: 1.6,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03,
        iridescence: 0.85,
        iridescenceIOR: 1.42,
        specularIntensity: 1.0,
        specularColor: new THREE.Color(0xf5ebff),
        envMap,
        flatShading: false,
        transparent: true,
        depthWrite: false
    };
}

function createSeamlessWhole27(shapes2, shapes7, advance2, globalCenter) {
    const group = new THREE.Group();

    const buildDigit = (shapes, offsetX) => {
        const geo = new THREE.ExtrudeGeometry(shapes, EXTRUDE_OPTIONS);
        geo.translate(offsetX - globalCenter.x, -globalCenter.y, -0.17);
        geo.computeVertexNormals();

        const shared = makeSharedPhysicalProps(CRYSTAL_COLORS.base);

        const back = new THREE.Mesh(geo, new THREE.MeshPhysicalMaterial({
            ...shared,
            side: THREE.BackSide,
            opacity: 0.32,
            emissiveIntensity: 0.24,
            envMapIntensity: 2.1
        }));
        back.renderOrder = 1;
        group.add(back);

        const core = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
            color: CRYSTAL_COLORS.bright,
            transparent: true,
            opacity: 0.13,
            depthWrite: false,
            blending: THREE.AdditiveBlending
        }));
        core.scale.set(0.985, 0.985, 0.34);
        core.renderOrder = 2;
        group.add(core);

        const front = new THREE.Mesh(geo, new THREE.MeshPhysicalMaterial({
            ...shared,
            side: THREE.FrontSide,
            opacity: 0.78,
            emissiveIntensity: 0.38,
            envMapIntensity: 3.0
        }));
        front.renderOrder = 3;
        group.add(front);

        const ridges = new THREE.LineSegments(
            new THREE.EdgesGeometry(geo, 42),
            new THREE.LineBasicMaterial({
                color: CRYSTAL_COLORS.edge,
                transparent: true,
                opacity: 0.2,
                depthWrite: false,
                blending: THREE.AdditiveBlending
            })
        );
        ridges.renderOrder = 4;
        group.add(ridges);
    };

    buildDigit(shapes2, 0);
    buildDigit(shapes7, advance2);
    return group;
}

function createShardMesh(piecePts, globalCenter, targetTintHex) {
    const c = polygonCentroid(piecePts);
    const localShape = new THREE.Shape();
    piecePts.forEach((p, idx) => {
        const lx = p.x - c.x;
        const ly = p.y - c.y;
        if (idx === 0) localShape.moveTo(lx, ly);
        else localShape.lineTo(lx, ly);
    });
    localShape.closePath();

    const geo = new THREE.ExtrudeGeometry(localShape, EXTRUDE_OPTIONS);
    geo.translate(0, 0, -0.17);
    geo.computeVertexNormals();

    // Start at the exact same crystal color as wholeGroup so the fracture handoff has zero color pop
    const shared = makeSharedPhysicalProps(CRYSTAL_COLORS.base);

    const shardGroup = new THREE.Group();

    const backCapMat = new THREE.MeshPhysicalMaterial({
        ...shared,
        side: THREE.BackSide,
        opacity: 0.32,
        emissiveIntensity: 0.24,
        envMapIntensity: 2.1
    });
    const backWallMat = new THREE.MeshPhysicalMaterial({
        ...shared,
        side: THREE.BackSide,
        opacity: 0.08,
        emissiveIntensity: 0.2,
        envMapIntensity: 1.6
    });
    const back = new THREE.Mesh(geo, [backCapMat, backWallMat]);
    back.renderOrder = 1;
    shardGroup.add(back);

    const coreMat = new THREE.MeshBasicMaterial({
        color: CRYSTAL_COLORS.bright,
        transparent: true,
        opacity: 0.13,
        depthWrite: false,
        blending: THREE.AdditiveBlending
    });
    const core = new THREE.Mesh(geo, coreMat);
    core.scale.set(0.96, 0.96, 0.34);
    core.renderOrder = 2;
    shardGroup.add(core);

    // Separate cap vs wall materials on FrontSide so cut walls reveal smoothly as pieces separate
    const frontCapMat = new THREE.MeshPhysicalMaterial({
        ...shared,
        side: THREE.FrontSide,
        opacity: 0.78,
        emissiveIntensity: 0.38,
        envMapIntensity: 3.0
    });
    const frontWallMat = new THREE.MeshPhysicalMaterial({
        ...shared,
        side: THREE.FrontSide,
        opacity: 0.22,
        emissiveIntensity: 0.32,
        envMapIntensity: 2.2
    });
    const front = new THREE.Mesh(geo, [frontCapMat, frontWallMat]);
    front.renderOrder = 3;
    shardGroup.add(front);

    const ridgeMat = new THREE.LineBasicMaterial({
        color: CRYSTAL_COLORS.edge,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        blending: THREE.AdditiveBlending
    });
    const ridges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 42), ridgeMat);
    ridges.renderOrder = 4;
    shardGroup.add(ridges);

    const assembledX = c.x - globalCenter.x;
    const assembledY = c.y - globalCenter.y;
    shardGroup.position.set(assembledX, assembledY, 0);

    return {
        shardGroup,
        assembledX,
        assembledY,
        targetColor: new THREE.Color(targetTintHex),
        materials: { frontCapMat, frontWallMat, backCapMat, backWallMat, coreMat, ridgeMat }
    };
}

function buildShatterable27(font) {
    if (!rootGroup) return;
    while (rootGroup.children.length > 0) {
        rootGroup.remove(rootGroup.children[0]);
    }
    shardEntries = [];

    const shapes2 = font.generateShapes('2', 1);
    const shapes7 = font.generateShapes('7', 1);
    const glyph2 = font.data.glyphs['2'];
    const advance2 = (glyph2 && glyph2.ha ? glyph2.ha / font.data.resolution : 0.7) * 0.93;

    const allPts = [];
    const pts2List = shapes2.map((s) => {
        const pts = dedupeClosePoints(s.getPoints(12).map((p) => ({ x: p.x, y: p.y })));
        allPts.push(...pts);
        return pts;
    });
    const pts7List = shapes7.map((s) => {
        const pts = dedupeClosePoints(s.getPoints(12).map((p) => ({ x: p.x + advance2, y: p.y })));
        allPts.push(...pts);
        return pts;
    });

    const bounds = getPolyBounds(allPts);
    const globalCenter = { x: (bounds.minX + bounds.maxX) * 0.5, y: (bounds.minY + bounds.maxY) * 0.5 };
    assembledBounds = {
        width: Math.max(0.5, bounds.w + 0.08),
        height: Math.max(0.5, bounds.h + 0.16)
    };

    // 1. Intact seamless crystal "27" shown while assembled
    wholeGroup = createSeamlessWhole27(shapes2, shapes7, advance2, globalCenter);
    rootGroup.add(wholeGroup);

    // 2. Cleanly cleaved crystal shards shown once fracture begins
    shardsGroup = new THREE.Group();
    shardsGroup.visible = false;
    rootGroup.add(shardsGroup);

    const allPieces = [];
    pts2List.forEach((pts) => allPieces.push(...cleaveDigit2(pts)));
    pts7List.forEach((pts) => allPieces.push(...cleaveDigit7(pts)));

    allPieces.forEach((piecePts, idx) => {
        const tint = SHARD_TINTS[idx % SHARD_TINTS.length];
        const { shardGroup, assembledX, assembledY, targetColor, materials } = createShardMesh(piecePts, globalCenter, tint);
        shardsGroup.add(shardGroup);

        const side = assembledX < 0 ? -1 : 1;
        const hashA = ((Math.sin(idx * 19.31 + 1.7) * 43758.5453) % 1 + 1) % 1;
        const hashB = ((Math.sin(idx * 41.13 + 3.1) * 24634.6345) % 1 + 1) % 1;
        const hashC = ((Math.sin(idx * 73.07 + 5.3) * 19283.7192) % 1 + 1) % 1;

        const targetX = side * (1.85 + hashA * 0.95) + assembledX * 0.35;
        const targetY = (hashB - 0.5) * 1.65 + assembledY * 0.55;
        const targetZ = -0.95 - hashC * 1.45;

        shardEntries.push({
            mesh: shardGroup,
            targetColor,
            materials,
            assembledX,
            assembledY,
            targetX,
            targetY,
            targetZ,
            scrollDriftY: (hashB - 0.45) * 1.6 + (idx % 2 === 0 ? 0.55 : -0.55),
            rotSpeedX: (hashA - 0.5) * 2.4,
            rotSpeedY: (hashB - 0.5) * 3.0,
            rotSpeedZ: (hashC - 0.5) * 1.8,
            floatSpeed: 0.55 + hashA * 0.5,
            floatAmp: 0.025 + hashB * 0.025,
            phase: idx * 0.75
        });
    });
}

function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
}

function updateScrollTargets() {
    const section = document.getElementById('presentacion');
    const stage = document.getElementById('pres-2027-stage');
    if (!section) return;

    const secRect = section.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    const totalTravel = vh + secRect.height;
    if (totalTravel > 0) {
        targetSectionProgress = Math.max(0, Math.min(1, (vh - secRect.top) / totalTravel));
    }

    if (stage) {
        const stRect = stage.getBoundingClientRect();
        const stageCenter = stRect.top + stRect.height * 0.5;
        const rawShatter = (vh * 0.42 - stageCenter) / (vh * 0.62);
        targetShatter = Math.max(0, Math.min(1, rawShatter));
    }
}

function isPresentationActiveAndVisible() {
    if (window.currentPageView && window.currentPageView !== 'presentacion') {
        return false;
    }
    const section = document.getElementById('presentacion');
    if (!section || section.style.display === 'none') return false;
    const rect = section.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    return rect.bottom > -150 && rect.top < vh + 150;
}

function resizeRenderer() {
    const canvas = document.getElementById('presentation-crystals-canvas');
    const section = document.getElementById('presentacion');
    if (!canvas || !section || !renderer || !camera) return;

    const width = Math.max(1, canvas.clientWidth || section.clientWidth || window.innerWidth);
    const height = Math.max(1, canvas.clientHeight || window.innerHeight);
    renderer.setPixelRatio(getTargetPixelRatio(width, height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();

    if (rootGroup) {
        const visH = 2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
        const visW = visH * camera.aspect;
        const widthShare = width < 768 ? 0.82 : 0.54;
        const scale = Math.min(
            (visW * widthShare) / assembledBounds.width,
            (visH * 0.56) / assembledBounds.height
        );
        rootGroup.scale.setScalar(scale);
    }
}

function startRenderLoop() {
    if (animFrameId !== null) return;
    const clock = new THREE.Clock();

    const animate = () => {
        animFrameId = requestAnimationFrame(animate);
        if (!isPresentationActiveAndVisible()) return;

        const elapsed = clock.getElapsedTime();
        updateScrollTargets();

        currentShatter += (targetShatter - currentShatter) * 0.09;
        currentSectionProgress += (targetSectionProgress - currentSectionProgress) * 0.085;
        pointerX += (targetPointerX - pointerX) * 0.05;
        pointerY += (targetPointerY - pointerY) * 0.05;

        // Clean instant handoff at fracture threshold with zero double-exposure ghosting:
        // shards start moving from 0 the exact frame they replace the intact 27.
        const FRACTURE_THRESHOLD = 0.035;
        const isFractured = currentShatter >= FRACTURE_THRESHOLD;
        const moveT = isFractured
            ? easeOutCubic(THREE.MathUtils.clamp((currentShatter - FRACTURE_THRESHOLD) / (1 - FRACTURE_THRESHOLD), 0, 1))
            : 0;

        if (wholeGroup) wholeGroup.visible = !isFractured;
        if (shardsGroup) shardsGroup.visible = isFractured;

        // Align assembled 27 vertically with #pres-2027-stage
        const stage = document.getElementById('pres-2027-stage');
        const canvas = document.getElementById('presentation-crystals-canvas');
        if (rootGroup && stage && canvas) {
            const stRect = stage.getBoundingClientRect();
            const cvRect = canvas.getBoundingClientRect();
            const visH = 2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
            const stCenterInCanvas = (stRect.top + stRect.height * 0.48) - (cvRect.top + cvRect.height * 0.5);
            const worldStageY = -(stCenterInCanvas / Math.max(1, cvRect.height)) * visH;
            rootGroup.position.y = worldStageY * (1 - moveT);

            const assembledTilt = 1 - moveT * 0.85;
            rootGroup.rotation.y = (Math.sin(elapsed * 0.35) * 0.16 + pointerX * 0.24) * assembledTilt;
            rootGroup.rotation.x = (-pointerY * 0.12 + Math.sin(elapsed * 0.28) * 0.04) * assembledTilt;
        }

        if (isFractured && shardsGroup) {
            const postShatterTravel = Math.max(0, currentSectionProgress - 0.18);
            const wallReveal = THREE.MathUtils.clamp(moveT / 0.22, 0, 1);
            const colorBlend = THREE.MathUtils.clamp(moveT / 0.35, 0, 1);

            const shardScale = THREE.MathUtils.lerp(1.0, 0.62, moveT);
            const frontCapOpacity = THREE.MathUtils.lerp(0.78, 0.28, moveT);
            const frontWallOpacity = THREE.MathUtils.lerp(0.18, frontCapOpacity, wallReveal);
            const frontEnvIntensity = THREE.MathUtils.lerp(3.0, 1.35, moveT);
            const backCapOpacity = THREE.MathUtils.lerp(0.32, 0.12, moveT);
            const backWallOpacity = THREE.MathUtils.lerp(0.06, backCapOpacity, wallReveal);
            const coreOpacity = THREE.MathUtils.lerp(0.13, 0.04, moveT);
            const ridgeOpacity = wallReveal * THREE.MathUtils.lerp(0.18, 0.11, moveT);

            shardEntries.forEach((entry) => {
                const { mesh, materials, targetColor } = entry;
                const floatY = Math.sin(elapsed * entry.floatSpeed + entry.phase) * entry.floatAmp * moveT;
                const driftY = postShatterTravel * entry.scrollDriftY * moveT;

                mesh.position.x = THREE.MathUtils.lerp(entry.assembledX, entry.targetX, moveT);
                mesh.position.y = THREE.MathUtils.lerp(entry.assembledY, entry.targetY, moveT) + floatY + driftY;
                mesh.position.z = THREE.MathUtils.lerp(0, entry.targetZ, moveT);
                mesh.scale.setScalar(shardScale);

                const spin = moveT * (1 + postShatterTravel * 1.4);
                mesh.rotation.x = entry.rotSpeedX * spin + Math.cos(elapsed * 0.45 + entry.phase) * 0.08 * moveT;
                mesh.rotation.y = entry.rotSpeedY * spin + elapsed * 0.18 * moveT;
                mesh.rotation.z = entry.rotSpeedZ * spin;

                materials.frontCapMat.opacity = frontCapOpacity;
                materials.frontCapMat.envMapIntensity = frontEnvIntensity;
                materials.frontWallMat.opacity = frontWallOpacity;
                materials.frontWallMat.envMapIntensity = frontEnvIntensity;
                materials.backCapMat.opacity = backCapOpacity;
                materials.backWallMat.opacity = backWallOpacity;
                materials.coreMat.opacity = coreOpacity;
                materials.ridgeMat.opacity = ridgeOpacity;

                materials.frontCapMat.color.lerpColors(BASE_COLOR_OBJ, targetColor, colorBlend);
                materials.frontWallMat.color.lerpColors(BASE_COLOR_OBJ, targetColor, colorBlend);
                materials.backCapMat.color.lerpColors(BASE_COLOR_OBJ, targetColor, colorBlend);
                materials.backWallMat.color.lerpColors(BASE_COLOR_OBJ, targetColor, colorBlend);
            });
        }

        if (dustPoints) {
            dustPoints.rotation.y = elapsed * 0.02 + currentSectionProgress * 0.5;
            dustPoints.position.y = (currentSectionProgress - 0.5) * 2.0;
        }

        if (sweepLight) {
            sweepLight.position.set(Math.cos(elapsed * 0.55) * 3.5, Math.sin(elapsed * 0.4) * 1.8, 3.0);
        }

        if (camera) {
            camera.position.x = pointerX * 0.25;
            camera.position.y = pointerY * 0.16;
            camera.lookAt(0, 0, -0.5);
        }

        renderer.render(scene, camera);
    };

    animate();
}

function initPresentationCrystals() {
    const canvas = document.getElementById('presentation-crystals-canvas');
    const section = document.getElementById('presentacion');
    const stage = document.getElementById('pres-2027-stage');
    if (!canvas || !section) return;

    if (isInitialized && renderer && renderer.domElement === canvas) {
        resizeRenderer();
        syncPresentationCrystalsVisibility();
        return;
    }

    if (renderer) {
        try {
            renderer.dispose();
        } catch (e) {}
    }

    try {
        renderer = new THREE.WebGLRenderer({
            canvas,
            alpha: true,
            antialias: true,
            powerPreference: 'high-performance'
        });
    } catch (e) {
        console.warn('WebGL no disponible para la presentación:', e);
        return;
    }

    renderer.setPixelRatio(getTargetPixelRatio(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(40, 1, 0.1, 60);
    camera.position.set(0, 0, 8.2);

    envMap = createVioletStudioEnv(renderer);
    scene.environment = envMap;

    scene.add(new THREE.AmbientLight(0xd8b4fe, 0.8));

    const keyLight = new THREE.DirectionalLight(0xf5ebff, 2.4);
    keyLight.position.set(5, 7, 6);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(CRYSTAL_COLORS.primary, 2.7);
    rimLight.position.set(-6, -3, 4);
    scene.add(rimLight);

    sweepLight = new THREE.PointLight(0xf5ebff, 14, 14);
    scene.add(sweepLight);

    rootGroup = new THREE.Group();
    scene.add(rootGroup);

    dustPoints = createCrystalDust();
    scene.add(dustPoints);

    new FontLoader().load('/fonts/gentilis_bold.typeface.json', (font) => {
        buildShatterable27(font);
        resizeRenderer();
        if (stage) stage.classList.add('is-ready');
    }, undefined, (err) => {
        console.warn('No se pudo cargar la fuente 3D del 27:', err);
    });

    if (!isInitialized) {
        const scrollContainer = document.getElementById('site-page-container');
        if (scrollContainer) {
            scrollContainer.addEventListener('scroll', updateScrollTargets, { passive: true });
        }
        window.addEventListener('scroll', updateScrollTargets, { passive: true });
        window.addEventListener('resize', resizeRenderer);
        window.addEventListener('pointermove', (e) => {
            if (e.pointerType !== 'mouse') return;
            targetPointerX = (e.clientX / (window.innerWidth || 1) - 0.5) * 2;
            targetPointerY = -(e.clientY / (window.innerHeight || 1) - 0.5) * 2;
        }, { passive: true });
    }

    if (resizeObserver) resizeObserver.disconnect();
    if (window.ResizeObserver) {
        resizeObserver = new ResizeObserver(() => resizeRenderer());
        resizeObserver.observe(canvas);
    }

    isInitialized = true;
    resizeRenderer();
    updateScrollTargets();
    syncPresentationCrystalsVisibility();
    startRenderLoop();
}

function syncPresentationCrystalsVisibility() {
    const stage = document.querySelector('.presentation-crystals-stage');
    const canvas = document.getElementById('presentation-crystals-canvas');
    const active = !window.currentPageView || window.currentPageView === 'presentacion';
    if (stage) stage.style.display = active ? 'block' : 'none';
    if (canvas) canvas.style.display = active ? 'block' : 'none';
}

window.initPresentationCrystals = initPresentationCrystals;
window.syncPresentationCrystalsVisibility = syncPresentationCrystalsVisibility;

if (document.readyState !== 'loading') {
    initPresentationCrystals();
} else {
    document.addEventListener('DOMContentLoaded', initPresentationCrystals);
}
