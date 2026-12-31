"use client";

import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

export type ExecutionMode = "read" | "write" | "recovery";

export type EngineLayerKey =
  | "Layer_Compiler"
  | "Layer_Volcano"
  | "Layer_BPlusTree"
  | "Layer_BufferPool"
  | "Layer_WAL"
  | "Layer_SlottedPage";

export interface TdbEngineSceneProps {
  scrollProgressRef: React.MutableRefObject<number>;
  activeChapter: number;
  mode: ExecutionMode;
  inspectMode: boolean;
  explodedOverride: boolean | null;
  selectedLayer: EngineLayerKey | null;
  separatedLayers: EngineLayerKey[];
  onSelectLayer?: (layer: EngineLayerKey | null) => void;
}

interface ChapterChoreography {
  /** Camera offset relative to the computed focus target */
  camOffset: [number, number, number];
  /** Base target fallback when no single layer is focused */
  fallbackTarget: [number, number, number];
  /** Focus layers highlighted & centered in this chapter (null = full monolith) */
  focusLayers: EngineLayerKey[] | null;
  /** Base vertical explode factor [0..1] */
  explode: number;
  /** Extra X offset for WAL conduit */
  walOffset: number;
  /** Spotlight tint color */
  accentHex: number;
}

const LAYER_ORDER: EngineLayerKey[] = [
  "Layer_SlottedPage",
  "Layer_BufferPool",
  "Layer_BPlusTree",
  "Layer_Volcano",
  "Layer_Compiler",
];

// Local center offset (in Three.js Y-up) from each layer's origin to its visual middle
const LAYER_VISUAL_CENTER_Y: Record<EngineLayerKey, number> = {
  Layer_SlottedPage: 0.48,
  Layer_BufferPool: 0.34,
  Layer_BPlusTree: 0.62,
  Layer_Volcano: 0.46,
  Layer_Compiler: 0.28,
  Layer_WAL: 2.35,
};

const EXPLODE_DELTAS: Record<EngineLayerKey, { y: number; x: number }> = {
  Layer_SlottedPage: { y: -0.35, x: 0 },
  Layer_BufferPool: { y: 0.28, x: 0 },
  Layer_BPlusTree: { y: 0.92, x: 0 },
  Layer_Volcano: { y: 1.56, x: 0 },
  Layer_Compiler: { y: 2.12, x: 0 },
  Layer_WAL: { y: 0.14, x: 0.68 },
};

// 7 chapters mapped to normalized scroll progress [0..1]
const CHAPTER_CHOREO: ChapterChoreography[] = [
  // 01. Overview Hero (full ceramic monolith)
  {
    camOffset: [5.5, 1.5, 7.6],
    fallbackTarget: [-0.55, 2.75, 0.0],
    focusLayers: null,
    explode: 0.0,
    walOffset: 0.0,
    accentHex: 0xd4a359,
  },
  // 02. Exploded Architecture (all 6 subsystems fanned out)
  {
    camOffset: [6.4, 1.6, 9.4],
    fallbackTarget: [-0.55, 3.35, 0.0],
    focusLayers: null,
    explode: 1.0,
    walOffset: 0.62,
    accentHex: 0x3b82f6,
  },
  // 03. SQL Compiler & Volcano Tower (tight upper spotlight)
  {
    camOffset: [3.2, 1.35, 4.1],
    fallbackTarget: [-0.35, 5.4, 0.0],
    focusLayers: ["Layer_Compiler", "Layer_Volcano"],
    explode: 0.55,
    walOffset: 0.45,
    accentHex: 0x38bdf8,
  },
  // 04. Disk-Backed B+ Tree Prism (layers above/below part like curtains)
  {
    camOffset: [2.7, 1.05, 4.3],
    fallbackTarget: [-0.35, 3.45, 0.0],
    focusLayers: ["Layer_BPlusTree"],
    explode: 0.65,
    walOffset: 0.65,
    accentHex: 0x10b981,
  },
  // 05. Buffer Pool & Clock Eviction Ring (high angled shot straight into the terracotta clock well)
  {
    camOffset: [1.9, 2.75, 3.65],
    fallbackTarget: [-0.3, 1.95, 0.0],
    focusLayers: ["Layer_BufferPool"],
    explode: 0.78,
    walOffset: 0.55,
    accentHex: 0xe07a3f,
  },
  // 06. Write-Ahead Log (WAL) & ARIES Conduit (right-flank tracking shot on the crimson/obsidian spine)
  {
    camOffset: [3.6, 0.85, 4.15],
    fallbackTarget: [1.75, 2.45, 0.0],
    focusLayers: ["Layer_WAL"],
    explode: 0.35,
    walOffset: 0.72,
    accentHex: 0xe15b64,
  },
  // 07. 4 KB Slotted Page Plinth (macro low cutaway into header, slots, free space, tuples)
  {
    camOffset: [2.15, 1.55, 3.95],
    fallbackTarget: [-0.35, 0.55, 0.0],
    focusLayers: ["Layer_SlottedPage"],
    explode: 0.58,
    walOffset: 0.42,
    accentHex: 0x60a5fa,
  },
];

