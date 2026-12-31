"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Compass,
  Layers,
  MousePointerClick,
  MoveHorizontal,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { TdbLogo } from "@/components/TdbLogo";
import {
  TdbEngineScene,
  type EngineLayerKey,
  type ExecutionMode,
} from "@/components/TdbEngineScene";

interface ChapterSpec {
  id: string;
  num: string;
  tag: string;
  accent: string;
  glazeName: string;
  title: string;
  subtitle: string;
  body: string;
  layerKey: EngineLayerKey | null;
  metrics: { label: string; value: string }[];
  telemetry: { stage: string; lsn: string; pageId: string; pinCount: string };
}

const CHAPTERS: ChapterSpec[] = [
  {
    id: "overview",
    num: "01",
    tag: "ENGINE MONOLITH",
    accent: "#d4a359",
    glazeName: "Brushed Brass & Stoneware",
    title: "Inside the TDB Engine",
    subtitle: "C++23 · Zero External Dependencies · 4 KB Page Architecture",
    body: "TDB is an embedded, ACID-compliant relational engine built around strict acyclic layers. Scroll through the color-coded ceramic monolith to isolate each subsystem and trace how SQL compiles, indexes, buffers, and commits.",
    layerKey: null,
    metrics: [
      { label: "PAGE SIZE", value: "4,096 B" },
      { label: "PK LOOKUP", value: "359k ops/s" },
      { label: "RECOVERY", value: "ARIES 3-Phase" },
    ],
    telemetry: { stage: "IDLE · READY", lsn: "0x0041A0", pageId: "PG #00", pinCount: "0 / 128" },
  },
  {
    id: "exploded",
    num: "02",
    tag: "ACYCLIC LAYERING",
    accent: "#3b82f6",
    glazeName: "Full Ceramic Stack",
    title: "Six Color-Coded Subsystems",
    subtitle: "Strict dependency boundaries with typed Result<T> propagation",
    body: "Each architectural layer carries its own matte-ceramic glaze: Indigo Compiler & Cobalt Volcano, Sage-Teal B+ Tree, Terracotta Buffer Pool, Crimson-Obsidian WAL Conduit, and Slate-Navy Slotted Page storage.",
    layerKey: null,
    metrics: [
      { label: "LAYERS", value: "6 Isolated" },
      { label: "ERROR MODEL", value: "Result<T>" },
      { label: "WIRE PORT", value: "TCP :9090" },
    ],
    telemetry: { stage: "LAYER MAP", lsn: "0x0041A0", pageId: "ALL", pinCount: "4 / 128" },
  },
  {
    id: "compiler-volcano",
    num: "03",
    tag: "SQL → VOLCANO",
    accent: "#38bdf8",
    glazeName: "Matte Indigo & Cobalt",
    title: "Compiler & Pull Iterators",
    subtitle: "Lexer → Recursive-Descent AST → Index-Aware Planner",
    body: "Incoming SQL enters the Indigo ceramic crown, is tokenized with 1-based diagnostics, and parsed into an AST. The Planner flattens WHERE conjuncts to pick IndexScanExecutor over SeqScanExecutor, streaming tuples through concentric Volcano stages.",
    layerKey: "Layer_Volcano",
    metrics: [
      { label: "EXECUTOR", value: "Volcano Pull" },
      { label: "SCAN CHOICE", value: "IndexScan" },
      { label: "DML SAFETY", value: "Halloween-Free" },
    ],
    telemetry: { stage: "PLAN · NEXT()", lsn: "0x0041A8", pageId: "CAT #0", pinCount: "2 / 128" },
  },
  {
    id: "btree",
    num: "04",
    tag: "INDEX PRISM",
    accent: "#10b981",
    glazeName: "Matte Sage & Deep Teal",
    title: "Disk-Backed B+ Tree",
    subtitle: "Composite (key, RID) separators & doubly-linked 4 KB leaves",
    body: "Internal routing blocks descend in O(log N) to doubly-linked sage-teal leaf plates. Ordering every separator by (Value key, RID rid) guarantees strictly unique routing even under duplicate keys, while range_scan glides across next_page_id bridges.",
    layerKey: "Layer_BPlusTree",
    metrics: [
      { label: "COMPLEXITY", value: "O(log N)" },
      { label: "RANGE SCAN", value: "80.5k ops/s" },
      { label: "LEAF LINKS", value: "Doubly-Linked" },
    ],
    telemetry: { stage: "BTREE DESCEND", lsn: "0x0041B2", pageId: "IDX #14", pinCount: "3 / 128" },
  },
  {
    id: "buffer-pool",
    num: "05",
    tag: "MEMORY RING",
    accent: "#e07a3f",
    glazeName: "Matte Terracotta & Brass",
    title: "Buffer Pool & Clock Hand",
    subtitle: "128 × 4 KB Frames · RAII Page Guards · Second-Chance Eviction",
    body: "Pages are pinned inside shared_mutex-protected frames via ReadPageGuard and WritePageGuard. On cache miss, the brass-geared clock hand sweeps up to 2×N frames—skipping pinned frames, clearing ref_bit, and evicting unreferenced pages safely.",
    layerKey: "Layer_BufferPool",
    metrics: [
      { label: "POOL FRAMES", value: "128 × 4 KB" },
      { label: "REPLACER", value: "Clock / ARC" },
      { label: "LATCHES", value: "RAII Guards" },
    ],
    telemetry: { stage: "CLOCK SWEEP", lsn: "0x0041C4", pageId: "FRM #07", pinCount: "6 / 128" },
  },
  {
    id: "wal-aries",
    num: "06",
    tag: "DURABILITY SPINE",
    accent: "#e15b64",
    glazeName: "Obsidian & Matte Crimson",
    title: "WAL & ARIES Recovery",
    subtitle: "60-Byte Binary Header · IEEE CRC32 · Analysis → Redo → Undo",
    body: "Before any dirty frame touches disk, BufferPool reads page_lsn at byte offset 0..7 and flushes the crimson-obsidian WAL conduit up to that LSN. Commits sync only the log (No-Force). On crash restart, ARIES replays Redo and emits amber CLRs in Undo.",
    layerKey: "Layer_WAL",
    metrics: [
      { label: "CHECKSUM", value: "IEEE CRC32" },
      { label: "COMMIT POLICY", value: "No-Force" },
      { label: "ROLLBACK", value: "CLR Chain" },
    ],
    telemetry: { stage: "WAL FSYNC", lsn: "0x0041D0", pageId: "WAL #09", pinCount: "1 / 128" },
  },
  {
    id: "slotted-page",
    num: "07",
    tag: "DISK PLINTH",
    accent: "#60a5fa",
    glazeName: "Slate-Navy & Copper",
    title: "4 KB Slotted Page Layout",
    subtitle: "Header (28 B) → Slot Array → Free Space ← Backward Tuples",
    body: "At the slate-navy base plinth, every heap page packs its universal 8-byte LSN and terracotta 28-byte header at offset 0, grows cobalt slot fins rightward (with coral TOMBSTONE bits), and packs variable-length tuples backward from offset 4096.",
    layerKey: "Layer_SlottedPage",
    metrics: [
      { label: "HEADER", value: "28 Bytes" },
      { label: "SLOT ENTRY", value: "4 B / Slot" },
      { label: "COMPACTION", value: "In-Place" },
    ],
    telemetry: { stage: "PAGE COMMIT", lsn: "0x0041D8", pageId: "HEAP #42", pinCount: "0 / 128" },
  },
];