const MODE_COLORS: Record<ExecutionMode, { hex: number; css: string }> = {
  read: { hex: 0x38bdf8, css: "#38bdf8" },
  write: { hex: 0x10b981, css: "#10b981" },
  recovery: { hex: 0xf59e0b, css: "#f59e0b" },
};

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function findLayerAncestor(obj: THREE.Object3D | null): EngineLayerKey | null {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (cur.name in EXPLODE_DELTAS) {
      return cur.name as EngineLayerKey;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Generates seamless procedural PBR micro-textures:
 * - Matte stoneware ceramic grain (fine kiln-fired mineral speckle + organic roughness variation)
 * - Directional brushed anodized metal hairlines
 */
function createProceduralPbrTextures(maxAnisotropy: number) {
  const size = 512;

  // Deterministic fast PRNG so textures are crisp & consistent
  let seed = 133742;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // 1. Matte Ceramic Stoneware Grain (Bump + Roughness)
  const cerBumpCanvas = document.createElement("canvas");
  cerBumpCanvas.width = size;
  cerBumpCanvas.height = size;
  const cerBumpCtx = cerBumpCanvas.getContext("2d")!;
  const cerBumpImg = cerBumpCtx.createImageData(size, size);

  const cerRoughCanvas = document.createElement("canvas");
  cerRoughCanvas.width = size;
  cerRoughCanvas.height = size;
  const cerRoughCtx = cerRoughCanvas.getContext("2d")!;
  const cerRoughImg = cerRoughCtx.createImageData(size, size);

  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    const fine = rand();
    const micro = rand();
    // Subtle mineral stoneware speckles + tactile matte ceramic micro-pitting
    const speckle = rand() > 0.985 ? -42 : rand() > 0.985 ? 36 : 0;
    const bumpVal = Math.max(0, Math.min(255, Math.round(128 + (fine - 0.5) * 48 + (micro - 0.5) * 26 + speckle)));
    const roughVal = Math.max(125, Math.min(235, Math.round(168 + (fine - 0.5) * 44 + (speckle !== 0 ? 22 : 0))));

    cerBumpImg.data[idx] = bumpVal;
    cerBumpImg.data[idx + 1] = bumpVal;
    cerBumpImg.data[idx + 2] = bumpVal;
    cerBumpImg.data[idx + 3] = 255;

    cerRoughImg.data[idx] = roughVal;
    cerRoughImg.data[idx + 1] = roughVal;
    cerRoughImg.data[idx + 2] = roughVal;
    cerRoughImg.data[idx + 3] = 255;
  }
  cerBumpCtx.putImageData(cerBumpImg, 0, 0);
  cerRoughCtx.putImageData(cerRoughImg, 0, 0);

  // 2. Brushed Anodized Metal Hairlines (Bump + Roughness)
  const metBumpCanvas = document.createElement("canvas");
  metBumpCanvas.width = size;
  metBumpCanvas.height = size;
  const metBumpCtx = metBumpCanvas.getContext("2d")!;
  metBumpCtx.fillStyle = "rgb(128,128,128)";
  metBumpCtx.fillRect(0, 0, size, size);

  const metRoughCanvas = document.createElement("canvas");
  metRoughCanvas.width = size;
  metRoughCanvas.height = size;
  const metRoughCtx = metRoughCanvas.getContext("2d")!;
  metRoughCtx.fillStyle = "rgb(82,82,82)";
  metRoughCtx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y++) {
    const streak = Math.round(128 + (rand() - 0.5) * 56);
    metBumpCtx.fillStyle = `rgb(${streak},${streak},${streak})`;
    metBumpCtx.fillRect(0, y, size, 1);

    const rStreak = Math.round(78 + (rand() - 0.5) * 44);
    metRoughCtx.fillStyle = `rgb(${rStreak},${rStreak},${rStreak})`;
    metRoughCtx.fillRect(0, y, size, 1);
  }
  // Fine micro-scratches across brushed grain
  for (let s = 0; s < 220; s++) {
    const sx = rand() * size;
    const sy = rand() * size;
    const sw = 35 + rand() * 140;
    const tone = rand() > 0.5 ? 168 : 92;
    metBumpCtx.fillStyle = `rgba(${tone},${tone},${tone},0.35)`;
    metBumpCtx.fillRect(sx, sy, sw, 1);
  }

  const configureTex = (canvas: HTMLCanvasElement, repeat: number) => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat, repeat);
    tex.anisotropy = Math.min(8, maxAnisotropy);
    tex.needsUpdate = true;
    return tex;
  };

  return {
    ceramicBump: configureTex(cerBumpCanvas, 3.0),
    ceramicRough: configureTex(cerRoughCanvas, 3.0),
    metalBump: configureTex(metBumpCanvas, 2.5),
    metalRough: configureTex(metRoughCanvas, 2.5),
  };
}

interface LayerMaterialRecord {
  mat: THREE.MeshStandardMaterial;
  baseColor: THREE.Color;
  baseEmissiveIntensity: number;
}

export function TdbEngineScene({
  scrollProgressRef,
  activeChapter,
  mode,
  inspectMode,
  explodedOverride,
  selectedLayer,
  separatedLayers,
  onSelectLayer,
}: TdbEngineSceneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [loadPct, setLoadPct] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const activeChapterRef = useRef(activeChapter);
  const modeRef = useRef(mode);
  const inspectRef = useRef(inspectMode);
  const explodeOverrideRef = useRef(explodedOverride);
  const selectedLayerRef = useRef(selectedLayer);
  const separatedLayersRef = useRef(separatedLayers);
  const onSelectLayerRef = useRef(onSelectLayer);

  useEffect(() => {
    activeChapterRef.current = activeChapter;
  }, [activeChapter]);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  useEffect(() => {
    inspectRef.current = inspectMode;
  }, [inspectMode]);
  useEffect(() => {
    explodeOverrideRef.current = explodedOverride;
  }, [explodedOverride]);
  useEffect(() => {
    selectedLayerRef.current = selectedLayer;
  }, [selectedLayer]);
  useEffect(() => {
    separatedLayersRef.current = separatedLayers;
  }, [separatedLayers]);
  useEffect(() => {
    onSelectLayerRef.current = onSelectLayer;
  }, [onSelectLayer]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    setLoaded(false);
    setLoadError(null);
    setLoadPct(8);

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch (err) {
      console.error("WebGL initialization failed", err);
      setLoadError("WebGL context unavailable. Please reload the tab.");
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(renderer.domElement);

    // Procedural PBR stoneware ceramic & brushed metal micro-textures
    const pbrTextures = createProceduralPbrTextures(renderer.capabilities.getMaxAnisotropy());

    // Scene & Studio Environment (calibrated lower so matte ceramic glazes stay rich & deep)
    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.48;

    // Camera
    const camera = new THREE.PerspectiveCamera(35, width / height, 0.1, 100);
    camera.position.set(
      CHAPTER_CHOREO[0].fallbackTarget[0] + CHAPTER_CHOREO[0].camOffset[0],
      CHAPTER_CHOREO[0].fallbackTarget[1] + CHAPTER_CHOREO[0].camOffset[1],
      CHAPTER_CHOREO[0].fallbackTarget[2] + CHAPTER_CHOREO[0].camOffset[2],
    );

    // OrbitControls (only active in Inspect Mode)
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.minDistance = 2.4;
    controls.maxDistance = 16;
    controls.maxPolarAngle = Math.PI * 0.58;
    controls.target.set(...CHAPTER_CHOREO[0].fallbackTarget);
    controls.enabled = false;

    // Rich Matte-Ceramic Studio Lighting + Dynamic Target Focus Light
    const hemi = new THREE.HemisphereLight(0xf3ede4, 0x10141e, 0.45);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff5e8, 1.9);
    keyLight.position.set(6.5, 9.5, 6.2);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.radius = 4;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xa8c8ff, 0.72);
    fillLight.position.set(-7.0, 5.2, 4.2);
    scene.add(fillLight);

    const rimLight = new THREE.PointLight(0x38bdf8, 14, 20, 1.5);
    rimLight.position.set(-3.2, 5.8, -5.5);
    scene.add(rimLight);

    // Dedicated Focus PointLight that glides right to the active expanded layer!
    const focusLight = new THREE.PointLight(0xfff3e0, 12, 10, 1.6);
    focusLight.position.set(2.2, 3.0, 3.2);
    scene.add(focusLight);

    // Pedestal floor & halo ring
    const floorGroup = new THREE.Group();
    const shadowPlane = new THREE.Mesh(
      new THREE.CircleGeometry(4.4, 64),
      new THREE.MeshStandardMaterial({
        color: 0x090b10,
        roughness: 0.94,
        metalness: 0.05,
        transparent: true,
        opacity: 0.65,
      }),
    );
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.set(0.3, -0.02, 0);
    shadowPlane.receiveShadow = true;
    floorGroup.add(shadowPlane);

    const haloRing = new THREE.Mesh(
      new THREE.RingGeometry(2.6, 2.64, 96),
      new THREE.MeshBasicMaterial({
        color: 0xd4a359,
        transparent: true,
        opacity: 0.25,
        side: THREE.DoubleSide,
      }),
    );
    haloRing.rotation.x = -Math.PI / 2;
    haloRing.position.set(0.3, -0.01, 0);
    floorGroup.add(haloRing);
    scene.add(floorGroup);

    // Live Execution Optical Data Packets
    const packetGroup = new THREE.Group();
    const packetGeo = new THREE.SphereGeometry(0.052, 16, 16);
    const packetMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const packets: { mesh: THREE.Mesh; offset: number }[] = [];
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(packetGeo, packetMat);
      packetGroup.add(m);
      packets.push({ mesh: m, offset: i / 6 });
    }
    scene.add(packetGroup);

    const paths: Record<ExecutionMode, THREE.CatmullRomCurve3> = {
      read: new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 5.55, 0),
        new THREE.Vector3(0, 4.35, 0),
        new THREE.Vector3(0, 3.5, 0.06),
        new THREE.Vector3(-0.54, 3.05, -0.02),
        new THREE.Vector3(-0.47, 2.6, 0.15),
        new THREE.Vector3(0.45, 1.68, 0.35),
        new THREE.Vector3(-0.2, 0.56, 0.3),
      ]),
      write: new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 5.55, 0),
        new THREE.Vector3(0.65, 4.65, 0.1),
        new THREE.Vector3(1.92, 4.25, 0.25),
        new THREE.Vector3(1.92, 2.45, 0.25),
        new THREE.Vector3(1.92, 1.6, 0.15),
        new THREE.Vector3(0.75, 1.6, 0.15),
        new THREE.Vector3(0.75, 0.56, 0.25),
      ]),
      recovery: new THREE.CatmullRomCurve3([
        new THREE.Vector3(1.92, 0.56, 0.35),
        new THREE.Vector3(1.92, 2.4, 0.35),
        new THREE.Vector3(1.92, 4.25, 0.35),
        new THREE.Vector3(1.48, 1.6, 0.15),
        new THREE.Vector3(0.0, 1.7, 0.15),
        new THREE.Vector3(0.0, 0.58, 0.28),
      ]),
    };

    // Loaded model references + cloned per-layer materials for smooth spotlight dimming
    let modelRoot: THREE.Object3D | null = null;
    const layerNodes: Partial<
      Record<
        EngineLayerKey,
        {
          obj: THREE.Object3D;
          baseY: number;
          baseX: number;
          baseZ: number;
          materials: LayerMaterialRecord[];
        }
      >
    > = {};
    let clockHand: THREE.Object3D | null = null;
    const pulseRings: THREE.Object3D[] = [];
    const clickableMeshes: THREE.Object3D[] = [];

    const loader = new GLTFLoader();
    const abortController = new AbortController();

    fetch("/models/tdb-engine.glb?v=3", { signal: abortController.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const contentLen = Number(res.headers.get("content-length") || 0);
        if (res.body && contentLen > 0) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
              if (!disposed) {
                setLoadPct(Math.min(95, Math.round((received / contentLen) * 95)));
              }
            }
          }
          const combined = new Uint8Array(received);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return combined.buffer;
        }
        if (!disposed) setLoadPct(65);
        return res.arrayBuffer();
      })
      .then((buffer) => {
        if (disposed) return;
        loader.parse(
          buffer,
          "",
          (gltf) => {
            if (disposed) return;
            modelRoot = gltf.scene;

            // First register layer parents
            modelRoot.traverse((child) => {
              if (child.name in EXPLODE_DELTAS) {
                const key = child.name as EngineLayerKey;
                layerNodes[key] = {
                  obj: child,
                  baseY: child.position.y,
                  baseX: child.position.x,
                  baseZ: child.position.z,
                  materials: [],
                };
              }
              if (child.name === "Clock_Hand") {
                clockHand = child;
              }
              if (child.name.startsWith("Volc_PulseRing_")) {
                pulseRings.push(child);
              }
            });

            // Clone materials per layer so each subsystem can smoothly dim/highlight independently
            const perLayerMatCache: Partial<Record<EngineLayerKey, Map<string, THREE.MeshStandardMaterial>>> = {};
            modelRoot.traverse((child) => {
              if (child instanceof THREE.Mesh) {
                child.castShadow = true;
                child.receiveShadow = true;
                clickableMeshes.push(child);

                const layerKey = findLayerAncestor(child);
                if (layerKey && layerNodes[layerKey] && child.material instanceof THREE.MeshStandardMaterial) {
                  let cache = perLayerMatCache[layerKey];
                  if (!cache) {
                    cache = new Map();
                    perLayerMatCache[layerKey] = cache;
                  }
                  const matKey = child.material.name || child.material.uuid;
                  let cloned = cache.get(matKey);
                  if (!cloned) {
                    cloned = child.material.clone();
                    if (cloned.name === "Mat_Frosted_Glass") {
                      cloned.transparent = true;
                      cloned.opacity = 0.2;
                      cloned.roughness = 0.14;
                      cloned.depthWrite = false;
                    } else if (cloned.name.startsWith("Mat_Ceramic_")) {
                      cloned.bumpMap = pbrTextures.ceramicBump;
                      cloned.bumpScale = 0.014;
                      cloned.roughnessMap = pbrTextures.ceramicRough;
                      cloned.roughness = 0.88;
                      cloned.needsUpdate = true;
                    } else if (cloned.name.startsWith("Mat_Metal_")) {
                      cloned.bumpMap = pbrTextures.metalBump;
                      cloned.bumpScale = 0.008;
                      cloned.roughnessMap = pbrTextures.metalRough;
                      cloned.roughness = 0.82;
                      cloned.needsUpdate = true;
                    }
                    cache.set(matKey, cloned);
                    layerNodes[layerKey]!.materials.push({
                      mat: cloned,
                      baseColor: cloned.color.clone(),
                      baseEmissiveIntensity: cloned.emissiveIntensity || 0,
                    });
                  }
                  child.material = cloned;
                }
              }
            });

            scene.add(modelRoot);
            setLoadPct(100);
            setLoaded(true);
          },
          (err) => {
            if (disposed) return;
            console.error("Failed to parse tdb-engine.glb", err);
            setLoadError("Could not parse 3D engine model.");
          },
        );
      })
      .catch((err) => {
        if (disposed || (err instanceof DOMException && err.name === "AbortError")) return;
        console.error("Failed to fetch tdb-engine.glb", err);
        setLoadError("Could not load 3D engine model.");
      });

    // Raycasting for Free Inspect click-to-select layer
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let pointerDownPos = { x: 0, y: 0 };

    const handlePointerDown = (e: PointerEvent) => {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (!inspectRef.current || !onSelectLayerRef.current) return;
      const dx = e.clientX - pointerDownPos.x;
      const dy = e.clientY - pointerDownPos.y;
      if (Math.hypot(dx, dy) > 6) return;

      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(clickableMeshes, false);
      if (hits.length > 0) {
        onSelectLayerRef.current(findLayerAncestor(hits[0].object));
      } else {
        onSelectLayerRef.current(null);
      }
    };

    renderer.domElement.addEventListener("pointerdown", handlePointerDown);
    renderer.domElement.addEventListener("pointerup", handlePointerUp);

    const handleResize = () => {
      if (!container) return;
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const resizeObs = new ResizeObserver(handleResize);
    resizeObs.observe(container);

    // Smoothed animation state
    const desiredPos = new THREE.Vector3();
    const desiredTarget = new THREE.Vector3(...CHAPTER_CHOREO[0].fallbackTarget);
    const currentTarget = new THREE.Vector3(...CHAPTER_CHOREO[0].fallbackTarget);
    const desiredFocusLightPos = new THREE.Vector3(2.2, 3.0, 3.2);
    const tempColor = new THREE.Color();
    const dimmedColor = new THREE.Color();

    let currentExplode = 0;
    let currentWalOffset = 0;
    let currentMonolithShiftX = 0;
    let currentMonolithShiftZ = 0;
    const layerPartingY: Record<EngineLayerKey, number> = {
      Layer_SlottedPage: 0,
      Layer_BufferPool: 0,
      Layer_BPlusTree: 0,
      Layer_Volcano: 0,
      Layer_Compiler: 0,
      Layer_WAL: 0,
    };
    const layerHighlight: Record<EngineLayerKey, number> = {
      Layer_SlottedPage: 1,
      Layer_BufferPool: 1,
      Layer_BPlusTree: 1,
      Layer_Volcano: 1,
      Layer_Compiler: 1,
      Layer_WAL: 1,
    };

    const clock = new THREE.Clock();
    let rafId = 0;

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(clock.getDelta(), 0.05);
      const elapsed = clock.getElapsedTime();
      const damp = 1 - Math.exp(-5.4 * dt);

      const progress = Math.max(0, Math.min(1, scrollProgressRef.current));
      const maxIdx = CHAPTER_CHOREO.length - 1;
      const scaled = progress * maxIdx;
      const i0 = Math.min(maxIdx, Math.floor(scaled));
      const i1 = Math.min(maxIdx, i0 + 1);
      const t = smoothstep(scaled - i0);

      const ch0 = CHAPTER_CHOREO[i0];
      const ch1 = CHAPTER_CHOREO[i1];
      const curCh = CHAPTER_CHOREO[activeChapterRef.current] ?? CHAPTER_CHOREO[0];

      // Determine active focused layers (Free Inspect selection + separated parts override scroll chapter)
      const separated = inspectRef.current ? separatedLayersRef.current : [];
      const hasSeparated = separated.length > 0;
      const activeFocusLayers: EngineLayerKey[] | null = inspectRef.current
        ? hasSeparated || selectedLayerRef.current
          ? Array.from(
              new Set([
                ...separated,
                ...(selectedLayerRef.current ? [selectedLayerRef.current] : []),
              ]),
            )
          : null
        : curCh.focusLayers;

      // Slide the main monolith smoothly to the right when 1+ parts are separated for side-by-side inspection
      const targetMonolithShiftX = hasSeparated ? 2.45 : 0;
      const targetMonolithShiftZ = hasSeparated ? -1.05 : 0;
      currentMonolithShiftX = THREE.MathUtils.lerp(currentMonolithShiftX, targetMonolithShiftX, damp);
      currentMonolithShiftZ = THREE.MathUtils.lerp(currentMonolithShiftZ, targetMonolithShiftZ, damp);
      floorGroup.position.set(currentMonolithShiftX, 0, currentMonolithShiftZ);
      packetGroup.position.set(currentMonolithShiftX, 0, currentMonolithShiftZ);

      // Explode factor
      const scrollExplode = THREE.MathUtils.lerp(ch0.explode, ch1.explode, t);
      const targetExplode =
        explodeOverrideRef.current === null
          ? scrollExplode
          : explodeOverrideRef.current
            ? 1.0
            : 0.0;
      const targetWalOffset =
        explodeOverrideRef.current === null
          ? THREE.MathUtils.lerp(ch0.walOffset, ch1.walOffset, t)
          : explodeOverrideRef.current
            ? 0.65
            : 0.0;

      currentExplode = THREE.MathUtils.lerp(currentExplode, targetExplode, damp);
      currentWalOffset = THREE.MathUtils.lerp(currentWalOffset, targetWalOffset, damp);

      // Curtain-parting offsets (when inspecting inside the monolith, not separated)
      let minFocusIdx = 99;
      let maxFocusIdx = -1;
      if (activeFocusLayers && !hasSeparated) {
        activeFocusLayers.forEach((k) => {
          const idx = LAYER_ORDER.indexOf(k);
          if (idx !== -1) {
            minFocusIdx = Math.min(minFocusIdx, idx);
            maxFocusIdx = Math.max(maxFocusIdx, idx);
          }
        });
      }

      // Compute clean layout slots for separated parts on the left/center showcase bay,
      // always preserving true bottom-to-top architectural order regardless of click order
      const separatedHorizontal = separated
        .filter((k) => k !== "Layer_WAL")
        .sort((a, b) => LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b));
      const sepCount = separatedHorizontal.length;

      (Object.keys(EXPLODE_DELTAS) as EngineLayerKey[]).forEach((key) => {
        const entry = layerNodes[key];
        if (!entry) return;

        const isSeparated = separated.includes(key);
        const isSelected = selectedLayerRef.current === key;

        // Compute curtain parting clearance for non-separated layers
        let targetPartY = 0;
        const orderIdx = LAYER_ORDER.indexOf(key);
        if (activeFocusLayers && !hasSeparated && minFocusIdx <= maxFocusIdx && orderIdx !== -1) {
          if (orderIdx > maxFocusIdx) {
            targetPartY = 0.72;
          } else if (orderIdx < minFocusIdx) {
            targetPartY = -0.36;
          }
        }
        layerPartingY[key] = THREE.MathUtils.lerp(layerPartingY[key], targetPartY, damp);

        const delta = EXPLODE_DELTAS[key];
        const isFocused = !activeFocusLayers || activeFocusLayers.includes(key);
        const targetHighlight = isFocused ? 1.0 : hasSeparated ? 0.44 : 0.34;
        layerHighlight[key] = THREE.MathUtils.lerp(layerHighlight[key], targetHighlight, damp);

        // Compute target world position: either pulled out into the Separated Showcase or in the Monolith (shifted right when hasSeparated)
        let targetX = entry.baseX + currentMonolithShiftX;
        let targetY = entry.baseY + delta.y * currentExplode + layerPartingY[key];
        let targetZ = entry.baseZ + currentMonolithShiftZ;

        if (key === "Layer_WAL" && !isSeparated) {
          const walFocusPush = activeFocusLayers?.includes("Layer_WAL") ? 0.22 : 0;
          targetX += currentWalOffset + walFocusPush;
        }

        if (isSeparated) {
          if (key === "Layer_WAL") {
            // WAL conduit is tall: place it neatly on the inner-left edge of the showcase bay
            targetX = sepCount > 0 ? -0.35 : -1.75;
            targetY = 0.15;
            targetZ = 0.75;
          } else {
            const idxInSep = separatedHorizontal.indexOf(key);
            const spacing = sepCount <= 2 ? 1.85 : 1.45;
            const centerY = 2.55;
            const offsetFromMid = (idxInSep - (sepCount - 1) / 2) * spacing;
            targetX = -1.95;
            targetY = centerY + offsetFromMid - LAYER_VISUAL_CENTER_Y[key] * 0.4;
            targetZ = 0.95;
          }
        }

        entry.obj.position.x = THREE.MathUtils.lerp(entry.obj.position.x, targetX, damp);
        entry.obj.position.y = THREE.MathUtils.lerp(entry.obj.position.y, targetY, damp);
        entry.obj.position.z = THREE.MathUtils.lerp(entry.obj.position.z, targetZ, damp);

        // Apply smooth spotlight dimming / emphasis
        const h = layerHighlight[key];
        const boostEmit =
          (activeFocusLayers && isFocused && (!hasSeparated || isSelected))
            ? 1.38
            : isSeparated
              ? 1.15
              : h;
        for (let m = 0; m < entry.materials.length; m++) {
          const rec = entry.materials[m];
          dimmedColor.copy(rec.baseColor).multiplyScalar(h);
          rec.mat.color.copy(dimmedColor);
          if (rec.baseEmissiveIntensity > 0) {
            rec.mat.emissiveIntensity = rec.baseEmissiveIntensity * boostEmit;
          }
        }
      });

      // Animate Clock Hand sweep inside Buffer Pool
      if (clockHand) {
        const speed = modeRef.current === "recovery" ? 1.45 : 0.78;
        clockHand.rotation.y = -elapsed * speed;
      }

      // Subtle breathing pulse on Volcano rings
      pulseRings.forEach((ring, idx) => {
        const s = 1 + Math.sin(elapsed * 2.6 - idx * 0.9) * 0.038;
        ring.scale.set(s, 1, s);
      });

      // Compute exact live focus target on the expanded part!
      const isNarrow = (container.clientWidth || window.innerWidth) < 900;
      // On desktop, shift lookAt target slightly left (-0.55) so the focused 3D part frames cleanly on the right of the card
      const desktopFramingShiftX = isNarrow ? 0.0 : -0.58;

      const computeChapterTarget = (ch: ChapterChoreography): THREE.Vector3 => {
        if (ch.focusLayers && ch.focusLayers.length > 0) {
          let sumX = 0;
          let sumY = 0;
          let count = 0;
          ch.focusLayers.forEach((k) => {
            const node = layerNodes[k];
            if (node) {
              sumX += node.obj.position.x;
              sumY += node.obj.position.y + LAYER_VISUAL_CENTER_Y[k];
              count++;
            }
          });
          if (count > 0) {
            return new THREE.Vector3(sumX / count + desktopFramingShiftX, sumY / count, 0);
          }
        }
        return new THREE.Vector3(
          ch.fallbackTarget[0] + (isNarrow ? 0.55 : 0),
          ch.fallbackTarget[1],
          ch.fallbackTarget[2],
        );
      };

      const target0 = computeChapterTarget(ch0);
      const target1 = computeChapterTarget(ch1);
      desiredTarget.lerpVectors(target0, target1, t);

      // Update Focus Spotlight to track right in front of the focused layer (or separated showcase)
      if (hasSeparated) {
        desiredFocusLightPos.set(-1.6, 3.2, 3.6);
      } else {
        desiredFocusLightPos.set(
          desiredTarget.x + 1.8,
          desiredTarget.y + 0.9,
          2.8,
        );
      }
      focusLight.position.lerp(desiredFocusLightPos, damp);

      // Accent colors (blend chapter ceramic accent + execution mode)
      const activeMode = modeRef.current;
      tempColor.setHex(MODE_COLORS[activeMode].hex);
      packetMat.color.lerp(tempColor, damp);
      rimLight.color.lerp(tempColor, damp);

      tempColor.setHex(curCh.accentHex);
      (haloRing.material as THREE.MeshBasicMaterial).color.lerp(tempColor, damp);

      // Move execution packets along active curve
      const curve = paths[activeMode];
      const flowSpeed = activeMode === "recovery" ? 0.24 : 0.19;
      packets.forEach((p) => {
        const u = (elapsed * flowSpeed + p.offset) % 1;
        curve.getPointAt(u, p.mesh.position);
        const edgeFade = Math.sin(u * Math.PI);
        p.mesh.scale.setScalar(0.35 + edgeFade * 0.85);
      });

      // Camera control: Scroll-locked target focus vs Free Inspect Orbit
      controls.enabled = inspectRef.current;
      if (!inspectRef.current) {
        const swayX = Math.sin(elapsed * 0.35) * 0.22;
        const swayY = Math.cos(elapsed * 0.28) * 0.09;

        const offX = THREE.MathUtils.lerp(ch0.camOffset[0], ch1.camOffset[0], t);
        const offY = THREE.MathUtils.lerp(ch0.camOffset[1], ch1.camOffset[1], t);
        const offZ = THREE.MathUtils.lerp(ch0.camOffset[2], ch1.camOffset[2], t);

        desiredPos.set(
          desiredTarget.x + offX + swayX,
          desiredTarget.y + offY + swayY,
          desiredTarget.z + offZ,
        );

        camera.position.lerp(desiredPos, damp);
        currentTarget.lerp(desiredTarget, damp);
        camera.lookAt(currentTarget);
        controls.target.copy(currentTarget);
      } else {
        controls.update();
      }

      renderer.render(scene, camera);
    };

    animate();

    return () => {
      disposed = true;
      abortController.abort();
      cancelAnimationFrame(rafId);
      resizeObs.disconnect();
      renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
      renderer.domElement.removeEventListener("pointerup", handlePointerUp);
      controls.dispose();
      envTex.dispose();
      pmrem.dispose();
      pbrTextures.ceramicBump.dispose();
      pbrTextures.ceramicRough.dispose();
      pbrTextures.metalBump.dispose();
      pbrTextures.metalRough.dispose();
      packetGeo.dispose();
      packetMat.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [scrollProgressRef]);

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full select-none"
      style={{ cursor: inspectMode ? "grab" : "default" }}
    >
      {!loaded && !loadError && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
          <div className="h-[2px] w-44 overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                width: `${Math.max(12, loadPct)}%`,
                backgroundColor: "#d4a359",
              }}
            />
          </div>
          <span className="font-mono text-[11px] tracking-wider text-white/50">
            LOADING CERAMIC ENGINE · {loadPct}%
          </span>
        </div>
      )}

      {loadError && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-4 py-2 font-mono text-xs text-red-300">
            {loadError}
          </div>
        </div>
      )}
    </div>
  );
}