const LAYER_INSPECT_DETAILS: Record<
  EngineLayerKey,
  { name: string; tag: string; accent: string; summary: string; specs: string[] }
> = {
  Layer_Compiler: {
    name: "SQL Compiler Crown",
    tag: "query::Lexer · query::Parser",
    accent: "#38bdf8",
    summary:
      "Tokenizes SQL, builds recursive-descent ASTs, and selects index vs sequential plans in QueryEngine.",
    specs: ["1-based line/col errors", "AND conjunct flattening", "Prepared statement cache"],
  },
  Layer_Volcano: {
    name: "Volcano Execution Tower",
    tag: "Executor::init() · next()",
    accent: "#38bdf8",
    summary:
      "Pull-based iterator pipeline streaming tuples from IndexScan/SeqScan through Filter, Sort, Project, and Limit.",
    specs: ["Lazy tuple pull", "Halloween-safe DML", "Auto-commit & explicit TX"],
  },
  Layer_BPlusTree: {
    name: "Disk-Backed B+ Tree Prism",
    tag: "index::BPlusTree",
    accent: "#10b981",
    summary:
      "Stores internal routing nodes and doubly-linked leaf pages inside 4 KB buffer frames with composite (key, RID) keys.",
    specs: ["Unique & secondary indexes", "Recursive splits & merges", "Zero-pin-hold range scans"],
  },
  Layer_BufferPool: {
    name: "Buffer Pool & Clock Ring",
    tag: "storage::BufferPool",
    accent: "#e07a3f",
    summary:
      "Fixed 4 KB frame cache with RAII Read/WritePageGuards, pin counts, dirty flags, and a sweeping second-chance clock replacer.",
    specs: ["128 default frames", "shared_mutex latches", "Enforces WAL before eviction"],
  },
  Layer_WAL: {
    name: "WAL & ARIES Conduit",
    tag: "transaction::TransactionManager",
    accent: "#e15b64",
    summary:
      "Sequential binary log with 60-byte headers, physiological & full-page records, CRC32 tails, and 3-phase ARIES crash recovery.",
    specs: ["No-Force commits", "CLR compensation log", "Truncating checkpoints"],
  },
  Layer_SlottedPage: {
    name: "4 KB Slotted Page Plinth",
    tag: "storage::SlottedPage",
    accent: "#60a5fa",
    summary:
      "Universal 8-byte LSN at offset 0..7, 28-byte header, rightward slot directory with tombstone bits, and backward-packed tuples.",
    specs: ["PAGE_SIZE = 4096 B", "Stable SlotID compaction", "Overflow catalog chaining"],
  },
};

const MODE_LABELS: { id: ExecutionMode; label: string; dot: string; query: string }[] = [
  {
    id: "read",
    label: "READ",
    dot: "#38bdf8",
    query: "SELECT * FROM users WHERE id = 42;",
  },
  {
    id: "write",
    label: "WRITE + WAL",
    dot: "#10b981",
    query: "UPDATE users SET tier = 'pro' WHERE id = 42; COMMIT;",
  },
  {
    id: "recovery",
    label: "ARIES",
    dot: "#f59e0b",
    query: "RECOVER() -> ANALYSIS -> REDO(min_rec_lsn) -> UNDO(CLRs)",
  },
];

export default function VisualsPage() {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollProgressRef = useRef<number>(0);

  const [activeChapter, setActiveChapter] = useState(0);
  const [scrollPct, setScrollPct] = useState(0);
  const [mode, setMode] = useState<ExecutionMode>("read");
  const [inspectMode, setInspectMode] = useState(false);
  const [explodedOverride, setExplodedOverride] = useState<boolean | null>(null);
  const [selectedLayer, setSelectedLayer] = useState<EngineLayerKey | null>(null);
  const [separatedLayers, setSeparatedLayers] = useState<EngineLayerKey[]>([]);

  const toggleSeparateLayer = (layer: EngineLayerKey) => {
    setSeparatedLayers((prev) =>
      prev.includes(layer) ? prev.filter((k) => k !== layer) : [...prev, layer],
    );
  };

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const onScroll = () => {
      const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
      const p = Math.max(0, Math.min(1, el.scrollTop / maxScroll));
      scrollProgressRef.current = p;
      setScrollPct(Math.round(p * 100));

      const idx = Math.min(
        CHAPTERS.length - 1,
        Math.round(p * (CHAPTERS.length - 1)),
      );
      setActiveChapter(idx);
    };

    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const jumpToChapter = (index: number) => {
    setInspectMode(false);
    setSelectedLayer(null);
    setSeparatedLayers([]);
    const el = scrollContainerRef.current;
    if (!el) return;
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    const targetTop = (index / (CHAPTERS.length - 1)) * maxScroll;
    el.scrollTo({ top: targetTop, behavior: "smooth" });
  };

  const currentChapter = CHAPTERS[activeChapter] ?? CHAPTERS[0];
  const activeModeInfo = useMemo(
    () => MODE_LABELS.find((m) => m.id === mode) ?? MODE_LABELS[0],
    [mode],
  );

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      style={{
        backgroundColor: "#0a0c10",
        color: "#eceae4",
      }}
    >
      {/* Dynamic ceramic studio atmospheric backdrop tinted subtly by the focused chapter */}
      <div
        className="pointer-events-none fixed inset-0 z-0 transition-all duration-700"
        style={{
          backgroundImage: `radial-gradient(ellipse 62% 54% at 64% 48%, ${currentChapter.accent}18, transparent 70%), radial-gradient(ellipse 42% 40% at 68% 24%, rgba(212, 163, 89, 0.06), transparent 68%), radial-gradient(rgba(255, 255, 255, 0.05) 1px, transparent 1px)`,
          backgroundSize: "100% 100%, 100% 100%, 24px 24px",
        }}
      />

      {/* Full-Bleed Fixed 3D Ceramic Engine Stage */}
      <div
        className="fixed inset-0 z-10"
        style={{
          pointerEvents: inspectMode ? "auto" : "none",
        }}
      >
        <TdbEngineScene
          scrollProgressRef={scrollProgressRef}
          activeChapter={activeChapter}
          mode={mode}
          inspectMode={inspectMode}
          explodedOverride={explodedOverride}
          selectedLayer={selectedLayer}
          separatedLayers={separatedLayers}
          onSelectLayer={setSelectedLayer}
        />
      </div>

      {/* Floating Minimal Studio Header */}
      <header className="tdb-safe-top fixed left-0 right-0 top-0 z-40 px-3 pt-3 sm:px-6">
        <div
          className="mx-auto flex min-h-12 max-w-[1280px] flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2 backdrop-blur-xl"
          style={{
            backgroundColor: "rgba(14, 17, 23, 0.74)",
            border: "1px solid rgba(255, 255, 255, 0.09)",
          }}
        >
          <div className="flex items-center gap-2.5">
            <Link
              href="/"
              className="inline-flex items-center gap-2 text-inherit no-underline transition-opacity hover:opacity-85"
            >
              <TdbLogo size={22} />
              <span className="text-[13px] font-semibold tracking-tight text-[#f1efe9]">
                Tdb Net
              </span>
            </Link>
            <span className="text-white/20">/</span>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tracking-wide text-[#c8c5bc]">
              <Sparkles className="h-3 w-3" style={{ color: currentChapter.accent }} />
              VISUALS
            </span>
          </div>

          {/* Execution Mode Switcher */}
          <div
            className="hidden items-center gap-1 rounded-lg p-0.5 md:flex"
            style={{
              backgroundColor: "rgba(255, 255, 255, 0.04)",
              border: "1px solid rgba(255, 255, 255, 0.07)",
            }}
          >
            {MODE_LABELS.map((item) => {
              const active = mode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setMode(item.id)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[10.5px] font-medium transition-all"
                  style={{
                    backgroundColor: active ? "rgba(255, 255, 255, 0.1)" : "transparent",
                    color: active ? "#f5f3ee" : "rgba(236, 234, 228, 0.55)",
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: item.dot, opacity: active ? 1 : 0.45 }}
                  />
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* Right Controls */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setExplodedOverride((prev) =>
                  prev === null ? true : prev === true ? false : null,
                )
              }
              title="Toggle exploded assembly view"
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 font-mono text-[11px] transition-colors"
              style={{
                backgroundColor:
                  explodedOverride === true
                    ? "rgba(59, 130, 246, 0.2)"
                    : "rgba(255, 255, 255, 0.05)",
                border:
                  explodedOverride === true
                    ? "1px solid rgba(59, 130, 246, 0.45)"
                    : "1px solid rgba(255, 255, 255, 0.09)",
                color: explodedOverride === true ? "#93c5fd" : "#d8d5cc",
              }}
            >
              <Layers className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {explodedOverride === null
                  ? "Auto Explode"
                  : explodedOverride
                    ? "Exploded"
                    : "Assembled"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setInspectMode((v) => !v);
                if (inspectMode) {
                  setSelectedLayer(null);
                  setSeparatedLayers([]);
                }
              }}
              title="Toggle free 3D orbit & click-to-inspect"
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 font-mono text-[11px] transition-colors"
              style={{
                backgroundColor: inspectMode
                  ? "rgba(16, 185, 129, 0.18)"
                  : "rgba(255, 255, 255, 0.05)",
                border: inspectMode
                  ? "1px solid rgba(16, 185, 129, 0.45)"
                  : "1px solid rgba(255, 255, 255, 0.09)",
                color: inspectMode ? "#6ee7b7" : "#d8d5cc",
              }}
            >
              <Compass className="h-3.5 w-3.5" />
              <span>{inspectMode ? "Exit Inspect" : "Inspect 3D"}</span>
            </button>

            <Link
              href="/dashboard"
              className="hidden h-7 items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium no-underline transition-colors sm:inline-flex"
              style={{
                backgroundColor: "#eceae4",
                color: "#0b0d12",
              }}
            >
              <span>Workbench</span>
              <ArrowRight className="h-3 w-3" />
            </Link>
          </div>
        </div>
      </header>

      {/* Scrollable Editorial Track */}
      <div
        ref={scrollContainerRef}
        className="relative z-20 h-full w-full overflow-y-auto scroll-smooth transition-opacity duration-300"
        style={{
          opacity: inspectMode ? 0 : 1,
          pointerEvents: inspectMode ? "none" : "auto",
        }}
      >
        <div className="mx-auto max-w-[1280px] px-4 sm:px-8">
          {CHAPTERS.map((ch, idx) => {
            const isActive = idx === activeChapter;
            return (
              <section
                key={ch.id}
                id={ch.id}
                className="flex min-h-[100svh] items-end pb-28 pt-24 md:items-center md:pb-24"
              >
                <article
                  className="w-full max-w-[420px] rounded-2xl p-6 backdrop-blur-xl transition-all duration-500 sm:p-7"
                  style={{
                    backgroundColor: "rgba(13, 16, 22, 0.76)",
                    border: isActive
                      ? `1px solid ${ch.accent}55`
                      : "1px solid rgba(255, 255, 255, 0.07)",
                    boxShadow: isActive
                      ? `0 24px 64px -24px rgba(0, 0, 0, 0.8), 0 0 0 1px ${ch.accent}20`
                      : "none",
                    transform: isActive ? "translateY(0)" : "translateY(6px)",
                    opacity: isActive ? 1 : 0.58,
                  }}
                >
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 font-mono text-[10.5px] font-semibold tracking-[0.14em] text-[#c4c1b8]">
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: ch.accent }}
                      />
                      <span style={{ color: ch.accent }}>{ch.num}</span>
                      <span>·</span>
                      <span>{ch.tag}</span>
                    </span>
                    <span className="font-mono text-[10px] text-white/40">
                      {ch.glazeName}
                    </span>
                  </div>

                  <h1 className="text-[24px] font-semibold leading-[1.15] tracking-tight text-[#f5f3ee] sm:text-[28px]">
                    {ch.title}
                  </h1>

                  <p className="mt-1.5 font-mono text-[11px] leading-relaxed text-[#9aa3b2]">
                    {ch.subtitle}
                  </p>

                  <p className="mt-4 text-[13.5px] leading-[1.65] text-[#d5d2ca]">
                    {ch.body}
                  </p>

                  {/* Spec Chips */}
                  <div className="mt-5 grid grid-cols-3 gap-2">
                    {ch.metrics.map((m) => (
                      <div
                        key={m.label}
                        className="rounded-lg px-2.5 py-2"
                        style={{
                          backgroundColor: "rgba(255, 255, 255, 0.035)",
                          border: `1px solid ${isActive ? `${ch.accent}26` : "rgba(255, 255, 255, 0.07)"}`,
                        }}
                      >
                        <div className="font-mono text-[9px] tracking-wider text-white/45">
                          {m.label}
                        </div>
                        <div className="mt-0.5 font-mono text-[11.5px] font-semibold text-[#eceae4]">
                          {m.value}
                        </div>
                      </div>
                    ))}
                  </div>

                  {idx === 0 && (
                    <div className="mt-5 flex items-center gap-2 font-mono text-[11px] text-white/55">
                      <ChevronDown
                        className="h-3.5 w-3.5 animate-bounce"
                        style={{ color: ch.accent }}
                      />
                      <span>Scroll to expand & spotlight each subsystem</span>
                    </div>
                  )}

                  {idx === CHAPTERS.length - 1 && (
                    <div className="mt-5 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setInspectMode(true)}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-[11.5px] font-medium transition-colors"
                        style={{
                          backgroundColor: "#eceae4",
                          color: "#0b0d12",
                        }}
                      >
                        <MousePointerClick className="h-3.5 w-3.5" />
                        <span>Launch Free 3D Inspect</span>
                      </button>
                      <Link
                        href="/"
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-[11.5px] text-white/70 no-underline transition-colors hover:text-white"
                        style={{
                          border: "1px solid rgba(255, 255, 255, 0.1)",
                        }}
                      >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        <span>Back Home</span>
                      </Link>
                    </div>
                  )}
                </article>
              </section>
            );
          })}
        </div>
      </div>

      {/* Free Inspect Overlay */}
      {inspectMode && (
        <div className="pointer-events-none fixed inset-x-0 bottom-20 z-30 flex justify-center px-4 sm:justify-start sm:px-8">
          <div
            className="pointer-events-auto w-full max-w-[380px] rounded-2xl p-5 backdrop-blur-xl"
            style={{
              backgroundColor: "rgba(14, 17, 23, 0.84)",
              border: selectedLayer
                ? `1px solid ${LAYER_INSPECT_DETAILS[selectedLayer].accent}66`
                : "1px solid rgba(236, 234, 228, 0.15)",
            }}
          >
            {selectedLayer ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="font-mono text-[10px] tracking-[0.12em]"
                    style={{ color: LAYER_INSPECT_DETAILS[selectedLayer].accent }}
                  >
                    {separatedLayers.includes(selectedLayer)
                      ? "SEPARATED · INSPECTING"
                      : "FOCUSED LAYER"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelectedLayer(null)}
                    className="cursor-pointer font-mono text-[10px] text-white/50 hover:text-white"
                  >
                    Show All
                  </button>
                </div>
                <h2 className="mt-1 text-[17px] font-semibold text-[#f5f3ee]">
                  {LAYER_INSPECT_DETAILS[selectedLayer].name}
                </h2>
                <div className="font-mono text-[10.5px] text-[#9aa3b2]">
                  {LAYER_INSPECT_DETAILS[selectedLayer].tag}
                </div>
                <p className="mt-2.5 text-[12.5px] leading-relaxed text-[#d5d2ca]">
                  {LAYER_INSPECT_DETAILS[selectedLayer].summary}
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {LAYER_INSPECT_DETAILS[selectedLayer].specs.map((s) => (
                    <span
                      key={s}
                      className="rounded-md px-2 py-0.5 font-mono text-[10px] text-[#eceae4]"
                      style={{
                        backgroundColor: "rgba(255, 255, 255, 0.06)",
                        border: "1px solid rgba(255, 255, 255, 0.08)",
                      }}
                    >
                      {s}
                    </span>
                  ))}
                </div>

                {/* Separate / Rejoin Action Row */}
                <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/10 pt-3.5">
                  <button
                    type="button"
                    onClick={() => toggleSeparateLayer(selectedLayer)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-medium transition-colors"
                    style={
                      separatedLayers.includes(selectedLayer)
                        ? {
                            backgroundColor: "rgba(255, 255, 255, 0.08)",
                            border: "1px solid rgba(255, 255, 255, 0.16)",
                            color: "#eceae4",
                          }
                        : {
                            backgroundColor: LAYER_INSPECT_DETAILS[selectedLayer].accent,
                            color: "#090b10",
                          }
                    }
                  >
                    <MoveHorizontal className="h-3.5 w-3.5" />
                    <span>
                      {separatedLayers.includes(selectedLayer)
                        ? "Rejoin Model"
                        : "Separate"}
                    </span>
                  </button>

                  {separatedLayers.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSeparatedLayers([])}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1.5 font-mono text-[10.5px] text-white/65 transition-colors hover:text-white"
                      style={{
                        backgroundColor: "rgba(255, 255, 255, 0.04)",
                        border: "1px solid rgba(255, 255, 255, 0.1)",
                      }}
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Reassemble ({separatedLayers.length})</span>
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[#6ee7b7]">
                    FREE 3D INSPECT ACTIVE
                  </div>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[#d5d2ca]">
                    Drag to orbit, scroll to zoom, and click any ceramic layer on the monolith to spotlight or separate it for side-by-side inspection.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInspectMode(false);
                    setSelectedLayer(null);
                    setSeparatedLayers([]);
                  }}
                  title="Return to scroll story"
                  className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-white/70 hover:text-white"
                  style={{
                    backgroundColor: "rgba(255, 255, 255, 0.06)",
                    border: "1px solid rgba(255, 255, 255, 0.1)",
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Multi-part Separated Tray */}
            {separatedLayers.length > 0 && (
              <div className="mt-3.5 border-t border-white/10 pt-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-[9.5px] tracking-widest text-white/45">
                    SEPARATED PARTS ({separatedLayers.length})
                  </span>
                  {!selectedLayer && (
                    <button
                      type="button"
                      onClick={() => setSeparatedLayers([])}
                      className="cursor-pointer font-mono text-[10px] text-white/55 hover:text-white"
                    >
                      Reassemble All
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {separatedLayers.map((k) => {
                    const meta = LAYER_INSPECT_DETAILS[k];
                    const isCur = selectedLayer === k;
                    return (
                      <div
                        key={k}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[10px]"
                        style={{
                          backgroundColor: isCur
                            ? `${meta.accent}24`
                            : "rgba(255, 255, 255, 0.05)",
                          border: `1px solid ${isCur ? `${meta.accent}80` : "rgba(255, 255, 255, 0.1)"}`,
                          color: "#eceae4",
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedLayer(k)}
                          className="inline-flex cursor-pointer items-center gap-1.5 text-left"
                        >
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: meta.accent }}
                          />
                          <span>{meta.name.replace(" Plinth", "").replace(" Tower", "").replace(" Prism", "")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleSeparateLayer(k)}
                          title={`Rejoin ${meta.name}`}
                          className="ml-0.5 cursor-pointer text-white/45 hover:text-white"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Right-Edge Chapter Navigation Rail */}
      {!inspectMode && (
        <aside
          aria-label="Visuals chapters"
          className="fixed right-4 top-1/2 z-30 hidden -translate-y-1/2 flex-col items-end gap-2 lg:flex"
        >
          {CHAPTERS.map((ch, idx) => {
            const active = idx === activeChapter;
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => jumpToChapter(idx)}
                className="group flex cursor-pointer items-center gap-2.5 py-0.5 text-right"
              >
                <span
                  className="font-mono text-[10px] tracking-wider transition-all duration-200"
                  style={{
                    color: active ? "#f5f3ee" : "rgba(236, 234, 228, 0.38)",
                    opacity: active ? 1 : 0.72,
                  }}
                >
                  {ch.num} · {ch.tag}
                </span>
                <span
                  className="block rounded-full transition-all duration-200"
                  style={{
                    width: active ? "24px" : "8px",
                    height: "3px",
                    backgroundColor: active ? ch.accent : "rgba(255, 255, 255, 0.22)",
                  }}
                />
              </button>
            );
          })}
        </aside>
      )}

      {/* Sticky Bottom Execution Telemetry Strip */}
      <footer className="tdb-safe-bottom pointer-events-none fixed bottom-0 left-0 right-0 z-30 px-3 pb-3 sm:px-6">
        <div
          className="pointer-events-auto mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-2 font-mono text-[11px] backdrop-blur-xl"
          style={{
            backgroundColor: "rgba(14, 17, 23, 0.78)",
            border: "1px solid rgba(255, 255, 255, 0.08)",
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: activeModeInfo.dot }}
            />
            <span className="truncate text-[#d5d2ca]">{activeModeInfo.query}</span>
          </div>

          <div className="hidden items-center gap-4 text-[10.5px] text-white/55 md:flex">
            <span>
              STAGE <strong style={{ color: currentChapter.accent }}>{currentChapter.telemetry.stage}</strong>
            </span>
            <span>
              LSN <strong className="text-[#eceae4]">{currentChapter.telemetry.lsn}</strong>
            </span>
            <span>
              PAGE <strong className="text-[#eceae4]">{currentChapter.telemetry.pageId}</strong>
            </span>
            <span>
              PINS <strong className="text-[#eceae4]">{currentChapter.telemetry.pinCount}</strong>
            </span>
            <span className="text-white/35">{scrollPct}%</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
